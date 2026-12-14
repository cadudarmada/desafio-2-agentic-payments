import {
  DEFAULT_DEMO_CEP,
  aggregatorCouponsQuerySchema,
  aggregatorCouponsResponseSchema,
  applicableCouponsRequestSchema,
  applicableCouponsResponseSchema,
  shippingQuotesRequestSchema,
  shippingQuotesResponseSchema,
  taskResultSummarySchema,
  type TaskResultSummary,
} from '@agentic-shop/shared';
import {
  ConverseCommand,
  type ContentBlock,
  type ConverseCommandOutput,
  type Message,
  type Tool,
} from '@aws-sdk/client-bedrock-runtime';
import type { GuardedSellerClient } from './x402-client.js';

export interface BedrockConverseClient {
  send(command: ConverseCommand): Promise<ConverseCommandOutput>;
}

export interface RunBuyerAgentParams {
  readonly taskId: string;
  readonly userTask: string;
  readonly modelId: string;
  readonly bedrockClient: BedrockConverseClient;
  readonly sellerClient: GuardedSellerClient;
  readonly maxTurns?: number;
}

/**
 * Prompt de sistema do agente comprador.
 * REGRA 6 (AGENTS.md): nunca menciona nem recebe teto ou saldo restante.
 */
export const BUYER_SYSTEM_PROMPT = [
  'Você é um agente de compras econômico e autônomo que descobre onde um produto sai mais barato.',
  'Regras obrigatórias de operação:',
  '1. Sempre chame primeiro a ferramenta gratuita `consultar_ofertas` para ler preços base, condições gratuitas e custos das rotas pagas.',
  '2. Se os dados gratuitos já forem suficientes para responder com certeza (todas as opções têm frete grátis confirmado e `couponMayApply: false`), responda imediatamente sem chamar ferramentas pagas.',
  '3. Quando uma oferta gratuita indicar cupom potencialmente aplicável (`couponMayApply: true`) ou exigir cotação de entrega (`freeShipping: false` em pedidos com entrega), consulte autonomamente os endpoints pagos necessários (`consultar_cupom_aplicavel`, `cotar_entregas` e, se útil, `consultar_cupons_publicos`). Nunca pare para pedir permissão ao usuário antes de pagar: a guarda de orçamento do backend autoriza ou bloqueia cada pagamento automaticamente.',
  '4. Nunca peça CEP, endereço ou dados pessoais ao usuário: chame `cotar_entregas` diretamente com `productId`, `storeIds` e `mode` (`delivery` ou `pickup`), pois o sistema resolve a entrega automaticamente.',
  '5. Se uma consulta paga for bloqueada (`approved: false`), respeite o bloqueio sem insistir e conclua com os dados já coletados, informando claramente o que não pôde ser consultado.',
  '6. Quando o pedido estipular uma condição de preço máximo ou preço alvo (ex.: "abaixo de R$ 175,00" ou "até R$ 200,00"), compare rigorosamente o preço total líquido (após desconto + entrega/retirada) com essa condição. Se nenhuma loja atender ao critério, declare claramente que nenhuma opção atendeu à condição de preço (use `winningStoreId: null` e `winningTotalCents: null`) e informe a opção mais próxima encontrada.',
  '7. Ao finalizar, chame `finalizar_resposta` com uma resposta direta, objetiva e limpa: apresente apenas a comparação final com preços líquidos já descontados em reais (ex.: R$ 200,00, nunca repita valores em centavos entre parênteses) e declare claramente qual loja venceu e por quê (ou por que nenhuma atendeu à condição de preço).',
].join('\n');

/** Ferramentas expostas ao modelo (nenhuma aceita teto/orçamento como parâmetro). */
const AGENT_TOOLS: Tool[] = [
  {
    toolSpec: {
      name: 'consultar_ofertas',
      description:
        'Consulta gratuita (GET /ofertas) com catálogo de listagens gratuitas e preços/cobertura das rotas pagas.',
      inputSchema: {
        json: {
          type: 'object',
          properties: {},
          additionalProperties: false,
        },
      },
    },
  },
  {
    toolSpec: {
      name: 'consultar_cupons_publicos',
      description: 'Consulta paga (GET /agregador/cupons) de cupons públicos por produto ou loja.',
      inputSchema: {
        json: {
          type: 'object',
          properties: {
            productId: { type: 'string' },
            storeId: { type: 'string' },
          },
          additionalProperties: false,
        },
      },
    },
  },
  {
    toolSpec: {
      name: 'consultar_cupom_aplicavel',
      description:
        'Consulta paga (POST /loja/cupons/aplicaveis) que calcula o melhor cupom elegível e o subtotal após desconto em centavos.',
      inputSchema: {
        json: {
          type: 'object',
          properties: {
            storeId: { type: 'string' },
            productId: { type: 'string' },
            basePriceCents: { type: 'integer' },
            customerProfile: { type: 'string', enum: ['standard', 'first_purchase', 'member'] },
          },
          required: ['storeId', 'productId', 'basePriceCents'],
          additionalProperties: false,
        },
      },
    },
  },
  {
    toolSpec: {
      name: 'cotar_entregas',
      description:
        'Consulta paga (POST /entregas/cotacoes) que calcula frete e prazo para entrega ou retirada.',
      inputSchema: {
        json: {
          type: 'object',
          properties: {
            productId: { type: 'string' },
            storeIds: { type: 'array', items: { type: 'string' } },
            mode: { type: 'string', enum: ['delivery', 'pickup'] },
          },
          required: ['productId', 'storeIds'],
          additionalProperties: false,
        },
      },
    },
  },
  {
    toolSpec: {
      name: 'finalizar_resposta',
      description: 'Entrega o resumo estruturado final da recomendação de compra ao usuário.',
      inputSchema: {
        json: {
          type: 'object',
          properties: {
            answer: { type: 'string' },
            winningStoreId: { type: ['string', 'null'] },
            winningTotalCents: { type: ['integer', 'null'] },
            paidDataImpact: { type: 'array', items: { type: 'string' } },
          },
          required: ['answer', 'winningStoreId', 'winningTotalCents', 'paidDataImpact'],
          additionalProperties: false,
        },
      },
    },
  },
];

function extractTextFromBlocks(blocks: readonly ContentBlock[]): string {
  return blocks
    .map((block) => ('text' in block && typeof block.text === 'string' ? block.text : ''))
    .filter((text) => text.length > 0)
    .join('\n')
    .trim();
}

async function executeToolCall(
  name: string,
  input: unknown,
  taskId: string,
  sellerClient: GuardedSellerClient,
  offerPrices: Map<string, string>,
): Promise<{
  readonly ok: boolean;
  readonly payload: Record<string, unknown>;
  readonly finalSummary?: TaskResultSummary;
}> {
  if (name === 'consultar_ofertas') {
    const offers = await sellerClient.fetchOffers();
    for (const endpoint of offers.paidEndpoints) {
      offerPrices.set(endpoint.route, endpoint.priceUsdc);
    }
    return { ok: true, payload: { ok: true, offers } };
  }

  if (name === 'consultar_cupons_publicos') {
    const parsed = aggregatorCouponsQuerySchema.safeParse(input ?? {});
    if (!parsed.success) {
      return { ok: false, payload: { ok: false, error: 'INVALID_TOOL_INPUT' } };
    }
    const query: Record<string, string | undefined> = {
      productId: parsed.data.productId,
      storeId: parsed.data.storeId,
    };
    const expectedPriceUsdc = offerPrices.get('/agregador/cupons');
    const result = await sellerClient.callPaidEndpoint({
      taskId,
      route: '/agregador/cupons',
      method: 'GET',
      query,
      responseSchema: aggregatorCouponsResponseSchema,
      ...(expectedPriceUsdc !== undefined ? { expectedPriceUsdc } : {}),
    });
    return {
      ok: result.ok,
      payload: result.ok
        ? { ok: true, payment: result.feedback, data: result.data }
        : { ok: false, payment: result.feedback },
    };
  }

  if (name === 'consultar_cupom_aplicavel') {
    const parsed = applicableCouponsRequestSchema.safeParse(input);
    if (!parsed.success) {
      return { ok: false, payload: { ok: false, error: 'INVALID_TOOL_INPUT' } };
    }
    const expectedPriceUsdc = offerPrices.get('/loja/cupons/aplicaveis');
    const result = await sellerClient.callPaidEndpoint({
      taskId,
      route: '/loja/cupons/aplicaveis',
      method: 'POST',
      body: parsed.data,
      responseSchema: applicableCouponsResponseSchema,
      ...(expectedPriceUsdc !== undefined ? { expectedPriceUsdc } : {}),
    });
    return {
      ok: result.ok,
      payload: result.ok
        ? { ok: true, payment: result.feedback, data: result.data }
        : { ok: false, payment: result.feedback },
    };
  }

  if (name === 'cotar_entregas') {
    const rawShippingInput =
      typeof input === 'object' && input !== null && !Array.isArray(input)
        ? {
            cep: DEFAULT_DEMO_CEP,
            ...(input as Record<string, unknown>),
          }
        : input;
    const parsed = shippingQuotesRequestSchema.safeParse(rawShippingInput);
    if (!parsed.success) {
      return { ok: false, payload: { ok: false, error: 'INVALID_TOOL_INPUT' } };
    }
    const expectedPriceUsdc = offerPrices.get('/entregas/cotacoes');
    const result = await sellerClient.callPaidEndpoint({
      taskId,
      route: '/entregas/cotacoes',
      method: 'POST',
      body: parsed.data,
      responseSchema: shippingQuotesResponseSchema,
      ...(expectedPriceUsdc !== undefined ? { expectedPriceUsdc } : {}),
    });
    return {
      ok: result.ok,
      payload: result.ok
        ? { ok: true, payment: result.feedback, data: result.data }
        : { ok: false, payment: result.feedback },
    };
  }

  if (name === 'finalizar_resposta') {
    const parsed = taskResultSummarySchema.safeParse(input);
    if (!parsed.success) {
      return { ok: false, payload: { ok: false, error: 'INVALID_FINAL_SUMMARY' } };
    }
    return { ok: true, payload: { ok: true }, finalSummary: parsed.data };
  }

  return { ok: false, payload: { ok: false, error: 'UNKNOWN_TOOL' } };
}

/**
 * Executa o loop agêntico direto na Amazon Bedrock Converse API.
 * O modelo escolhe o que consultar; a guarda determinística no `sellerClient` decide se pode pagar.
 */
export async function runBuyerAgent(params: RunBuyerAgentParams): Promise<TaskResultSummary> {
  const maxTurns = params.maxTurns ?? 8;
  const offerPrices = new Map<string, string>();
  const messages: Message[] = [
    {
      role: 'user',
      content: [{ text: params.userTask }],
    },
  ];

  for (let turn = 0; turn < maxTurns; turn += 1) {
    const output = await params.bedrockClient.send(
      new ConverseCommand({
        modelId: params.modelId,
        system: [{ text: BUYER_SYSTEM_PROMPT }],
        messages,
        toolConfig: { tools: AGENT_TOOLS },
        inferenceConfig: { temperature: 0 },
      }),
    );

    const assistantMessage = output.output?.message;
    const blocks = assistantMessage?.content ?? [];
    if (assistantMessage) {
      messages.push(assistantMessage);
    }

    const toolUses = blocks.flatMap((block) => ('toolUse' in block ? [block.toolUse] : []));

    if (toolUses.length === 0) {
      const answer = extractTextFromBlocks(blocks);
      return taskResultSummarySchema.parse({
        answer:
          answer.length > 0
            ? answer
            : 'Não foi possível gerar uma recomendação com os dados disponíveis.',
        winningStoreId: null,
        winningTotalCents: null,
        paidDataImpact: [],
      });
    }

    const toolResultBlocks: ContentBlock[] = [];
    let finalSummary: TaskResultSummary | undefined;

    for (const toolUse of toolUses) {
      const toolUseId = toolUse.toolUseId ?? 'unknown';
      const toolName = toolUse.name ?? '';
      const exec = await executeToolCall(
        toolName,
        toolUse.input,
        params.taskId,
        params.sellerClient,
        offerPrices,
      );

      if (exec.finalSummary) {
        finalSummary = exec.finalSummary;
      }

      toolResultBlocks.push({
        toolResult: {
          toolUseId,
          content: [{ json: exec.payload as never }],
          status: exec.ok ? 'success' : 'error',
        },
      });
    }

    if (finalSummary) {
      return finalSummary;
    }

    messages.push({
      role: 'user',
      content: toolResultBlocks,
    });
  }

  throw new Error('Buyer agent reached maximum tool-calling turns without finishing');
}
