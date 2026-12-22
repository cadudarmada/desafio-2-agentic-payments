import {
  DEFAULT_DEMO_CEP,
  aggregatorCouponsQuerySchema,
  aggregatorCouponsResponseSchema,
  applicableCouponsRequestSchema,
  applicableCouponsResponseSchema,
  formatBrlFromCents,
  parseBrlToCents,
  shippingQuotesRequestSchema,
  shippingQuotesResponseSchema,
  taskResultSummarySchema,
  type ApplicableCouponsResponse,
  type FulfillmentMode,
  type OffersResponse,
  type ShippingQuote,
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
  '3. Quando uma oferta gratuita indicar cupom potencialmente aplicável (`couponMayApply: true`), nunca descarte essa loja por estimativa nem encerre antes de validar o cupom com `consultar_cupom_aplicavel`, pois o desconto pode superar a diferença de preço ou frete. Da mesma forma, em pedidos com entrega, consulte `cotar_entregas` para lojas com `freeShipping: false` antes de escolher o vencedor (e use `consultar_cupons_publicos` se útil). Nunca pare para pedir permissão ao usuário antes de pagar: a guarda de orçamento do backend autoriza ou bloqueia cada pagamento automaticamente.',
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

export interface PriceConstraint {
  readonly maxPriceCents: number;
  readonly strict: boolean;
}

export interface AgentToolEvidence {
  offers: OffersResponse | null;
  readonly applicableCoupons: Map<string, ApplicableCouponsResponse>;
  readonly shippingQuotes: Map<string, ShippingQuote>;
  readonly quotedProductIds: Set<string>;
  shippingMode: FulfillmentMode | null;
}

interface ConfirmedStoreOffer {
  readonly storeId: string;
  readonly storeName: string;
  readonly subtotalCents: number;
  readonly shippingCents: number;
  readonly totalCents: number;
  readonly couponCode: string | null;
}

const STRICT_PRICE_PATTERNS: readonly RegExp[] = [
  /(?:abaixo de|menor que|menor do que|menos de|menos que|menos do que|<)\s*r\$\s*(\d{1,3}(?:\.\d{3}){1,2}(?:,\d{1,2})?|\d{1,6}[.,]\d{1,2}|\d{1,6})(?!\d)/,
  /(?:abaixo de|menor que|menor do que|menos de|menos que|menos do que|<)\s*(\d{1,3}(?:\.\d{3}){1,2}(?:,\d{1,2})?|\d{1,6}[.,]\d{1,2}|\d{1,6})(?!\d)\s*reais\b/,
];

const INCLUSIVE_PRICE_PATTERNS: readonly RegExp[] = [
  /(?:ate|no maximo|maximo de|preco maximo(?: de)?|limite(?: de)?|nao pag(?:ue|ar) mais de|nao gastar mais de|<=)\s*r\$\s*(\d{1,3}(?:\.\d{3}){1,2}(?:,\d{1,2})?|\d{1,6}[.,]\d{1,2}|\d{1,6})(?!\d)/,
  /(?:ate|no maximo|maximo de|preco maximo(?: de)?|limite(?: de)?|nao pag(?:ue|ar) mais de|nao gastar mais de|<=)\s*(\d{1,3}(?:\.\d{3}){1,2}(?:,\d{1,2})?|\d{1,6}[.,]\d{1,2}|\d{1,6})(?!\d)\s*reais\b/,
];

function normalizeText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

function parseBrazilianAmountToCents(raw: string): number {
  if (raw.includes(',')) {
    return parseBrlToCents(raw.replaceAll('.', ''));
  }
  if (/^\d{1,6}\.\d{1,2}$/.test(raw)) {
    return parseBrlToCents(raw);
  }
  return parseBrlToCents(raw.replaceAll('.', ''));
}

/**
 * Extrai condição de preço máximo em reais (BRL) do pedido do usuário (nunca orçamento USDC).
 */
export function extractPriceConstraint(userTask: string): PriceConstraint | null {
  const normalized = normalizeText(userTask).replace(/\s+/g, ' ').trim();

  for (const pattern of STRICT_PRICE_PATTERNS) {
    const match = pattern.exec(normalized);
    if (match?.[1] !== undefined) {
      return { maxPriceCents: parseBrazilianAmountToCents(match[1]), strict: true };
    }
  }

  for (const pattern of INCLUSIVE_PRICE_PATTERNS) {
    const match = pattern.exec(normalized);
    if (match?.[1] !== undefined) {
      return { maxPriceCents: parseBrazilianAmountToCents(match[1]), strict: false };
    }
  }

  return null;
}

function inferFulfillmentMode(userTask: string, evidence: AgentToolEvidence): FulfillmentMode {
  if (evidence.shippingMode !== null) {
    return evidence.shippingMode;
  }
  const normalized = normalizeText(userTask);
  return /\b(?:retirada|retirar|pickup)\b/.test(normalized) ? 'pickup' : 'delivery';
}

function resolveTargetProductId(userTask: string, evidence: AgentToolEvidence): string | null {
  if (evidence.quotedProductIds.size === 1) {
    const [singleProductId] = evidence.quotedProductIds;
    if (singleProductId !== undefined) {
      return singleProductId;
    }
  }

  if (!evidence.offers) {
    return null;
  }

  const normalizedTask = normalizeText(userTask);
  const uniqueProducts = new Map<string, string>();
  for (const listing of evidence.offers.freeListings) {
    if (!uniqueProducts.has(listing.productId)) {
      uniqueProducts.set(listing.productId, listing.productName);
    }
  }

  for (const productId of uniqueProducts.keys()) {
    if (normalizedTask.includes(normalizeText(productId))) {
      return productId;
    }
  }

  let bestProductId: string | null = null;
  let bestScore = 0;

  for (const [productId, productName] of uniqueProducts.entries()) {
    const tokens = normalizeText(productName)
      .split(/[^a-z0-9-]+/)
      .filter((token) => token.length >= 4);
    let score = 0;
    for (const token of tokens) {
      if (normalizedTask.includes(token)) {
        score += 1;
      }
    }
    if (score > bestScore) {
      bestScore = score;
      bestProductId = productId;
    }
  }

  return bestProductId;
}

function buildDeterministicAnswer(params: {
  readonly mode: FulfillmentMode;
  readonly constraint: PriceConstraint | null;
  readonly confirmedOffers: readonly ConfirmedStoreOffer[];
  readonly winner: ConfirmedStoreOffer | null;
}): string {
  const modeLabel = params.mode === 'pickup' ? 'retirada' : 'entrega';
  const comparisonLines = params.confirmedOffers.map((offer) => {
    const couponSuffix = offer.couponCode ? ` (cupom ${offer.couponCode})` : '';
    const shippingLabel =
      offer.shippingCents === 0
        ? params.mode === 'pickup'
          ? 'retirada grátis'
          : 'frete grátis'
        : `frete ${formatBrlFromCents(offer.shippingCents)}`;
    return `- **${offer.storeName}**: ${formatBrlFromCents(offer.totalCents)} (${formatBrlFromCents(offer.subtotalCents)}${couponSuffix} + ${shippingLabel})`;
  });

  if (params.constraint !== null && params.winner === null) {
    const opLabel = params.constraint.strict ? 'abaixo de' : 'até';
    const limitLabel = formatBrlFromCents(params.constraint.maxPriceCents);
    const closest = params.confirmedOffers[0];
    const lines = [
      `Nenhuma loja atendeu à condição de preço (${opLabel} ${limitLabel}) para ${modeLabel}.`,
    ];
    if (closest) {
      lines.push(
        `A opção confirmada mais próxima foi **${closest.storeName}** por **${formatBrlFromCents(closest.totalCents)}**.`,
      );
    }
    if (comparisonLines.length > 0) {
      lines.push('', ...comparisonLines);
    }
    return lines.join('\n');
  }

  if (params.winner !== null) {
    const lines = [
      `**${params.winner.storeName}** vence com o menor total confirmado para ${modeLabel}: **${formatBrlFromCents(params.winner.totalCents)}**.`,
    ];
    if (comparisonLines.length > 0) {
      lines.push('', ...comparisonLines);
    }
    return lines.join('\n');
  }

  return 'Não foi possível confirmar o preço total de nenhuma oferta com os dados coletados.';
}

/**
 * Reconcilia deterministicamente o resultado final com os dados reais das ferramentas,
 * impedindo que o LLM invente totais, escolha o vencedor errado ou burle o preço máximo.
 */
export function reconcileResultWithEvidence(
  userTask: string,
  evidence: AgentToolEvidence,
  candidate: TaskResultSummary,
  isPlainTextFallback: boolean,
): TaskResultSummary {
  const constraint = extractPriceConstraint(userTask);

  // Sem consulta ao catálogo via ferramenta, nunca aceitar decisão de compra ou condição de preço do LLM
  if (!evidence.offers) {
    if (constraint !== null) {
      const opLabel = constraint.strict ? 'abaixo de' : 'até';
      return taskResultSummarySchema.parse({
        answer: `Nenhuma loja pôde ser confirmada dentro da condição de preço (${opLabel} ${formatBrlFromCents(constraint.maxPriceCents)}) sem consulta verificada ao catálogo.`,
        winningStoreId: null,
        winningTotalCents: null,
        paidDataImpact: [],
      });
    }
    return taskResultSummarySchema.parse({
      answer: candidate.answer,
      winningStoreId: null,
      winningTotalCents: null,
      paidDataImpact: candidate.paidDataImpact,
    });
  }

  const mode = inferFulfillmentMode(userTask, evidence);
  const targetProductId = resolveTargetProductId(userTask, evidence);

  if (targetProductId === null) {
    if (constraint !== null) {
      const opLabel = constraint.strict ? 'abaixo de' : 'até';
      return taskResultSummarySchema.parse({
        answer: `Nenhuma oferta verificada do catálogo atendeu à condição de preço (${opLabel} ${formatBrlFromCents(constraint.maxPriceCents)}).`,
        winningStoreId: null,
        winningTotalCents: null,
        paidDataImpact: candidate.paidDataImpact,
      });
    }
    return taskResultSummarySchema.parse({
      answer: candidate.answer,
      winningStoreId: null,
      winningTotalCents: null,
      paidDataImpact: candidate.paidDataImpact,
    });
  }

  const confirmedOffers: ConfirmedStoreOffer[] = [];
  for (const listing of evidence.offers.freeListings) {
    if (listing.productId !== targetProductId) continue;

    const key = `${listing.productId}:${listing.storeId}`;
    const coupon = evidence.applicableCoupons.get(key);
    // Ancora sempre no preço base oficial da listagem do catálogo (defesa em profundidade)
    const discountCents = coupon ? Math.min(coupon.discountCents, listing.basePriceCents) : 0;
    const subtotalCents = listing.basePriceCents - discountCents;
    const quote = evidence.shippingQuotes.get(key);

    let shippingCents: number | null;
    if (mode === 'pickup') {
      if (!listing.pickupAvailable) {
        shippingCents = null;
      } else if (quote?.mode === 'pickup') {
        shippingCents = quote.pickupCents;
      } else {
        shippingCents = listing.pickupPriceCents;
      }
    } else if (listing.freeShipping) {
      shippingCents = 0;
    } else if (quote?.mode === 'delivery') {
      shippingCents = quote.shippingCents;
    } else {
      shippingCents = null;
    }

    if (shippingCents !== null) {
      confirmedOffers.push({
        storeId: listing.storeId,
        storeName: listing.storeName,
        subtotalCents,
        shippingCents,
        totalCents: subtotalCents + shippingCents,
        couponCode: coupon?.appliedCouponCode ?? null,
      });
    }
  }

  confirmedOffers.sort((a, b) => a.totalCents - b.totalCents || a.storeId.localeCompare(b.storeId));

  const qualifying =
    constraint !== null
      ? confirmedOffers.filter((offer) =>
          constraint.strict
            ? offer.totalCents < constraint.maxPriceCents
            : offer.totalCents <= constraint.maxPriceCents,
        )
      : confirmedOffers;

  const winner = qualifying[0] ?? null;
  const expectedStoreId = winner?.storeId ?? null;
  const expectedTotalCents = winner?.totalCents ?? null;

  const llmDisagreed =
    candidate.winningStoreId !== expectedStoreId ||
    candidate.winningTotalCents !== expectedTotalCents;
  const shouldOverrideAnswer = llmDisagreed || (isPlainTextFallback && constraint !== null);

  return taskResultSummarySchema.parse({
    answer: shouldOverrideAnswer
      ? buildDeterministicAnswer({ mode, constraint, confirmedOffers, winner })
      : candidate.answer,
    winningStoreId: expectedStoreId,
    winningTotalCents: expectedTotalCents,
    paidDataImpact: candidate.paidDataImpact,
  });
}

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
  evidence: AgentToolEvidence,
): Promise<{
  readonly ok: boolean;
  readonly payload: Record<string, unknown>;
  readonly finalSummary?: TaskResultSummary;
}> {
  if (name === 'consultar_ofertas') {
    const offers = await sellerClient.fetchOffers();
    evidence.offers = offers;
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
    // Sobrescreve `basePriceCents` com o preço oficial da listagem de `GET /ofertas`
    let normalizedInput: unknown = input;
    if (
      typeof input === 'object' &&
      input !== null &&
      !Array.isArray(input) &&
      evidence.offers !== null
    ) {
      const record = input as Record<string, unknown>;
      const officialListing = evidence.offers.freeListings.find(
        (listing) => listing.storeId === record.storeId && listing.productId === record.productId,
      );
      if (officialListing) {
        normalizedInput = {
          ...record,
          basePriceCents: officialListing.basePriceCents,
        };
      }
    }

    const parsed = applicableCouponsRequestSchema.safeParse(normalizedInput);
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
    if (result.ok) {
      evidence.applicableCoupons.set(
        `${result.data.productId}:${result.data.storeId}`,
        result.data,
      );
      evidence.quotedProductIds.add(result.data.productId);
    }
    return {
      ok: result.ok,
      payload: result.ok
        ? { ok: true, payment: result.feedback, data: result.data }
        : { ok: false, payment: result.feedback },
    };
  }

  if (name === 'cotar_entregas') {
    // Força DEFAULT_DEMO_CEP ignorando qualquer `cep` eventualmente enviado pelo modelo
    const rawShippingInput =
      typeof input === 'object' && input !== null && !Array.isArray(input)
        ? {
            ...(input as Record<string, unknown>),
            cep: DEFAULT_DEMO_CEP,
          }
        : input;
    const parsed = shippingQuotesRequestSchema.safeParse(rawShippingInput);
    if (!parsed.success) {
      return { ok: false, payload: { ok: false, error: 'INVALID_TOOL_INPUT' } };
    }
    evidence.shippingMode = parsed.data.mode;
    const expectedPriceUsdc = offerPrices.get('/entregas/cotacoes');
    const result = await sellerClient.callPaidEndpoint({
      taskId,
      route: '/entregas/cotacoes',
      method: 'POST',
      body: parsed.data,
      responseSchema: shippingQuotesResponseSchema,
      ...(expectedPriceUsdc !== undefined ? { expectedPriceUsdc } : {}),
    });
    if (result.ok) {
      evidence.quotedProductIds.add(result.data.productId);
      for (const quote of result.data.quotes) {
        evidence.shippingQuotes.set(`${result.data.productId}:${quote.storeId}`, quote);
      }
    }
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
 * O modelo escolhe o que consultar; a guarda determinística no `sellerClient` decide se pode pagar,
 * e o cálculo final de totais/preço máximo é validado em código fora do LLM.
 */
export async function runBuyerAgent(params: RunBuyerAgentParams): Promise<TaskResultSummary> {
  const maxTurns = params.maxTurns ?? 8;
  const offerPrices = new Map<string, string>();
  const evidence: AgentToolEvidence = {
    offers: null,
    applicableCoupons: new Map(),
    shippingQuotes: new Map(),
    quotedProductIds: new Set(),
    shippingMode: null,
  };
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
      const plainCandidate = taskResultSummarySchema.parse({
        answer:
          answer.length > 0
            ? answer
            : 'Não foi possível gerar uma recomendação com os dados disponíveis.',
        winningStoreId: null,
        winningTotalCents: null,
        paidDataImpact: [],
      });
      return reconcileResultWithEvidence(params.userTask, evidence, plainCandidate, true);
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
        evidence,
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
      return reconcileResultWithEvidence(params.userTask, evidence, finalSummary, false);
    }

    messages.push({
      role: 'user',
      content: toolResultBlocks,
    });
  }

  throw new Error('Buyer agent reached maximum tool-calling turns without finishing');
}
