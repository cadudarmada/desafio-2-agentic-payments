import {
  BASE_SEPOLIA_NETWORK,
  BASE_SEPOLIA_USDC_ASSET,
  DEFAULT_DEMO_CEP,
  FREE_ONLY_PRODUCT_ID,
  HEADPHONE_PRODUCT_ID,
  aggregatorCouponsResponseSchema,
  applicableCouponsResponseSchema,
  offersResponseSchema,
  paymentRequiredResponseSchema,
  shippingQuotesResponseSchema,
} from '@agentic-shop/shared';
import {
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
  encodePaymentSignatureHeader,
} from '@x402/core/http';
import type { FacilitatorClient } from '@x402/core/server';
import type { PaymentPayload, PaymentRequirements } from '@x402/core/types';
import { describe, expect, it, vi } from 'vitest';
import { createSellerApp } from '../src/app.js';

const TEST_PAY_TO = '0x1111111111111111111111111111111111111111';
const TEST_BUYER = '0x9999999999999999999999999999999999999999';
const TEST_TX_HASH = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

function createMockFacilitator(options?: {
  readonly isValid?: boolean;
  readonly invalidReason?: string;
}): {
  readonly client: FacilitatorClient;
  readonly verifyMock: ReturnType<typeof vi.fn>;
  readonly settleMock: ReturnType<typeof vi.fn>;
} {
  const isValid = options?.isValid ?? true;
  const verifyMock = vi.fn(async () =>
    Promise.resolve(
      isValid
        ? { isValid: true, payer: TEST_BUYER }
        : { isValid: false, invalidReason: options?.invalidReason ?? 'invalid_signature' },
    ),
  );
  const settleMock = vi.fn(async () =>
    Promise.resolve({
      success: true,
      transaction: TEST_TX_HASH,
      network: BASE_SEPOLIA_NETWORK,
      payer: TEST_BUYER,
    }),
  );

  const client: FacilitatorClient = {
    getSupported: vi.fn(async () =>
      Promise.resolve({
        kinds: [
          {
            x402Version: 2,
            scheme: 'exact',
            network: BASE_SEPOLIA_NETWORK,
          },
        ],
        extensions: [],
        signers: {},
      }),
    ),
    verify: verifyMock,
    settle: settleMock,
  };

  return { client, verifyMock, settleMock };
}

function buildPaymentSignatureHeader(accepted: PaymentRequirements, resourceUrl: string): string {
  const payload: PaymentPayload = {
    x402Version: 2,
    resource: {
      url: resourceUrl,
      mimeType: 'application/json',
    },
    accepted,
    payload: {
      signature: '0x' + '11'.repeat(65),
      authorization: {
        from: TEST_BUYER,
        to: accepted.payTo,
        value: accepted.amount,
        validAfter: '0',
        validBefore: '4102444800',
        nonce: '0x' + '22'.repeat(32),
      },
    },
  };
  return encodePaymentSignatureHeader(payload);
}

describe('Seller API — endpoints gratuitos', () => {
  it('GET /ofertas retorna 200 sem pagamento nem login e valida no schema zod', async () => {
    const { client } = createMockFacilitator();
    const app = createSellerApp({ payTo: TEST_PAY_TO, facilitatorClient: client });

    const res = await app.request('/ofertas');
    expect(res.status).toBe(200);

    const parsed = offersResponseSchema.parse(await res.json());
    expect(parsed.network).toBe(BASE_SEPOLIA_NETWORK);
    expect(parsed.paidEndpoints).toHaveLength(3);
    expect(parsed.freeListings.length).toBeGreaterThanOrEqual(4);
  });

  it('GET /health retorna 200 ok sem pagamento', async () => {
    const { client } = createMockFacilitator();
    const app = createSellerApp({ payTo: TEST_PAY_TO, facilitatorClient: client });

    const res = await app.request('/health');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok', network: BASE_SEPOLIA_NETWORK });
  });
});

describe('Seller API — 402 Payment Required sem pagamento', () => {
  it.each([
    {
      method: 'GET',
      path: '/agregador/cupons',
      expectedAmount: '10000',
      expectedPriceUsdc: '0.01',
    },
    {
      method: 'POST',
      path: '/loja/cupons/aplicaveis',
      expectedAmount: '30000',
      expectedPriceUsdc: '0.03',
      body: { storeId: 'loja-b', productId: HEADPHONE_PRODUCT_ID, basePriceCents: 21_000 },
    },
    {
      method: 'POST',
      path: '/entregas/cotacoes',
      expectedAmount: '20000',
      expectedPriceUsdc: '0.02',
      body: {
        cep: DEFAULT_DEMO_CEP,
        productId: HEADPHONE_PRODUCT_ID,
        storeIds: ['loja-a', 'loja-b'],
      },
    },
  ])(
    '$method $path retorna 402 com PAYMENT-REQUIRED válido ($expectedPriceUsdc USDC)',
    async ({ method, path, expectedAmount, expectedPriceUsdc, body }) => {
      const { client } = createMockFacilitator();
      const app = createSellerApp({ payTo: TEST_PAY_TO, facilitatorClient: client });

      const init: RequestInit =
        body !== undefined
          ? {
              method,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(body),
            }
          : { method };

      const res = await app.request(path, init);
      expect(res.status).toBe(402);

      const header = res.headers.get('payment-required');
      expect(header).toBeTruthy();

      const decoded = decodePaymentRequiredHeader(header ?? '');
      const validated = paymentRequiredResponseSchema.parse(decoded);
      const requirement = validated.accepts[0];

      expect(requirement).toBeDefined();
      expect(requirement?.scheme).toBe('exact');
      expect(requirement?.network).toBe(BASE_SEPOLIA_NETWORK);
      expect(requirement?.asset.toLowerCase()).toBe(BASE_SEPOLIA_USDC_ASSET.toLowerCase());
      expect(requirement?.payTo.toLowerCase()).toBe(TEST_PAY_TO.toLowerCase());
      expect(requirement?.amount).toBe(expectedAmount);

      const jsonBody = (await res.json()) as Record<string, unknown>;
      expect(jsonBody).toMatchObject({
        error: 'Payment Required',
        x402Version: 2,
        route: path,
        priceUsdc: expectedPriceUsdc,
        network: BASE_SEPOLIA_NETWORK,
        payTo: TEST_PAY_TO,
      });
    },
  );
});

describe('Seller API — entrega após pagamento válido (facilitador mockado)', () => {
  async function fetchFirstRequirement(
    app: ReturnType<typeof createSellerApp>,
    method: string,
    path: string,
  ): Promise<PaymentRequirements> {
    const unpaid = await app.request(path, { method });
    expect(unpaid.status).toBe(402);
    const decoded = decodePaymentRequiredHeader(unpaid.headers.get('payment-required') ?? '');
    const first = decoded.accepts[0];
    if (!first) throw new Error('Missing payment requirement');
    return first;
  }

  it('GET /agregador/cupons entrega cupons filtrados com PAYMENT-RESPONSE', async () => {
    const { client, verifyMock, settleMock } = createMockFacilitator();
    const app = createSellerApp({ payTo: TEST_PAY_TO, facilitatorClient: client });

    const reqInfo = await fetchFirstRequirement(app, 'GET', '/agregador/cupons');
    const paymentHeader = buildPaymentSignatureHeader(
      reqInfo,
      `http://localhost/agregador/cupons?productId=${HEADPHONE_PRODUCT_ID}`,
    );

    const paid = await app.request(
      `/agregador/cupons?productId=${HEADPHONE_PRODUCT_ID}&storeId=loja-b`,
      {
        method: 'GET',
        headers: { 'payment-signature': paymentHeader },
      },
    );

    expect(paid.status).toBe(200);
    expect(verifyMock).toHaveBeenCalledTimes(1);
    expect(settleMock).toHaveBeenCalledTimes(1);

    const parsed = aggregatorCouponsResponseSchema.parse(await paid.json());
    expect(parsed.coupons).toHaveLength(1);
    expect(parsed.coupons[0]?.code).toBe('FONE30');

    const settleHeader = paid.headers.get('payment-response');
    expect(settleHeader).toBeTruthy();
    const settled = decodePaymentResponseHeader(settleHeader ?? '');
    expect(settled.success).toBe(true);
    expect(settled.transaction).toBe(TEST_TX_HASH);
  });

  it('POST /loja/cupons/aplicaveis retorna subtotal R$ 180,00 para Loja B e fallback sem cupom', async () => {
    const { client } = createMockFacilitator();
    const app = createSellerApp({ payTo: TEST_PAY_TO, facilitatorClient: client });
    const reqInfo = await fetchFirstRequirement(app, 'POST', '/loja/cupons/aplicaveis');
    const paymentHeader = buildPaymentSignatureHeader(
      reqInfo,
      'http://localhost/loja/cupons/aplicaveis',
    );

    const resLojaB = await app.request('/loja/cupons/aplicaveis', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'payment-signature': paymentHeader,
      },
      body: JSON.stringify({
        storeId: 'loja-b',
        productId: HEADPHONE_PRODUCT_ID,
        basePriceCents: 21_000,
      }),
    });
    expect(resLojaB.status).toBe(200);
    const parsedB = applicableCouponsResponseSchema.parse(await resLojaB.json());
    expect(parsedB.appliedCouponCode).toBe('FONE30');
    expect(parsedB.subtotalCents).toBe(18_000);

    const resUnknown = await app.request('/loja/cupons/aplicaveis', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'payment-signature': paymentHeader,
      },
      body: JSON.stringify({
        storeId: 'loja-desconhecida',
        productId: HEADPHONE_PRODUCT_ID,
        basePriceCents: 15_000,
      }),
    });
    expect(resUnknown.status).toBe(200);
    const parsedUnknown = applicableCouponsResponseSchema.parse(await resUnknown.json());
    expect(parsedUnknown.appliedCouponCode).toBeNull();
    expect(parsedUnknown.subtotalCents).toBe(15_000);

    // Tentativa de adulterar basePriceCents para produto conhecido é ignorada (usa preço oficial da fixture)
    const resTampered = await app.request('/loja/cupons/aplicaveis', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'payment-signature': paymentHeader,
      },
      body: JSON.stringify({
        storeId: 'loja-b',
        productId: HEADPHONE_PRODUCT_ID,
        basePriceCents: 10_000,
      }),
    });
    expect(resTampered.status).toBe(200);
    const parsedTampered = applicableCouponsResponseSchema.parse(await resTampered.json());
    expect(parsedTampered.basePriceCents).toBe(21_000);
    expect(parsedTampered.discountCents).toBe(3_000);
    expect(parsedTampered.subtotalCents).toBe(18_000);

    // Produto conhecido sem cupom também usa preço oficial da listagem (não aceita basePriceCents adulterado)
    const resTamperedFree = await app.request('/loja/cupons/aplicaveis', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'payment-signature': paymentHeader,
      },
      body: JSON.stringify({
        storeId: 'loja-a',
        productId: FREE_ONLY_PRODUCT_ID,
        basePriceCents: 500,
      }),
    });
    expect(resTamperedFree.status).toBe(200);
    const parsedTamperedFree = applicableCouponsResponseSchema.parse(await resTamperedFree.json());
    expect(parsedTamperedFree.basePriceCents).toBe(3_500);
    expect(parsedTamperedFree.subtotalCents).toBe(3_500);
  });

  it('POST /entregas/cotacoes retorna cotações de entrega (A vence) e retirada (B vence)', async () => {
    const { client } = createMockFacilitator();
    const app = createSellerApp({ payTo: TEST_PAY_TO, facilitatorClient: client });
    const reqInfo = await fetchFirstRequirement(app, 'POST', '/entregas/cotacoes');
    const paymentHeader = buildPaymentSignatureHeader(
      reqInfo,
      'http://localhost/entregas/cotacoes',
    );

    const deliveryRes = await app.request('/entregas/cotacoes', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'payment-signature': paymentHeader,
      },
      body: JSON.stringify({
        cep: DEFAULT_DEMO_CEP,
        productId: HEADPHONE_PRODUCT_ID,
        storeIds: ['loja-a', 'loja-b'],
        mode: 'delivery',
      }),
    });
    expect(deliveryRes.status).toBe(200);
    const delivery = shippingQuotesResponseSchema.parse(await deliveryRes.json());
    expect(delivery.quotes.find((q) => q.storeId === 'loja-a')?.shippingCents).toBe(0);
    expect(delivery.quotes.find((q) => q.storeId === 'loja-b')?.shippingCents).toBe(2_800);

    const pickupRes = await app.request('/entregas/cotacoes', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'payment-signature': paymentHeader,
      },
      body: JSON.stringify({
        cep: DEFAULT_DEMO_CEP,
        productId: HEADPHONE_PRODUCT_ID,
        storeIds: ['loja-a', 'loja-b'],
        mode: 'pickup',
      }),
    });
    expect(pickupRes.status).toBe(200);
    const pickup = shippingQuotesResponseSchema.parse(await pickupRes.json());
    expect(pickup.quotes.every((q) => q.pickupCents === 0 && q.shippingCents === 0)).toBe(true);
  });

  it('rejeita pagamento inválido no facilitador com 402 sem liquidar', async () => {
    const { client, settleMock } = createMockFacilitator({
      isValid: false,
      invalidReason: 'insufficient_funds',
    });
    const app = createSellerApp({ payTo: TEST_PAY_TO, facilitatorClient: client });
    const reqInfo = await fetchFirstRequirement(app, 'GET', '/agregador/cupons');
    const paymentHeader = buildPaymentSignatureHeader(reqInfo, 'http://localhost/agregador/cupons');

    const res = await app.request('/agregador/cupons', {
      method: 'GET',
      headers: { 'payment-signature': paymentHeader },
    });
    expect(res.status).toBe(402);
    expect(settleMock).not.toHaveBeenCalled();
  });

  it('retorna 400 e não liquida quando query ou body falham na validação Zod / JSON', async () => {
    const { client, settleMock } = createMockFacilitator();
    const app = createSellerApp({ payTo: TEST_PAY_TO, facilitatorClient: client });

    const couponReq = await fetchFirstRequirement(app, 'POST', '/loja/cupons/aplicaveis');
    const couponHeader = buildPaymentSignatureHeader(
      couponReq,
      'http://localhost/loja/cupons/aplicaveis',
    );

    const badJson = await app.request('/loja/cupons/aplicaveis', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'payment-signature': couponHeader },
      body: '{invalid-json',
    });
    expect(badJson.status).toBe(400);

    const badBody = await app.request('/loja/cupons/aplicaveis', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'payment-signature': couponHeader },
      body: JSON.stringify({ storeId: '', productId: HEADPHONE_PRODUCT_ID, basePriceCents: -10 }),
    });
    expect(badBody.status).toBe(400);

    const shipReq = await fetchFirstRequirement(app, 'POST', '/entregas/cotacoes');
    const shipHeader = buildPaymentSignatureHeader(shipReq, 'http://localhost/entregas/cotacoes');

    const badShipJson = await app.request('/entregas/cotacoes', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'payment-signature': shipHeader },
      body: 'not-json',
    });
    expect(badShipJson.status).toBe(400);

    const badCep = await app.request('/entregas/cotacoes', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'payment-signature': shipHeader },
      body: JSON.stringify({ cep: '123', productId: HEADPHONE_PRODUCT_ID, storeIds: ['loja-a'] }),
    });
    expect(badCep.status).toBe(400);

    const aggReq = await fetchFirstRequirement(app, 'GET', '/agregador/cupons');
    const aggHeader = buildPaymentSignatureHeader(aggReq, 'http://localhost/agregador/cupons');
    const badQuery = await app.request('/agregador/cupons?productId=', {
      method: 'GET',
      headers: { 'payment-signature': aggHeader },
    });
    expect(badQuery.status).toBe(400);

    expect(settleMock).not.toHaveBeenCalled();
  });
});
