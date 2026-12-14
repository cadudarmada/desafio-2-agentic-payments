import {
  BASE_SEPOLIA_NETWORK,
  DEFAULT_DEMO_CEP,
  HEADPHONE_PRODUCT_ID,
  KEYBOARD_PRODUCT_ID,
  MOUSE_PRODUCT_ID,
  aggregatorCouponsResponseSchema,
  applicableCouponsResponseSchema,
  catalogStoresResponseSchema,
  offersResponseSchema,
  shippingQuotesResponseSchema,
} from '@agentic-shop/shared';
import { GetCommand, PutCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from '@x402/core/http';
import type { FacilitatorClient } from '@x402/core/server';
import type { PaymentPayload } from '@x402/core/types';
import { describe, expect, it, vi } from 'vitest';
import { createSellerApp } from '../src/app.js';
import {
  createSellerAccessTokenVerifier,
  extractBearerToken,
  type SellerAccessTokenVerifier,
} from '../src/auth.js';
import {
  CATALOG_PROMO_STORES_ITEM_KEY,
  DynamoCatalogStore,
  InMemoryCatalogStore,
} from '../src/catalog-store.js';

const TEST_PAY_TO = '0x1111111111111111111111111111111111111111';
const TEST_BUYER = '0x9999999999999999999999999999999999999999';
const TEST_NOW = '2026-04-01T15:00:00Z';

function makeMockFacilitator(): FacilitatorClient {
  return {
    getSupported: vi.fn(() =>
      Promise.resolve({
        kinds: [{ x402Version: 2, scheme: 'exact', network: BASE_SEPOLIA_NETWORK }],
        extensions: [],
        signers: {},
      }),
    ),
    verify: vi.fn(() => Promise.resolve({ isValid: true, payer: TEST_BUYER })),
    settle: vi.fn(() =>
      Promise.resolve({
        success: true,
        transaction: `0x${'c'.repeat(64)}`,
        network: BASE_SEPOLIA_NETWORK,
        payer: TEST_BUYER,
      }),
    ),
  };
}

function makeMockVerifier(validToken: string): SellerAccessTokenVerifier {
  return {
    verify(token: string) {
      if (token === validToken) {
        return Promise.resolve({ sub: 'admin-user-1' });
      }
      return Promise.reject(new Error('Invalid access token'));
    },
  };
}

async function paidRequest(
  app: ReturnType<typeof createSellerApp>,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
): Promise<Response> {
  const unpaid = await app.request(path, { method });
  expect(unpaid.status).toBe(402);
  const req = decodePaymentRequiredHeader(unpaid.headers.get('payment-required') ?? '').accepts[0];
  if (!req) throw new Error('Missing requirement');

  const payload: PaymentPayload = {
    x402Version: 2,
    resource: { url: `http://localhost${path}`, mimeType: 'application/json' },
    accepted: req,
    payload: {
      signature: `0x${'11'.repeat(65)}`,
      authorization: {
        from: TEST_BUYER,
        to: req.payTo,
        value: req.amount,
        validAfter: '0',
        validBefore: '4102444800',
        nonce: `0x${'22'.repeat(32)}`,
      },
    },
  };

  const headers: Record<string, string> = {
    'payment-signature': encodePaymentSignatureHeader(payload),
  };
  if (method === 'POST') {
    headers['content-type'] = 'application/json';
  }
  return app.request(path, {
    method,
    headers,
    ...(method === 'POST' ? { body: JSON.stringify(body) } : {}),
  });
}

describe('Promotional catalog stores toggle & persistence', () => {
  it('GET /catalogo/lojas is public and starts with extra stores disabled; POST /catalogo/lojas requires Cognito token', async () => {
    const app = createSellerApp({
      payTo: TEST_PAY_TO,
      facilitatorClient: makeMockFacilitator(),
      catalogStore: new InMemoryCatalogStore(),
      tokenVerifier: makeMockVerifier('valid-token'),
      now: () => TEST_NOW,
    });

    const initialRes = await app.request('/catalogo/lojas');
    expect(initialRes.status).toBe(200);
    const initial = catalogStoresResponseSchema.parse(await initialRes.json());
    expect(initial.enabledStoreIds).toEqual([]);
    expect(initial.stores.every((store) => !store.enabled)).toBe(true);

    // Sem token ou token inválido -> 401
    expect(
      (
        await app.request('/catalogo/lojas', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ enabledStoreIds: ['loja-promo-c'] }),
        })
      ).status,
    ).toBe(401);

    expect(
      (
        await app.request('/catalogo/lojas', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: 'Bearer wrong-token',
          },
          body: JSON.stringify({ enabledStoreIds: ['loja-promo-c'] }),
        })
      ).status,
    ).toBe(401);

    // JSON/body inválido -> 400
    expect(
      (
        await app.request('/catalogo/lojas', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer valid-token' },
          body: '{broken',
        })
      ).status,
    ).toBe(400);

    expect(
      (
        await app.request('/catalogo/lojas', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer valid-token' },
          body: JSON.stringify({ enabledStoreIds: ['loja-desconhecida'] }),
        })
      ).status,
    ).toBe(400);

    // Habilita lojas promocionais C e D com token válido (deduplica IDs repetidos)
    const enableRes = await app.request('/catalogo/lojas', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer valid-token' },
      body: JSON.stringify({ enabledStoreIds: ['loja-promo-c', 'loja-promo-d', 'loja-promo-c'] }),
    });
    expect(enableRes.status).toBe(200);
    const enabled = catalogStoresResponseSchema.parse(await enableRes.json());
    expect(enabled.enabledStoreIds).toEqual(['loja-promo-c', 'loja-promo-d']);
    expect(enabled.stores.every((store) => store.enabled)).toBe(true);

    // GET /ofertas agora inclui Loja C e Loja D além das lojas base
    const offersRes = await app.request('/ofertas');
    const offers = offersResponseSchema.parse(await offersRes.json());
    const headphoneStores = offers.freeListings
      .filter((item) => item.productId === HEADPHONE_PRODUCT_ID)
      .map((item) => item.storeId);
    expect(headphoneStores).toEqual(['loja-a', 'loja-b', 'loja-promo-c', 'loja-promo-d']);

    // GET /agregador/cupons inclui cupom RELAMPAGO45 da Loja C
    const aggRes = await paidRequest(
      app,
      'GET',
      `/agregador/cupons?productId=${HEADPHONE_PRODUCT_ID}`,
    );
    expect(aggRes.status).toBe(200);
    const agg = aggregatorCouponsResponseSchema.parse(await aggRes.json());
    expect(agg.coupons.map((c) => c.code)).toContain('RELAMPAGO45');

    // POST /loja/cupons/aplicaveis aplica RELAMPAGO45 na Loja C (R$ 205 -> R$ 160)
    const couponRes = await paidRequest(app, 'POST', '/loja/cupons/aplicaveis', {
      storeId: 'loja-promo-c',
      productId: HEADPHONE_PRODUCT_ID,
      basePriceCents: 20_500,
    });
    expect(couponRes.status).toBe(200);
    const coupon = applicableCouponsResponseSchema.parse(await couponRes.json());
    expect(coupon.appliedCouponCode).toBe('RELAMPAGO45');
    expect(coupon.subtotalCents).toBe(16_000);

    // POST /entregas/cotacoes retorna frete R$ 15 na Loja C e frete grátis na Loja D
    const quotesRes = await paidRequest(app, 'POST', '/entregas/cotacoes', {
      cep: DEFAULT_DEMO_CEP,
      productId: HEADPHONE_PRODUCT_ID,
      storeIds: ['loja-a', 'loja-promo-c', 'loja-promo-d'],
      mode: 'delivery',
    });
    expect(quotesRes.status).toBe(200);
    const quotes = shippingQuotesResponseSchema.parse(await quotesRes.json());
    expect(quotes.quotes.find((q) => q.storeId === 'loja-promo-c')?.shippingCents).toBe(1_500);
    expect(quotes.quotes.find((q) => q.storeId === 'loja-promo-d')?.shippingCents).toBe(0);

    // Teclado Mecânico: frete pesado na Loja B (R$ 42) vs frete grátis na Loja D (R$ 0)
    const kbQuotesRes = await paidRequest(app, 'POST', '/entregas/cotacoes', {
      cep: DEFAULT_DEMO_CEP,
      productId: KEYBOARD_PRODUCT_ID,
      storeIds: ['loja-a', 'loja-b', 'loja-promo-d'],
      mode: 'delivery',
    });
    expect(kbQuotesRes.status).toBe(200);
    const kbQuotes = shippingQuotesResponseSchema.parse(await kbQuotesRes.json());
    expect(kbQuotes.quotes.find((q) => q.storeId === 'loja-b')?.shippingCents).toBe(4_200);
    expect(kbQuotes.quotes.find((q) => q.storeId === 'loja-promo-d')?.shippingCents).toBe(0);

    // Mouse Gamer: cupom promocional MOUSEPROMO65 na Loja C leva R$ 265 -> R$ 200
    const mouseCouponRes = await paidRequest(app, 'POST', '/loja/cupons/aplicaveis', {
      storeId: 'loja-promo-c',
      productId: MOUSE_PRODUCT_ID,
      basePriceCents: 26_500,
    });
    expect(mouseCouponRes.status).toBe(200);
    const mouseCoupon = applicableCouponsResponseSchema.parse(await mouseCouponRes.json());
    expect(mouseCoupon.appliedCouponCode).toBe('MOUSEPROMO65');
    expect(mouseCoupon.subtotalCents).toBe(20_000);
  });

  it('rejects POST /catalogo/lojas with 401 when tokenVerifier is not configured', async () => {
    const app = createSellerApp({
      payTo: TEST_PAY_TO,
      facilitatorClient: makeMockFacilitator(),
    });

    const res = await app.request('/catalogo/lojas', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer any' },
      body: JSON.stringify({ enabledStoreIds: ['loja-promo-c'] }),
    });
    expect(res.status).toBe(401);
  });

  it('persists enabledStoreIds in DynamoCatalogStore using dedicated TasksTable key', async () => {
    let savedItem: Record<string, unknown> | undefined;

    const sendMock = vi.fn((cmd: unknown) => {
      if (cmd instanceof GetCommand) {
        expect(cmd.input.Key).toEqual({ taskId: CATALOG_PROMO_STORES_ITEM_KEY });
        return Promise.resolve({ Item: savedItem });
      }
      if (cmd instanceof PutCommand) {
        savedItem = cmd.input.Item;
        return Promise.resolve({});
      }
      return Promise.reject(new Error('Unexpected DynamoDB command'));
    });

    const store = new DynamoCatalogStore({
      docClient: { send: sendMock as DynamoDBDocumentClient['send'] },
      tableName: 'TasksTable',
    });

    // Item inexistente -> padrão vazio
    expect((await store.getState()).enabledStoreIds).toEqual([]);

    // Salva e recarrega
    const written = await store.setEnabledStoreIds(['loja-promo-d', 'loja-promo-d'], TEST_NOW);
    expect(written).toEqual({ enabledStoreIds: ['loja-promo-d'], updatedAt: TEST_NOW });

    const reloaded = await store.getState();
    expect(reloaded).toEqual({ enabledStoreIds: ['loja-promo-d'], updatedAt: TEST_NOW });

    // Helpers de auth
    expect(extractBearerToken(undefined)).toBeNull();
    expect(extractBearerToken('Bearer tok123')).toBe('tok123');
    const verifier = createSellerAccessTokenVerifier({
      userPoolId: 'us-east-1_TestPool',
      clientId: 'client-123',
    });
    await expect(verifier.verify('malformed')).rejects.toThrow();
  });
});
