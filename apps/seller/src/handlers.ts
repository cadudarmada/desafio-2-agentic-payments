import {
  APPLICABLE_COUPONS_FIXTURE,
  CATALOG_OFFERS_FIXTURE,
  FIXTURE_UPDATED_AT,
  PUBLIC_COUPONS_FIXTURE,
  SHIPPING_QUOTES_DELIVERY_FIXTURE,
  SHIPPING_QUOTES_PICKUP_FIXTURE,
  aggregatorCouponsQuerySchema,
  aggregatorCouponsResponseSchema,
  applicableCouponsRequestSchema,
  applicableCouponsResponseSchema,
  offersResponseSchema,
  shippingQuotesRequestSchema,
  shippingQuotesResponseSchema,
  type AggregatorCouponsResponse,
  type ApplicableCouponsResponse,
  type OffersResponse,
  type ShippingQuotesResponse,
} from '@agentic-shop/shared';

export type HandlerResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly error: string; readonly details: readonly string[] };

function formatZodIssues(issues: readonly { readonly message: string }[]): string[] {
  return issues.map((issue) => issue.message);
}

/** GET /ofertas (gratuito): retorna catálogo público e metadados das 3 rotas pagas. */
export function handleGetOffers(): OffersResponse {
  return offersResponseSchema.parse(CATALOG_OFFERS_FIXTURE);
}

/** GET /agregador/cupons (0,01 USDC): lista cupons públicos filtráveis por produto/loja. */
export function handleGetAggregatorCoupons(
  rawQuery: unknown,
): HandlerResult<AggregatorCouponsResponse> {
  const parsed = aggregatorCouponsQuerySchema.safeParse(rawQuery);
  if (!parsed.success) {
    return {
      ok: false,
      error: 'INVALID_QUERY',
      details: formatZodIssues(parsed.error.issues),
    };
  }

  const { productId, storeId } = parsed.data;
  const coupons = PUBLIC_COUPONS_FIXTURE.filter(
    (coupon) =>
      (productId === undefined || coupon.productId === productId) &&
      (storeId === undefined || coupon.storeId === storeId),
  );

  return {
    ok: true,
    data: aggregatorCouponsResponseSchema.parse({
      updatedAt: FIXTURE_UPDATED_AT,
      coupons,
    }),
  };
}

/** POST /loja/cupons/aplicaveis (0,03 USDC): melhor cupom aplicável e subtotal em centavos. */
export function handlePostApplicableCoupons(
  rawBody: unknown,
): HandlerResult<ApplicableCouponsResponse> {
  const parsed = applicableCouponsRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return {
      ok: false,
      error: 'INVALID_BODY',
      details: formatZodIssues(parsed.error.issues),
    };
  }

  const { storeId, productId, basePriceCents } = parsed.data;
  const fixture = APPLICABLE_COUPONS_FIXTURE[`${storeId}:${productId}`];

  if (!fixture) {
    return {
      ok: true,
      data: applicableCouponsResponseSchema.parse({
        storeId,
        productId,
        basePriceCents,
        appliedCouponCode: null,
        discountCents: 0,
        subtotalCents: basePriceCents,
        updatedAt: FIXTURE_UPDATED_AT,
      }),
    };
  }

  const discountCents = Math.min(fixture.discountCents, basePriceCents);
  const subtotalCents = basePriceCents - discountCents;

  return {
    ok: true,
    data: applicableCouponsResponseSchema.parse({
      storeId,
      productId,
      basePriceCents,
      appliedCouponCode: discountCents > 0 ? fixture.appliedCouponCode : null,
      discountCents,
      subtotalCents,
      updatedAt: fixture.updatedAt,
    }),
  };
}

/** POST /entregas/cotacoes (0,02 USDC): frete e prazo das ofertas finalistas por CEP e modo. */
export function handlePostShippingQuotes(rawBody: unknown): HandlerResult<ShippingQuotesResponse> {
  const parsed = shippingQuotesRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return {
      ok: false,
      error: 'INVALID_BODY',
      details: formatZodIssues(parsed.error.issues),
    };
  }

  const { cep, productId, storeIds, mode } = parsed.data;
  const source =
    mode === 'pickup' ? SHIPPING_QUOTES_PICKUP_FIXTURE : SHIPPING_QUOTES_DELIVERY_FIXTURE;
  const requestedStores = new Set(storeIds);
  const quotes = source.filter((quote) => requestedStores.has(quote.storeId));

  return {
    ok: true,
    data: shippingQuotesResponseSchema.parse({
      cep,
      productId,
      updatedAt: FIXTURE_UPDATED_AT,
      quotes,
    }),
  };
}
