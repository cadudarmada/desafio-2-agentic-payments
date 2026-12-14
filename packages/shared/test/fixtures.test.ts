import { describe, expect, it } from 'vitest';
import {
  APPLICABLE_COUPONS_FIXTURE,
  CATALOG_OFFERS_FIXTURE,
  FREE_DATA_ONLY_SCENARIO_FIXTURE,
  HEADPHONE_PRODUCT_ID,
  HEADPHONE_SCENARIO_FIXTURE,
  KEYBOARD_PRODUCT_ID,
  MOUSE_PRODUCT_ID,
  PRODUCT_SHIPPING_QUOTES_DELIVERY,
  PROMOTIONAL_APPLICABLE_COUPONS,
  PROMOTIONAL_PRODUCT_SHIPPING_QUOTES_DELIVERY,
  PROMOTIONAL_PUBLIC_COUPONS,
  PUBLIC_COUPONS_FIXTURE,
  SHIPPING_QUOTES_DELIVERY_FIXTURE,
  SHIPPING_QUOTES_PICKUP_FIXTURE,
} from '../src/fixtures.js';
import {
  BASE_SEPOLIA_NETWORK,
  aggregatorCouponsResponseSchema,
  applicableCouponsResponseSchema,
  offersResponseSchema,
  shippingQuotesResponseSchema,
} from '../src/schemas.js';

describe('deterministic fixtures schema compliance', () => {
  it('validates catalog offers with the 3 paid routes and exact prices', () => {
    const parsed = offersResponseSchema.parse(CATALOG_OFFERS_FIXTURE);
    expect(parsed.network).toBe(BASE_SEPOLIA_NETWORK);

    const pricesByRoute = Object.fromEntries(
      parsed.paidEndpoints.map((endpoint) => [endpoint.route, endpoint.priceUsdc]),
    );
    expect(pricesByRoute).toEqual({
      '/agregador/cupons': '0.01',
      '/loja/cupons/aplicaveis': '0.03',
      '/entregas/cotacoes': '0.02',
    });
  });

  it('validates public coupons, applicable coupons and shipping quotes against zod schemas', () => {
    const coupons = aggregatorCouponsResponseSchema.parse({
      updatedAt: CATALOG_OFFERS_FIXTURE.updatedAt,
      coupons: [...PUBLIC_COUPONS_FIXTURE],
    });
    expect(coupons.coupons.length).toBeGreaterThan(0);

    for (const entry of Object.values(APPLICABLE_COUPONS_FIXTURE)) {
      expect(() => applicableCouponsResponseSchema.parse(entry)).not.toThrow();
    }

    for (const quotes of [SHIPPING_QUOTES_DELIVERY_FIXTURE, SHIPPING_QUOTES_PICKUP_FIXTURE]) {
      const parsed = shippingQuotesResponseSchema.parse({
        cep: HEADPHONE_SCENARIO_FIXTURE.cep,
        productId: HEADPHONE_PRODUCT_ID,
        updatedAt: CATALOG_OFFERS_FIXTURE.updatedAt,
        quotes: [...quotes],
      });
      expect(parsed.quotes).toHaveLength(2);
    }
  });
});

describe('cenário do fone: entrega vs. retirada', () => {
  it('com entrega, Loja A (R$ 200,00) vence Loja B (R$ 180,00 + R$ 28,00 = R$ 208,00)', () => {
    const couponA = APPLICABLE_COUPONS_FIXTURE[`loja-a:${HEADPHONE_PRODUCT_ID}`];
    const couponB = APPLICABLE_COUPONS_FIXTURE[`loja-b:${HEADPHONE_PRODUCT_ID}`];
    const shipA = SHIPPING_QUOTES_DELIVERY_FIXTURE.find((q) => q.storeId === 'loja-a');
    const shipB = SHIPPING_QUOTES_DELIVERY_FIXTURE.find((q) => q.storeId === 'loja-b');

    expect(couponA).toBeDefined();
    expect(couponB).toBeDefined();
    expect(shipA).toBeDefined();
    expect(shipB).toBeDefined();

    const totalA = (couponA?.subtotalCents ?? 0) + (shipA?.shippingCents ?? 0);
    const totalB = (couponB?.subtotalCents ?? 0) + (shipB?.shippingCents ?? 0);

    expect(totalA).toBe(HEADPHONE_SCENARIO_FIXTURE.expectedDeliveryWinner.totalCents);
    expect(totalB).toBe(HEADPHONE_SCENARIO_FIXTURE.expectedDeliveryRunnerUp.totalCents);
    expect(totalA).toBeLessThan(totalB);
  });

  it('com retirada, Loja B (R$ 180,00) vence Loja A (R$ 200,00)', () => {
    const couponA = APPLICABLE_COUPONS_FIXTURE[`loja-a:${HEADPHONE_PRODUCT_ID}`];
    const couponB = APPLICABLE_COUPONS_FIXTURE[`loja-b:${HEADPHONE_PRODUCT_ID}`];
    const pickupA = SHIPPING_QUOTES_PICKUP_FIXTURE.find((q) => q.storeId === 'loja-a');
    const pickupB = SHIPPING_QUOTES_PICKUP_FIXTURE.find((q) => q.storeId === 'loja-b');

    const totalA = (couponA?.subtotalCents ?? 0) + (pickupA?.pickupCents ?? 0);
    const totalB = (couponB?.subtotalCents ?? 0) + (pickupB?.pickupCents ?? 0);

    expect(totalB).toBe(HEADPHONE_SCENARIO_FIXTURE.expectedPickupWinner.totalCents);
    expect(totalA).toBe(HEADPHONE_SCENARIO_FIXTURE.expectedPickupRunnerUp.totalCents);
    expect(totalB).toBeLessThan(totalA);
  });
});

describe('cenário de dados gratuitos suficientes (gasto zero)', () => {
  it('responde exclusivamente com dados gratuitos de GET /ofertas e gasto zero', () => {
    const { listings, expectedWinner, expectedSpentUsdc } = FREE_DATA_ONLY_SCENARIO_FIXTURE;
    expect(listings.length).toBeGreaterThanOrEqual(2);
    expect(listings.every((item) => item.freeShipping && !item.couponMayApply)).toBe(true);

    const cheapest = [...listings].sort((a, b) => a.basePriceCents - b.basePriceCents)[0];
    expect(cheapest?.storeId).toBe(expectedWinner.storeId);
    expect(cheapest?.basePriceCents).toBe(expectedWinner.totalCents);
    expect(expectedSpentUsdc).toBe('0');
  });
});

describe('novos produtos do catálogo: Teclado Mecânico e Mouse Gamer', () => {
  it('Teclado Mecânico: custo de entrega define a loja vencedora (base e promocional)', () => {
    const couponA = APPLICABLE_COUPONS_FIXTURE[`loja-a:${KEYBOARD_PRODUCT_ID}`];
    const couponB = APPLICABLE_COUPONS_FIXTURE[`loja-b:${KEYBOARD_PRODUCT_ID}`];
    const quotesBase = PRODUCT_SHIPPING_QUOTES_DELIVERY[KEYBOARD_PRODUCT_ID] ?? [];
    const shipA = quotesBase.find((q) => q.storeId === 'loja-a');
    const shipB = quotesBase.find((q) => q.storeId === 'loja-b');

    const totalA = (couponA?.subtotalCents ?? 0) + (shipA?.shippingCents ?? 0);
    const totalB = (couponB?.subtotalCents ?? 0) + (shipB?.shippingCents ?? 0);
    expect(totalA).toBe(32_000);
    expect(totalB).toBe(33_700);
    expect(totalA).toBeLessThan(totalB);

    const promoD = PROMOTIONAL_APPLICABLE_COUPONS[`loja-promo-d:${KEYBOARD_PRODUCT_ID}`];
    const promoQuotes = PROMOTIONAL_PRODUCT_SHIPPING_QUOTES_DELIVERY[KEYBOARD_PRODUCT_ID] ?? [];
    const shipD = promoQuotes.find((q) => q.storeId === 'loja-promo-d');
    expect((promoD?.subtotalCents ?? 0) + (shipD?.shippingCents ?? 0)).toBe(30_500);
  });

  it('Mouse Gamer: cupom promocional MOUSEPROMO65 na Loja C altera o vencedor', () => {
    expect(PROMOTIONAL_PUBLIC_COUPONS.some((c) => c.code === 'MOUSEPROMO65')).toBe(true);

    const couponA = APPLICABLE_COUPONS_FIXTURE[`loja-a:${MOUSE_PRODUCT_ID}`];
    const promoC = PROMOTIONAL_APPLICABLE_COUPONS[`loja-promo-c:${MOUSE_PRODUCT_ID}`];
    const promoQuotes = PROMOTIONAL_PRODUCT_SHIPPING_QUOTES_DELIVERY[MOUSE_PRODUCT_ID] ?? [];
    const shipC = promoQuotes.find((q) => q.storeId === 'loja-promo-c');

    const totalA = couponA?.subtotalCents ?? 0;
    const totalC = (promoC?.subtotalCents ?? 0) + (shipC?.shippingCents ?? 0);
    expect(totalA).toBe(25_000);
    expect(totalC).toBe(21_500);
    expect(totalC).toBeLessThan(totalA);
  });
});
