import { describe, expect, it } from 'vitest';
import {
  BASE_SEPOLIA_NETWORK,
  BASE_SEPOLIA_USDC_ASSET,
  DEFAULT_BUDGET_USDC,
  aggregatorCouponsQuerySchema,
  aggregatorCouponsResponseSchema,
  applicableCouponsRequestSchema,
  applicableCouponsResponseSchema,
  catalogStoresResponseSchema,
  createTaskAcceptedResponseSchema,
  createTaskRequestSchema,
  offersResponseSchema,
  paymentDecisionRecordSchema,
  paymentRequiredResponseSchema,
  paymentRequirementSchema,
  shippingQuotesRequestSchema,
  shippingQuotesResponseSchema,
  taskStatusResponseSchema,
  updateCatalogStoresRequestSchema,
} from '../src/schemas.js';

const TEST_PAY_TO = '0x1111111111111111111111111111111111111111';
const TEST_TX_HASH = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const TEST_TIMESTAMP = '2026-04-01T12:00:00Z';

describe('offersResponseSchema', () => {
  it('rejects non-Base-Sepolia network on GET /ofertas', () => {
    const result = offersResponseSchema.safeParse({
      updatedAt: TEST_TIMESTAMP,
      network: 'eip155:8453',
      asset: BASE_SEPOLIA_USDC_ASSET,
      paidEndpoints: [
        {
          route: '/agregador/cupons',
          method: 'GET',
          priceUsdc: '0.01',
          coverage: 'Lojas A e B',
          description: 'Cupons públicos',
          updatedAt: TEST_TIMESTAMP,
        },
      ],
      freeListings: [],
    });
    expect(result.success).toBe(false);
  });

  it('validates strict promotional catalog store schemas (GET/POST /catalogo/lojas)', () => {
    const req = updateCatalogStoresRequestSchema.parse({
      enabledStoreIds: ['loja-promo-c'],
    });
    expect(req.enabledStoreIds).toEqual(['loja-promo-c']);

    expect(
      updateCatalogStoresRequestSchema.safeParse({
        enabledStoreIds: ['loja-inexistente'],
      }).success,
    ).toBe(false);

    expect(
      updateCatalogStoresRequestSchema.safeParse({
        enabledStoreIds: [],
        extraField: true,
      }).success,
    ).toBe(false);

    const res = catalogStoresResponseSchema.parse({
      enabledStoreIds: ['loja-promo-d'],
      stores: [
        {
          storeId: 'loja-promo-c',
          storeName: 'Loja C — Oferta Relâmpago',
          badge: 'Cupom RELAMPAGO45',
          advantage: 'Desconto de R$ 45',
          enabled: false,
        },
        {
          storeId: 'loja-promo-d',
          storeName: 'Loja D — Frete Grátis',
          badge: 'Preço Competitivo',
          advantage: 'Frete grátis a R$ 189',
          enabled: true,
        },
      ],
      updatedAt: TEST_TIMESTAMP,
    });
    expect(res.stores).toHaveLength(2);

    expect(
      catalogStoresResponseSchema.safeParse({
        ...res,
        leakedSecret: 'nope',
      }).success,
    ).toBe(false);
  });
});

describe('paid endpoint schemas', () => {
  it('validates aggregator coupons query and response', () => {
    expect(aggregatorCouponsQuerySchema.parse({ productId: 'fone-bt-anc-01' })).toEqual({
      productId: 'fone-bt-anc-01',
    });

    const parsed = aggregatorCouponsResponseSchema.parse({
      updatedAt: TEST_TIMESTAMP,
      coupons: [
        {
          code: 'FONE30',
          storeId: 'loja-b',
          storeName: 'Loja B',
          productId: 'fone-bt-anc-01',
          description: 'R$ 30 off',
          discountType: 'fixed_cents',
          discountValue: 3_000,
          requiresProfileValidation: true,
          updatedAt: TEST_TIMESTAMP,
        },
      ],
    });
    expect(parsed.coupons).toHaveLength(1);
  });

  it('applies default customerProfile and checks subtotal consistency on applicable coupons', () => {
    const req = applicableCouponsRequestSchema.parse({
      storeId: 'loja-b',
      productId: 'fone-bt-anc-01',
      basePriceCents: 21_000,
    });
    expect(req.customerProfile).toBe('standard');

    const inconsistent = applicableCouponsResponseSchema.safeParse({
      storeId: 'loja-b',
      productId: 'fone-bt-anc-01',
      basePriceCents: 21_000,
      appliedCouponCode: 'FONE30',
      discountCents: 3_000,
      subtotalCents: 19_000,
      updatedAt: TEST_TIMESTAMP,
    });
    expect(inconsistent.success).toBe(false);
  });

  it('validates CEP format and default fulfillment mode on shipping quotes', () => {
    const req = shippingQuotesRequestSchema.parse({
      cep: '01310100',
      productId: 'fone-bt-anc-01',
      storeIds: ['loja-a', 'loja-b'],
    });
    expect(req.mode).toBe('delivery');

    expect(
      shippingQuotesRequestSchema.safeParse({
        cep: '01310-100',
        productId: 'fone-bt-anc-01',
        storeIds: ['loja-a'],
      }).success,
    ).toBe(false);

    const res = shippingQuotesResponseSchema.parse({
      cep: '01310100',
      productId: 'fone-bt-anc-01',
      updatedAt: TEST_TIMESTAMP,
      quotes: [
        {
          storeId: 'loja-a',
          storeName: 'Loja A',
          mode: 'delivery',
          shippingCents: 0,
          estimatedDays: 3,
          pickupAvailable: true,
          pickupCents: 0,
        },
      ],
    });
    expect(res.quotes).toHaveLength(1);
  });
});

describe('HTTP 402 payment requirements schemas', () => {
  const validRequirement = {
    scheme: 'exact',
    network: BASE_SEPOLIA_NETWORK,
    amount: '30000',
    asset: BASE_SEPOLIA_USDC_ASSET,
    payTo: TEST_PAY_TO,
    maxTimeoutSeconds: 60,
  };

  it('accepts x402 v2 payload and rejects v1 or invalid addresses', () => {
    const parsed = paymentRequiredResponseSchema.parse({
      x402Version: 2,
      accepts: [validRequirement],
    });
    expect(parsed.accepts[0]?.amount).toBe('30000');

    expect(
      paymentRequiredResponseSchema.safeParse({
        x402Version: 1,
        accepts: [validRequirement],
      }).success,
    ).toBe(false);

    expect(
      paymentRequirementSchema.safeParse({
        ...validRequirement,
        payTo: 'not-an-address',
      }).success,
    ).toBe(false);
  });
});

describe('task and payment decision schemas', () => {
  it('defaults budgetUsdc to 0.05, allows 0, and rejects extra or malformed fields', () => {
    const defaultReq = createTaskRequestSchema.parse({
      task: 'Onde o fone sai mais barato com entrega?',
    });
    expect(defaultReq.budgetUsdc).toBe(DEFAULT_BUDGET_USDC);

    const zeroReq = createTaskRequestSchema.parse({
      task: 'Consulte apenas dados gratuitos',
      budgetUsdc: '0',
    });
    expect(zeroReq.budgetUsdc).toBe('0');

    expect(
      createTaskRequestSchema.safeParse({
        task: 'Teste',
        budgetUsdc: '-0.01',
      }).success,
    ).toBe(false);

    expect(
      createTaskRequestSchema.safeParse({
        task: 'Teste',
        budgetUsdc: '0.05',
        overrideMaxBudget: '10',
      }).success,
    ).toBe(false);
  });

  it('validates 202 accepted and GET /tasks/:id responses', () => {
    const accepted = createTaskAcceptedResponseSchema.parse({
      taskId: 'task-123',
      status: 'running',
      createdAt: TEST_TIMESTAMP,
    });
    expect(accepted.status).toBe('running');

    const status = taskStatusResponseSchema.parse({
      taskId: 'task-123',
      task: 'Onde este fone sai mais barato com entrega?',
      status: 'completed',
      budgetUsdc: '0.05',
      totalSpentUsdc: '0.05',
      result: {
        answer: 'Loja A vence com R$ 200,00 (frete grátis).',
        winningStoreId: 'loja-a',
        winningTotalCents: 20_000,
        paidDataImpact: [
          'Cupom FONE30 na Loja B reduziu o fone para R$ 180,00.',
          'Frete de R$ 28,00 na Loja B elevou o total para R$ 208,00.',
        ],
      },
      decisions: [
        {
          taskId: 'task-123',
          route: '/loja/cupons/aplicaveis',
          amountUsdc: '0.03',
          decision: 'confirmed',
          reasonCode: null,
          balanceBeforeUsdc: '0.05',
          balanceAfterUsdc: '0.02',
          txHash: TEST_TX_HASH,
          timestamp: TEST_TIMESTAMP,
        },
      ],
      errorMessage: null,
      createdAt: TEST_TIMESTAMP,
      updatedAt: TEST_TIMESTAMP,
    });
    expect(status.totalSpentUsdc).toBe('0.05');
  });

  it('rejects unexpected sensitive fields in payment decision records', () => {
    const result = paymentDecisionRecordSchema.safeParse({
      taskId: 'task-123',
      route: '/entregas/cotacoes',
      amountUsdc: '0.02',
      decision: 'blocked',
      reasonCode: 'BUDGET_EXCEEDED',
      balanceBeforeUsdc: '0',
      balanceAfterUsdc: '0',
      timestamp: TEST_TIMESTAMP,
      authorization: 'Bearer secret-jwt',
    });
    expect(result.success).toBe(false);
  });

  it('validates strict promotional catalog store schemas (GET/POST /catalogo/lojas)', () => {
    const req = updateCatalogStoresRequestSchema.parse({
      enabledStoreIds: ['loja-promo-c'],
    });
    expect(req.enabledStoreIds).toEqual(['loja-promo-c']);

    expect(
      updateCatalogStoresRequestSchema.safeParse({
        enabledStoreIds: ['loja-inexistente'],
      }).success,
    ).toBe(false);

    expect(
      updateCatalogStoresRequestSchema.safeParse({
        enabledStoreIds: [],
        extraField: true,
      }).success,
    ).toBe(false);

    const res = catalogStoresResponseSchema.parse({
      enabledStoreIds: ['loja-promo-d'],
      stores: [
        {
          storeId: 'loja-promo-c',
          storeName: 'Loja C — Oferta Relâmpago',
          badge: 'Cupom RELAMPAGO45',
          advantage: 'Desconto de R$ 45',
          enabled: false,
        },
        {
          storeId: 'loja-promo-d',
          storeName: 'Loja D — Frete Grátis',
          badge: 'Preço Competitivo',
          advantage: 'Frete grátis a R$ 189',
          enabled: true,
        },
      ],
      updatedAt: TEST_TIMESTAMP,
    });
    expect(res.stores).toHaveLength(2);

    expect(
      catalogStoresResponseSchema.safeParse({
        ...res,
        leakedSecret: 'nope',
      }).success,
    ).toBe(false);
  });
});
