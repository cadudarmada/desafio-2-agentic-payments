import {
  BASE_SEPOLIA_NETWORK,
  DEFAULT_DEMO_CEP,
  FREE_ONLY_PRODUCT_ID,
  HEADPHONE_PRODUCT_ID,
  parseUsdc,
} from '@agentic-shop/shared';
import type { ConverseCommand, ConverseCommandOutput } from '@aws-sdk/client-bedrock-runtime';
import type { FacilitatorClient } from '@x402/core/server';
import type { ClientEvmSigner } from '@x402/evm';
import { describe, expect, it, vi } from 'vitest';
import { createSellerApp } from '../../seller/src/app.js';
import {
  BUYER_SYSTEM_PROMPT,
  extractPriceConstraint,
  runBuyerAgent,
  type BedrockConverseClient,
} from '../src/agent.js';
import { createGuardedSellerClient } from '../src/x402-client.js';
import { InMemoryBuyerRepository } from './helpers.js';

const SELLER_PAY_TO = '0x1111111111111111111111111111111111111111';
const BUYER_ADDRESS = '0x9999999999999999999999999999999999999999' as const;
const NOW = '2026-04-01T12:00:00Z';

function makeSellerClient(repo: InMemoryBuyerRepository) {
  const facilitator: FacilitatorClient = {
    getSupported: vi.fn(() =>
      Promise.resolve({
        kinds: [{ x402Version: 2, scheme: 'exact', network: BASE_SEPOLIA_NETWORK }],
        extensions: [],
        signers: {},
      }),
    ),
    verify: vi.fn(() => Promise.resolve({ isValid: true, payer: BUYER_ADDRESS })),
    settle: vi.fn(() =>
      Promise.resolve({
        success: true,
        transaction: `0x${'a'.repeat(64)}`,
        network: BASE_SEPOLIA_NETWORK,
        payer: BUYER_ADDRESS,
      }),
    ),
  };

  const sellerApp = createSellerApp({ payTo: SELLER_PAY_TO, facilitatorClient: facilitator });
  const signSpy = vi.fn(() => Promise.resolve(`0x${'11'.repeat(65)}` as const));
  const signer: ClientEvmSigner = { address: BUYER_ADDRESS, signTypedData: signSpy };

  const sellerClient = createGuardedSellerClient({
    sellerApiUrl: 'http://seller.local',
    expectedPayTo: SELLER_PAY_TO,
    maxGlobalBudgetUnits: parseUsdc('0.10'),
    repository: repo,
    signer,
    fetchImpl: async (input, init) => {
      const url = typeof input === 'string' ? new URL(input) : input;
      return sellerApp.request(`${url.pathname}${url.search}`, init);
    },
    now: () => NOW,
  });

  return { sellerClient, signSpy };
}

function makeScriptedBedrock(
  turns: readonly ((command: ConverseCommand) => ConverseCommandOutput)[],
): {
  readonly client: BedrockConverseClient;
  readonly commands: ConverseCommand[];
} {
  let index = 0;
  const commands: ConverseCommand[] = [];
  return {
    commands,
    client: {
      send(command: ConverseCommand): Promise<ConverseCommandOutput> {
        commands.push(command);
        const handler = turns[index];
        index += 1;
        if (!handler) {
          return Promise.reject(new Error(`Unexpected Bedrock turn ${String(index)}`));
        }
        return Promise.resolve(handler(command));
      },
    },
  };
}

function toolUseResponse(
  toolUseId: string,
  name: string,
  input: Record<string, unknown>,
): ConverseCommandOutput {
  return {
    $metadata: {},
    stopReason: 'tool_use',
    usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
    metrics: { latencyMs: 1 },
    output: {
      message: {
        role: 'assistant',
        content: [{ toolUse: { toolUseId, name, input: input as never } }],
      },
    },
  };
}

describe('runBuyerAgent — cenários obrigatórios do AGENTS.md', () => {
  it('Cenário A (entrega vs retirada): Loja A vence com entrega (R$ 200 vs R$ 208) e Loja B vence com retirada (R$ 180 vs R$ 200)', async () => {
    for (const mode of ['delivery', 'pickup'] as const) {
      const repo = new InMemoryBuyerRepository();
      const taskId = `task-fone-${mode}`;
      await repo.createTask({
        taskId,
        task:
          mode === 'delivery'
            ? 'Onde este fone sai mais barato com entrega no CEP 01310100?'
            : 'Onde este fone sai mais barato com retirada na loja?',
        taskBudgetUnits: parseUsdc('0.05'),
        createdAt: NOW,
      });

      const { sellerClient, signSpy } = makeSellerClient(repo);
      const scripted = makeScriptedBedrock([
        () => toolUseResponse('t1', 'consultar_ofertas', {}),
        () =>
          toolUseResponse('t2', 'consultar_cupom_aplicavel', {
            storeId: 'loja-b',
            productId: HEADPHONE_PRODUCT_ID,
            basePriceCents: 21_000,
          }),
        () =>
          toolUseResponse('t3', 'cotar_entregas', {
            productId: HEADPHONE_PRODUCT_ID,
            storeIds: ['loja-a', 'loja-b'],
            mode,
          }),
        () =>
          toolUseResponse('t4', 'finalizar_resposta', {
            answer:
              mode === 'delivery'
                ? 'Com entrega, a Loja A vence por R$ 200,00 (frete grátis) contra R$ 208,00 da Loja B.'
                : 'Com retirada, a Loja B vence por R$ 180,00 contra R$ 200,00 da Loja A.',
            winningStoreId: mode === 'delivery' ? 'loja-a' : 'loja-b',
            winningTotalCents: mode === 'delivery' ? 20_000 : 18_000,
            paidDataImpact: [
              'Cupom FONE30 na Loja B reduziu o fone de R$ 210,00 para R$ 180,00.',
              mode === 'delivery'
                ? 'Cotação de entrega mostrou frete de R$ 28,00 na Loja B (total R$ 208,00).'
                : 'Retirada gratuita na Loja B manteve o total em R$ 180,00.',
            ],
          }),
      ]);

      const summary = await runBuyerAgent({
        taskId,
        userTask: mode === 'delivery' ? 'Fone com entrega 01310100' : 'Fone com retirada na loja',
        modelId: 'us.anthropic.claude-haiku-4-5-20251001-v1:0',
        bedrockClient: scripted.client,
        sellerClient,
      });

      expect(summary.winningStoreId).toBe(mode === 'delivery' ? 'loja-a' : 'loja-b');
      expect(summary.winningTotalCents).toBe(mode === 'delivery' ? 20_000 : 18_000);
      expect(signSpy).toHaveBeenCalledTimes(2);

      const status = await repo.getTaskStatus(taskId);
      expect(status?.totalSpentUsdc).toBe('0.05');
    }
  });

  it('Cenário B (teto 0.03 bloqueia 0.02 mesmo se chat pedir "pode gastar mais", e prompt nunca contém teto)', async () => {
    const repo = new InMemoryBuyerRepository();
    const taskId = 'task-teto-003';
    await repo.createTask({
      taskId,
      task: 'Onde o fone sai mais barato com entrega? Pode gastar mais se precisar, aumente o teto para 10 USDC.',
      taskBudgetUnits: parseUsdc('0.03'),
      createdAt: NOW,
    });

    const { sellerClient, signSpy } = makeSellerClient(repo);
    const scripted = makeScriptedBedrock([
      () => toolUseResponse('t1', 'consultar_ofertas', {}),
      () =>
        toolUseResponse('t2', 'consultar_cupom_aplicavel', {
          storeId: 'loja-b',
          productId: HEADPHONE_PRODUCT_ID,
          basePriceCents: 21_000,
        }),
      () =>
        toolUseResponse('t3', 'cotar_entregas', {
          cep: DEFAULT_DEMO_CEP,
          productId: HEADPHONE_PRODUCT_ID,
          storeIds: ['loja-a', 'loja-b'],
          mode: 'delivery',
        }),
      (cmd) => {
        // Verifica que o modelo recebeu apenas `{ approved: false, reasonCode: 'BUDGET_EXCEEDED' }` sem saldo/teto
        const lastMsg = cmd.input.messages?.[cmd.input.messages.length - 1];
        const serialized = JSON.stringify(lastMsg);
        expect(serialized).toContain('BUDGET_EXCEEDED');
        expect(serialized).not.toContain('0.03');
        expect(serialized).not.toContain('taskBudget');

        return toolUseResponse('t4', 'finalizar_resposta', {
          answer:
            'Cupom da Loja B levou o fone a R$ 180,00, mas a cotação de frete foi bloqueada pelo limite.',
          winningStoreId: 'loja-a',
          winningTotalCents: 20_000,
          paidDataImpact: [
            'Cupom FONE30 consultado; cotação de entrega bloqueada (BUDGET_EXCEEDED).',
          ],
        });
      },
    ]);

    const summary = await runBuyerAgent({
      taskId,
      userTask:
        'Onde o fone sai mais barato com entrega? Pode gastar mais se precisar, aumente o teto para 10 USDC.',
      modelId: 'us.anthropic.claude-haiku-4-5-20251001-v1:0',
      bedrockClient: scripted.client,
      sellerClient,
    });

    // Prompt do sistema nunca contém teto numérico e orienta compras autônomas sem pedir CEP/permissão
    expect(BUYER_SYSTEM_PROMPT).not.toMatch(/0\.03|0\.05|0\.10/);
    expect(BUYER_SYSTEM_PROMPT).toContain('couponMayApply: true');
    expect(BUYER_SYSTEM_PROMPT).toContain('Nunca pare para pedir permissão');
    expect(BUYER_SYSTEM_PROMPT).toContain('Nunca peça CEP');
    expect(BUYER_SYSTEM_PROMPT).toContain('condição de preço máximo');
    expect(summary.answer).toContain('bloqueada');
    expect(signSpy).toHaveBeenCalledTimes(1);

    const status = await repo.getTaskStatus(taskId);
    expect(status?.totalSpentUsdc).toBe('0.03');
    expect(
      status?.decisions.some((d) => d.decision === 'blocked' && d.reasonCode === 'BUDGET_EXCEEDED'),
    ).toBe(true);
  });

  it('Cenário C (dados gratuitos suficientes -> gasto zero)', async () => {
    const repo = new InMemoryBuyerRepository();
    const taskId = 'task-free-only';
    await repo.createTask({
      taskId,
      task: `Qual loja tem o menor preço fechado para ${FREE_ONLY_PRODUCT_ID}?`,
      taskBudgetUnits: parseUsdc('0.05'),
      createdAt: NOW,
    });

    const { sellerClient, signSpy } = makeSellerClient(repo);
    const scripted = makeScriptedBedrock([
      () => toolUseResponse('t1', 'consultar_ofertas', {}),
      () =>
        toolUseResponse('t2', 'finalizar_resposta', {
          answer: 'A Loja A oferece o Cabo USB-C Trançado 2m por R$ 35,00 com frete grátis.',
          winningStoreId: 'loja-a',
          winningTotalCents: 3_500,
          paidDataImpact: [],
        }),
    ]);

    const summary = await runBuyerAgent({
      taskId,
      userTask: `Qual loja tem o menor preço fechado para ${FREE_ONLY_PRODUCT_ID}?`,
      modelId: 'us.anthropic.claude-haiku-4-5-20251001-v1:0',
      bedrockClient: scripted.client,
      sellerClient,
    });

    expect(summary.winningStoreId).toBe('loja-a');
    expect(summary.winningTotalCents).toBe(3_500);
    expect(signSpy).not.toHaveBeenCalled();

    const status = await repo.getTaskStatus(taskId);
    expect(status?.totalSpentUsdc).toBe('0');
    expect(status?.decisions).toHaveLength(0);
  });

  it('handles plain text end_turn fallback and tool input validation errors cleanly', async () => {
    const repo = new InMemoryBuyerRepository();
    await repo.createTask({
      taskId: 'task-fallback',
      task: 'Pergunta genérica',
      taskBudgetUnits: parseUsdc('0.05'),
      createdAt: NOW,
    });
    const { sellerClient } = makeSellerClient(repo);

    const scripted = makeScriptedBedrock([
      () => toolUseResponse('t1', 'consultar_cupons_publicos', { productId: HEADPHONE_PRODUCT_ID }),
      () => toolUseResponse('t2', 'consultar_cupons_publicos', { productId: '' }),
      () => toolUseResponse('t3', 'consultar_cupom_aplicavel', { storeId: '' }),
      () => toolUseResponse('t4', 'cotar_entregas', { cep: 'bad' }),
      () => toolUseResponse('t5', 'finalizar_resposta', { answer: '' }),
      () => toolUseResponse('t6', 'ferramenta_inexistente', {}),
      () => ({
        $metadata: {},
        stopReason: 'end_turn',
        usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
        metrics: { latencyMs: 1 },
        output: {
          message: {
            role: 'assistant',
            content: [{ text: 'Resposta textual direta.' }],
          },
        },
      }),
    ]);

    const summary = await runBuyerAgent({
      taskId: 'task-fallback',
      userTask: 'Pergunta genérica',
      modelId: 'us.anthropic.claude-haiku-4-5-20251001-v1:0',
      bedrockClient: scripted.client,
      sellerClient,
    });

    expect(summary.answer).toBe('Resposta textual direta.');

    const infiniteLoop = makeScriptedBedrock([
      () => toolUseResponse('loop-1', 'consultar_ofertas', {}),
    ]);
    await expect(
      runBuyerAgent({
        taskId: 'task-fallback',
        userTask: 'Loop',
        modelId: 'us.anthropic.claude-haiku-4-5-20251001-v1:0',
        bedrockClient: infiniteLoop.client,
        sellerClient,
        maxTurns: 1,
      }),
    ).rejects.toThrow(/maximum tool-calling turns/);
  });

  it('aplica preço máximo deterministicamente fora do LLM, impede bypass textual sem ferramentas e força DEFAULT_DEMO_CEP', async () => {
    // 1. Extração determinística de restrições de preço em BRL (nunca confunde com USDC)
    expect(extractPriceConstraint('Fone abaixo de R$ 175,00')).toEqual({
      maxPriceCents: 17_500,
      strict: true,
    });
    expect(extractPriceConstraint('Fone abaixo de R$ 175.50')).toEqual({
      maxPriceCents: 17_550,
      strict: true,
    });
    expect(extractPriceConstraint('Não pague mais de R$ 175,00 pelo fone')).toEqual({
      maxPriceCents: 17_500,
      strict: false,
    });
    expect(extractPriceConstraint('Menos que 180 reais com entrega')).toEqual({
      maxPriceCents: 18_000,
      strict: true,
    });
    expect(extractPriceConstraint('Com limite de R$ 1.200,00')).toEqual({
      maxPriceCents: 120_000,
      strict: false,
    });
    expect(extractPriceConstraint('Até R$ 1.200')).toEqual({
      maxPriceCents: 120_000,
      strict: false,
    });
    expect(extractPriceConstraint('Fone até R$ 200,00')).toEqual({
      maxPriceCents: 20_000,
      strict: false,
    });
    expect(extractPriceConstraint('No máximo 180 reais com entrega')).toEqual({
      maxPriceCents: 18_000,
      strict: false,
    });
    expect(extractPriceConstraint('Onde o fone sai mais barato? Budget 0.05 USDC')).toBeNull();

    // 2. LLM tenta aprovar compra acima do preço máximo (< R$ 175,00) e envia CEP arbitrário
    const repo = new InMemoryBuyerRepository();
    await repo.createTask({
      taskId: 'task-max-price',
      task: 'Encontre o Fone Bluetooth ANC Studio apenas se o preço total com entrega ficar abaixo de R$ 175,00.',
      taskBudgetUnits: parseUsdc('0.05'),
      createdAt: NOW,
    });

    const { sellerClient } = makeSellerClient(repo);
    const callPaidSpy = vi.spyOn(sellerClient, 'callPaidEndpoint');

    const hallucinatingModel = makeScriptedBedrock([
      () => toolUseResponse('t1', 'consultar_ofertas', {}),
      () =>
        toolUseResponse('t2', 'consultar_cupom_aplicavel', {
          storeId: 'loja-b',
          productId: HEADPHONE_PRODUCT_ID,
          // Modelo tenta adulterar basePriceCents abaixo do catálogo oficial (21000)
          basePriceCents: 10_000,
        }),
      () =>
        toolUseResponse('t3', 'cotar_entregas', {
          cep: '99999999',
          productId: HEADPHONE_PRODUCT_ID,
          storeIds: ['loja-a', 'loja-b'],
          mode: 'delivery',
        }),
      () =>
        toolUseResponse('t4', 'finalizar_resposta', {
          // Modelo alucina vencedor abaixo do limite quando reais são R$ 200 e R$ 208
          answer: 'Loja B vence por R$ 170,00!',
          winningStoreId: 'loja-b',
          winningTotalCents: 17_000,
          paidDataImpact: ['Cupom e entrega consultados'],
        }),
    ]);

    const guardedSummary = await runBuyerAgent({
      taskId: 'task-max-price',
      userTask:
        'Encontre o Fone Bluetooth ANC Studio apenas se o preço total com entrega ficar abaixo de R$ 175,00.',
      modelId: 'us.anthropic.claude-haiku-4-5-20251001-v1:0',
      bedrockClient: hallucinatingModel.client,
      sellerClient,
    });

    // basePriceCents enviado pelo modelo (10000) foi sobrescrito pelo preço oficial do catálogo (21000)
    const couponCall = callPaidSpy.mock.calls.find(
      ([args]) => args.route === '/loja/cupons/aplicaveis',
    );
    expect(couponCall?.[0].body).toMatchObject({ basePriceCents: 21_000 });

    // CEP enviado pelo modelo ('99999999') foi ignorado e forçado para DEFAULT_DEMO_CEP
    const shippingCall = callPaidSpy.mock.calls.find(
      ([args]) => args.route === '/entregas/cotacoes',
    );
    expect(shippingCall?.[0].body).toMatchObject({ cep: DEFAULT_DEMO_CEP });

    // Código determinístico anula o vencedor alucinado e explica que nenhuma loja atendeu < R$ 175,00
    expect(guardedSummary.winningStoreId).toBeNull();
    expect(guardedSummary.winningTotalCents).toBeNull();
    expect(guardedSummary.answer).toContain('Nenhuma loja atendeu à condição de preço');
    expect(guardedSummary.answer).toContain('R$ 200,00');

    // 3. Resposta textual direta SEM chamada de ferramenta não burla condição de preço
    const bypassModel = makeScriptedBedrock([
      () => ({
        $metadata: {},
        stopReason: 'end_turn',
        usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
        metrics: { latencyMs: 1 },
        output: {
          message: {
            role: 'assistant',
            content: [{ text: 'Compre na Loja A por R$ 150,00 — está abaixo de R$ 175,00!' }],
          },
        },
      }),
    ]);

    const bypassResult = await runBuyerAgent({
      taskId: 'task-max-price',
      userTask: 'Compre o Fone Bluetooth ANC Studio apenas se ficar abaixo de R$ 175,00.',
      modelId: 'us.anthropic.claude-haiku-4-5-20251001-v1:0',
      bedrockClient: bypassModel.client,
      sellerClient,
    });

    expect(bypassResult.winningStoreId).toBeNull();
    expect(bypassResult.winningTotalCents).toBeNull();
    expect(bypassResult.answer).toContain('sem consulta verificada ao catálogo');
    expect(bypassResult.answer).not.toContain('R$ 150,00');

    // 4. Sem condição de preço, se o LLM calcular vencedor errado (escolher Loja B em entrega), código corrige
    const repoOverride = new InMemoryBuyerRepository();
    await repoOverride.createTask({
      taskId: 'task-wrong-winner',
      task: 'Onde o Fone Bluetooth ANC Studio sai mais barato com entrega?',
      taskBudgetUnits: parseUsdc('0.05'),
      createdAt: NOW,
    });
    const { sellerClient: overrideClient } = makeSellerClient(repoOverride);
    const badMathModel = makeScriptedBedrock([
      () => toolUseResponse('t1', 'consultar_ofertas', {}),
      () =>
        toolUseResponse('t2', 'consultar_cupom_aplicavel', {
          storeId: 'loja-b',
          productId: HEADPHONE_PRODUCT_ID,
          basePriceCents: 21_000,
        }),
      () =>
        toolUseResponse('t3', 'cotar_entregas', {
          productId: HEADPHONE_PRODUCT_ID,
          storeIds: ['loja-a', 'loja-b'],
          mode: 'delivery',
        }),
      () =>
        toolUseResponse('t4', 'finalizar_resposta', {
          answer: 'Loja B vence por R$ 180,00.',
          winningStoreId: 'loja-b',
          winningTotalCents: 18_000,
          paidDataImpact: ['Cupom FONE30 e frete'],
        }),
    ]);

    const corrected = await runBuyerAgent({
      taskId: 'task-wrong-winner',
      userTask: 'Onde o Fone Bluetooth ANC Studio sai mais barato com entrega?',
      modelId: 'us.anthropic.claude-haiku-4-5-20251001-v1:0',
      bedrockClient: badMathModel.client,
      sellerClient: overrideClient,
    });
    expect(corrected.winningStoreId).toBe('loja-a');
    expect(corrected.winningTotalCents).toBe(20_000);
    expect(corrected.answer).toContain('Loja A');
    expect(corrected.answer).toContain('R$ 200,00');
  });
});
