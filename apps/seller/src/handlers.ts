import {
  APPLICABLE_COUPONS_FIXTURE,
  CATALOG_OFFERS_FIXTURE,
  FIXTURE_UPDATED_AT,
  PRODUCT_SHIPPING_QUOTES_DELIVERY,
  PROMOTIONAL_APPLICABLE_COUPONS,
  PROMOTIONAL_FREE_LISTINGS,
  PROMOTIONAL_PRODUCT_SHIPPING_QUOTES_DELIVERY,
  PROMOTIONAL_PUBLIC_COUPONS,
  PROMOTIONAL_SHIPPING_QUOTES_DELIVERY,
  PROMOTIONAL_SHIPPING_QUOTES_PICKUP,
  PROMOTIONAL_STORE_CATALOG,
  PUBLIC_COUPONS_FIXTURE,
  SHIPPING_QUOTES_DELIVERY_FIXTURE,
  SHIPPING_QUOTES_PICKUP_FIXTURE,
  aggregatorCouponsQuerySchema,
  aggregatorCouponsResponseSchema,
  applicableCouponsRequestSchema,
  applicableCouponsResponseSchema,
  catalogStoresResponseSchema,
  offersResponseSchema,
  shippingQuotesRequestSchema,
  shippingQuotesResponseSchema,
  updateCatalogStoresRequestSchema,
  type AggregatorCouponsResponse,
  type ApplicableCouponsResponse,
  type CatalogStoresResponse,
  type OffersResponse,
  type PromotionalStoreId,
  type ShippingQuotesResponse,
} from '@agentic-shop/shared';
import { deduplicateStoreIds } from './catalog-store.js';

export type HandlerResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly error: string; readonly details: readonly string[] };

function formatZodIssues(issues: readonly { readonly message: string }[]): string[] {
  return issues.map((issue) => issue.message);
}

/** GET /catalogo/lojas (público): lista lojas promocionais extras e quais estão ativas. */
export function handleGetCatalogStores(
  enabledStoreIds: readonly PromotionalStoreId[],
  updatedAt: string = FIXTURE_UPDATED_AT,
): CatalogStoresResponse {
  const activeSet = new Set(enabledStoreIds);
  const normalized = deduplicateStoreIds(enabledStoreIds);
  return catalogStoresResponseSchema.parse({
    enabledStoreIds: normalized,
    stores: PROMOTIONAL_STORE_CATALOG.map((meta) => ({
      storeId: meta.storeId,
      storeName: meta.storeName,
      badge: meta.badge,
      advantage: meta.advantage,
      enabled: activeSet.has(meta.storeId),
    })),
    updatedAt,
  });
}

/** Valida body de `POST /catalogo/lojas` com schema `.strict()`. */
export function parseUpdateCatalogStoresBody(
  rawBody: unknown,
): HandlerResult<PromotionalStoreId[]> {
  const parsed = updateCatalogStoresRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return {
      ok: false,
      error: 'INVALID_BODY',
      details: formatZodIssues(parsed.error.issues),
    };
  }
  return { ok: true, data: deduplicateStoreIds(parsed.data.enabledStoreIds) };
}

/** GET /ofertas (gratuito): retorna catálogo base + lojas promocionais habilitadas. */
export function handleGetOffers(
  enabledStoreIds: readonly PromotionalStoreId[] = [],
): OffersResponse {
  if (enabledStoreIds.length === 0) {
    return offersResponseSchema.parse(CATALOG_OFFERS_FIXTURE);
  }
  const activeSet = new Set<string>(enabledStoreIds);
  const extraListings = PROMOTIONAL_FREE_LISTINGS.filter((item) => activeSet.has(item.storeId));
  return offersResponseSchema.parse({
    ...CATALOG_OFFERS_FIXTURE,
    freeListings: [...CATALOG_OFFERS_FIXTURE.freeListings, ...extraListings],
  });
}

/** GET /agregador/cupons (0,01 USDC): lista cupons públicos (base + lojas promocionais ativas). */
export function handleGetAggregatorCoupons(
  rawQuery: unknown,
  enabledStoreIds: readonly PromotionalStoreId[] = [],
): HandlerResult<AggregatorCouponsResponse> {
  const parsed = aggregatorCouponsQuerySchema.safeParse(rawQuery);
  if (!parsed.success) {
    return {
      ok: false,
      error: 'INVALID_QUERY',
      details: formatZodIssues(parsed.error.issues),
    };
  }

  const activeSet = new Set<string>(enabledStoreIds);
  const allCoupons = [
    ...PUBLIC_COUPONS_FIXTURE,
    ...PROMOTIONAL_PUBLIC_COUPONS.filter((coupon) => activeSet.has(coupon.storeId)),
  ];

  const { productId, storeId } = parsed.data;
  const coupons = allCoupons.filter(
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
  enabledStoreIds: readonly PromotionalStoreId[] = [],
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
  const key = `${storeId}:${productId}`;
  const activeSet = new Set<string>(enabledStoreIds);
  const fixture =
    APPLICABLE_COUPONS_FIXTURE[key] ??
    (activeSet.has(storeId) ? PROMOTIONAL_APPLICABLE_COUPONS[key] : undefined);

  if (!fixture) {
    const officialListing =
      CATALOG_OFFERS_FIXTURE.freeListings.find(
        (item) => item.storeId === storeId && item.productId === productId,
      ) ??
      (activeSet.has(storeId)
        ? PROMOTIONAL_FREE_LISTINGS.find(
            (item) => item.storeId === storeId && item.productId === productId,
          )
        : undefined);
    const effectiveBasePriceCents = officialListing?.basePriceCents ?? basePriceCents;
    return {
      ok: true,
      data: applicableCouponsResponseSchema.parse({
        storeId,
        productId,
        basePriceCents: effectiveBasePriceCents,
        appliedCouponCode: null,
        discountCents: 0,
        subtotalCents: effectiveBasePriceCents,
        updatedAt: FIXTURE_UPDATED_AT,
      }),
    };
  }

  // Usa sempre o preço base oficial da fixture para impedir adulteração pelo cliente/LLM
  const officialBasePriceCents = fixture.basePriceCents;
  const discountCents = Math.min(fixture.discountCents, officialBasePriceCents);
  const subtotalCents = officialBasePriceCents - discountCents;

  return {
    ok: true,
    data: applicableCouponsResponseSchema.parse({
      storeId,
      productId,
      basePriceCents: officialBasePriceCents,
      appliedCouponCode: discountCents > 0 ? fixture.appliedCouponCode : null,
      discountCents,
      subtotalCents,
      updatedAt: fixture.updatedAt,
    }),
  };
}

/** POST /entregas/cotacoes (0,02 USDC): frete e prazo das ofertas finalistas por CEP e modo. */
export function handlePostShippingQuotes(
  rawBody: unknown,
  enabledStoreIds: readonly PromotionalStoreId[] = [],
): HandlerResult<ShippingQuotesResponse> {
  const parsed = shippingQuotesRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return {
      ok: false,
      error: 'INVALID_BODY',
      details: formatZodIssues(parsed.error.issues),
    };
  }

  const { cep, productId, storeIds, mode } = parsed.data;
  const activeSet = new Set<string>(enabledStoreIds);
  const baseSource =
    mode === 'pickup'
      ? SHIPPING_QUOTES_PICKUP_FIXTURE
      : (PRODUCT_SHIPPING_QUOTES_DELIVERY[productId] ?? SHIPPING_QUOTES_DELIVERY_FIXTURE);
  const promoSource =
    mode === 'pickup'
      ? PROMOTIONAL_SHIPPING_QUOTES_PICKUP
      : (PROMOTIONAL_PRODUCT_SHIPPING_QUOTES_DELIVERY[productId] ??
        PROMOTIONAL_SHIPPING_QUOTES_DELIVERY);
  const combinedSource = [
    ...baseSource,
    ...promoSource.filter((quote) => activeSet.has(quote.storeId)),
  ];

  const requestedStores = new Set(storeIds);
  const quotes = combinedSource.filter((quote) => requestedStores.has(quote.storeId));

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
