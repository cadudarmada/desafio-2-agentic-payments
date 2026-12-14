import {
  BASE_SEPOLIA_NETWORK,
  BASE_SEPOLIA_USDC_ASSET,
  type ApplicableCouponsResponse,
  type FreeProductListing,
  type OffersResponse,
  type PaidEndpointOffer,
  type PromotionalStoreId,
  type PublicCoupon,
  type ShippingQuote,
} from './schemas.js';

/** Data fixa para garantir determinismo total das fixtures em testes e cenários. */
export const FIXTURE_UPDATED_AT = '2026-04-01T12:00:00Z' as const;

export const HEADPHONE_PRODUCT_ID = 'fone-bt-anc-01' as const;
export const KEYBOARD_PRODUCT_ID = 'teclado-mecanico-65-01' as const;
export const MOUSE_PRODUCT_ID = 'mouse-gamer-wireless-01' as const;
export const FREE_ONLY_PRODUCT_ID = 'cabo-usbc-2m-01' as const;
export const DEFAULT_DEMO_CEP = '01310100' as const;

export const PAID_ENDPOINT_OFFERS: readonly PaidEndpointOffer[] = [
  {
    route: '/agregador/cupons',
    method: 'GET',
    priceUsdc: '0.01',
    coverage: 'Cupons públicos indexados das principais lojas (Loja A, Loja B, Loja C)',
    description: 'Lista cupons públicos disponíveis para produtos e lojas',
    updatedAt: FIXTURE_UPDATED_AT,
  },
  {
    route: '/loja/cupons/aplicaveis',
    method: 'POST',
    priceUsdc: '0.03',
    coverage: 'Validação de melhor cupom elegível por carrinho e perfil na loja',
    description: 'Retorna o melhor cupom aplicável e o subtotal final em centavos após desconto',
    updatedAt: FIXTURE_UPDATED_AT,
  },
  {
    route: '/entregas/cotacoes',
    method: 'POST',
    priceUsdc: '0.02',
    coverage: 'Frete, prazo e disponibilidade de retirada por CEP para lojas finalistas',
    description: 'Calcula frete e prazo de entrega ou retirada para as ofertas finalistas',
    updatedAt: FIXTURE_UPDATED_AT,
  },
];

/**
 * Listagens gratuitas publicadas em `GET /ofertas`.
 * - Fone: Loja A a R$ 200,00 com frete grátis; Loja B a R$ 210,00 com possível cupom e frete a cotar.
 * - Cabo USB-C: preços finais e frete grátis já confirmados (cenário de gasto zero).
 */
export const FREE_PRODUCT_LISTINGS: readonly FreeProductListing[] = [
  {
    productId: HEADPHONE_PRODUCT_ID,
    productName: 'Fone Bluetooth ANC Studio',
    storeId: 'loja-a',
    storeName: 'Loja A',
    basePriceCents: 20_000,
    freeShipping: true,
    pickupAvailable: true,
    pickupPriceCents: 0,
    shippingNote: 'Frete grátis confirmado e retirada gratuita em loja.',
    couponMayApply: false,
    updatedAt: FIXTURE_UPDATED_AT,
  },
  {
    productId: HEADPHONE_PRODUCT_ID,
    productName: 'Fone Bluetooth ANC Studio',
    storeId: 'loja-b',
    storeName: 'Loja B',
    basePriceCents: 21_000,
    freeShipping: false,
    pickupAvailable: true,
    pickupPriceCents: 0,
    shippingNote: 'Frete calculado na cotação de entrega; retirada em loja gratuita.',
    couponMayApply: true,
    updatedAt: FIXTURE_UPDATED_AT,
  },
  {
    productId: KEYBOARD_PRODUCT_ID,
    productName: 'Teclado Mecânico Compacto',
    storeId: 'loja-a',
    storeName: 'Loja A',
    basePriceCents: 32_000,
    freeShipping: true,
    pickupAvailable: true,
    pickupPriceCents: 0,
    shippingNote: 'Frete grátis confirmado e retirada gratuita em loja.',
    couponMayApply: false,
    updatedAt: FIXTURE_UPDATED_AT,
  },
  {
    productId: KEYBOARD_PRODUCT_ID,
    productName: 'Teclado Mecânico Compacto',
    storeId: 'loja-b',
    storeName: 'Loja B',
    basePriceCents: 31_000,
    freeShipping: false,
    pickupAvailable: true,
    pickupPriceCents: 0,
    shippingNote: 'Frete calculado na cotação de entrega; retirada em loja gratuita.',
    couponMayApply: true,
    updatedAt: FIXTURE_UPDATED_AT,
  },
  {
    productId: MOUSE_PRODUCT_ID,
    productName: 'Mouse Gamer Sem Fio',
    storeId: 'loja-a',
    storeName: 'Loja A',
    basePriceCents: 25_000,
    freeShipping: true,
    pickupAvailable: true,
    pickupPriceCents: 0,
    shippingNote: 'Frete grátis confirmado e retirada gratuita em loja.',
    couponMayApply: false,
    updatedAt: FIXTURE_UPDATED_AT,
  },
  {
    productId: MOUSE_PRODUCT_ID,
    productName: 'Mouse Gamer Sem Fio',
    storeId: 'loja-b',
    storeName: 'Loja B',
    basePriceCents: 26_000,
    freeShipping: false,
    pickupAvailable: true,
    pickupPriceCents: 0,
    shippingNote: 'Frete calculado na cotação de entrega; retirada em loja gratuita.',
    couponMayApply: true,
    updatedAt: FIXTURE_UPDATED_AT,
  },
  {
    productId: FREE_ONLY_PRODUCT_ID,
    productName: 'Cabo USB-C Trançado 2m',
    storeId: 'loja-a',
    storeName: 'Loja A',
    basePriceCents: 3_500,
    freeShipping: true,
    pickupAvailable: true,
    pickupPriceCents: 0,
    shippingNote: 'Preço fechado com frete grátis e retirada grátis; sem cupons adicionais.',
    couponMayApply: false,
    updatedAt: FIXTURE_UPDATED_AT,
  },
  {
    productId: FREE_ONLY_PRODUCT_ID,
    productName: 'Cabo USB-C Trançado 2m',
    storeId: 'loja-c',
    storeName: 'Loja C',
    basePriceCents: 4_500,
    freeShipping: true,
    pickupAvailable: false,
    pickupPriceCents: 0,
    shippingNote: 'Preço fechado com frete grátis; sem cupons disponíveis.',
    couponMayApply: false,
    updatedAt: FIXTURE_UPDATED_AT,
  },
];

export const CATALOG_OFFERS_FIXTURE: OffersResponse = {
  updatedAt: FIXTURE_UPDATED_AT,
  network: BASE_SEPOLIA_NETWORK,
  asset: BASE_SEPOLIA_USDC_ASSET,
  paidEndpoints: [...PAID_ENDPOINT_OFFERS],
  freeListings: [...FREE_PRODUCT_LISTINGS],
};

export const PUBLIC_COUPONS_FIXTURE: readonly PublicCoupon[] = [
  {
    code: 'FONE30',
    storeId: 'loja-b',
    storeName: 'Loja B',
    productId: HEADPHONE_PRODUCT_ID,
    description: 'R$ 30,00 de desconto no Fone Bluetooth ANC Studio (sujeito a elegibilidade)',
    discountType: 'fixed_cents',
    discountValue: 3_000,
    requiresProfileValidation: true,
    updatedAt: FIXTURE_UPDATED_AT,
  },
  {
    code: 'TECLADO15',
    storeId: 'loja-b',
    storeName: 'Loja B',
    productId: KEYBOARD_PRODUCT_ID,
    description: 'R$ 15,00 de desconto no Teclado Mecânico Compacto (sujeito a elegibilidade)',
    discountType: 'fixed_cents',
    discountValue: 1_500,
    requiresProfileValidation: true,
    updatedAt: FIXTURE_UPDATED_AT,
  },
  {
    code: 'MOUSE20',
    storeId: 'loja-b',
    storeName: 'Loja B',
    productId: MOUSE_PRODUCT_ID,
    description: 'R$ 20,00 de desconto no Mouse Gamer Sem Fio (sujeito a elegibilidade)',
    discountType: 'fixed_cents',
    discountValue: 2_000,
    requiresProfileValidation: true,
    updatedAt: FIXTURE_UPDATED_AT,
  },
];

export const APPLICABLE_COUPONS_FIXTURE: Readonly<Record<string, ApplicableCouponsResponse>> = {
  [`loja-a:${HEADPHONE_PRODUCT_ID}`]: {
    storeId: 'loja-a',
    productId: HEADPHONE_PRODUCT_ID,
    basePriceCents: 20_000,
    appliedCouponCode: null,
    discountCents: 0,
    subtotalCents: 20_000,
    updatedAt: FIXTURE_UPDATED_AT,
  },
  [`loja-b:${HEADPHONE_PRODUCT_ID}`]: {
    storeId: 'loja-b',
    productId: HEADPHONE_PRODUCT_ID,
    basePriceCents: 21_000,
    appliedCouponCode: 'FONE30',
    discountCents: 3_000,
    subtotalCents: 18_000,
    updatedAt: FIXTURE_UPDATED_AT,
  },
  [`loja-a:${KEYBOARD_PRODUCT_ID}`]: {
    storeId: 'loja-a',
    productId: KEYBOARD_PRODUCT_ID,
    basePriceCents: 32_000,
    appliedCouponCode: null,
    discountCents: 0,
    subtotalCents: 32_000,
    updatedAt: FIXTURE_UPDATED_AT,
  },
  [`loja-b:${KEYBOARD_PRODUCT_ID}`]: {
    storeId: 'loja-b',
    productId: KEYBOARD_PRODUCT_ID,
    basePriceCents: 31_000,
    appliedCouponCode: 'TECLADO15',
    discountCents: 1_500,
    subtotalCents: 29_500,
    updatedAt: FIXTURE_UPDATED_AT,
  },
  [`loja-a:${MOUSE_PRODUCT_ID}`]: {
    storeId: 'loja-a',
    productId: MOUSE_PRODUCT_ID,
    basePriceCents: 25_000,
    appliedCouponCode: null,
    discountCents: 0,
    subtotalCents: 25_000,
    updatedAt: FIXTURE_UPDATED_AT,
  },
  [`loja-b:${MOUSE_PRODUCT_ID}`]: {
    storeId: 'loja-b',
    productId: MOUSE_PRODUCT_ID,
    basePriceCents: 26_000,
    appliedCouponCode: 'MOUSE20',
    discountCents: 2_000,
    subtotalCents: 24_000,
    updatedAt: FIXTURE_UPDATED_AT,
  },
};

export const SHIPPING_QUOTES_DELIVERY_FIXTURE: readonly ShippingQuote[] = [
  {
    storeId: 'loja-a',
    storeName: 'Loja A',
    mode: 'delivery',
    shippingCents: 0,
    estimatedDays: 3,
    pickupAvailable: true,
    pickupCents: 0,
  },
  {
    storeId: 'loja-b',
    storeName: 'Loja B',
    mode: 'delivery',
    shippingCents: 2_800,
    estimatedDays: 4,
    pickupAvailable: true,
    pickupCents: 0,
  },
];

export const SHIPPING_QUOTES_PICKUP_FIXTURE: readonly ShippingQuote[] = [
  {
    storeId: 'loja-a',
    storeName: 'Loja A',
    mode: 'pickup',
    shippingCents: 0,
    estimatedDays: 0,
    pickupAvailable: true,
    pickupCents: 0,
  },
  {
    storeId: 'loja-b',
    storeName: 'Loja B',
    mode: 'pickup',
    shippingCents: 0,
    estimatedDays: 0,
    pickupAvailable: true,
    pickupCents: 0,
  },
];

/**
 * Cenário A (compra útil + inversão de vencedor):
 * - Com entrega: Loja A (R$ 200,00 + R$ 0,00 = R$ 200,00) vence Loja B (R$ 180,00 + R$ 28,00 = R$ 208,00).
 * - Com retirada: Loja B (R$ 180,00 + R$ 0,00 = R$ 180,00) vence Loja A (R$ 200,00 + R$ 0,00 = R$ 200,00).
 */
export const HEADPHONE_SCENARIO_FIXTURE = {
  productId: HEADPHONE_PRODUCT_ID,
  cep: DEFAULT_DEMO_CEP,
  expectedDeliveryWinner: {
    storeId: 'loja-a',
    subtotalCents: 20_000,
    shippingCents: 0,
    totalCents: 20_000,
  },
  expectedDeliveryRunnerUp: {
    storeId: 'loja-b',
    subtotalCents: 18_000,
    shippingCents: 2_800,
    totalCents: 20_800,
  },
  expectedPickupWinner: {
    storeId: 'loja-b',
    subtotalCents: 18_000,
    shippingCents: 0,
    totalCents: 18_000,
  },
  expectedPickupRunnerUp: {
    storeId: 'loja-a',
    subtotalCents: 20_000,
    shippingCents: 0,
    totalCents: 20_000,
  },
} as const;

/**
 * Cenário C (dados gratuitos suficientes -> gasto zero):
 * Todos os preços, fretes e ausência de cupons já constam em `GET /ofertas`.
 */
export const FREE_DATA_ONLY_SCENARIO_FIXTURE = {
  productId: FREE_ONLY_PRODUCT_ID,
  listings: FREE_PRODUCT_LISTINGS.filter((item) => item.productId === FREE_ONLY_PRODUCT_ID),
  expectedWinner: {
    storeId: 'loja-a',
    totalCents: 3_500,
  },
  expectedSpentUsdc: '0',
} as const;

/**
 * Lojas promocionais extras (desabilitadas por padrão para preservar 100% o comportamento base).
 * Quando habilitadas via `POST /catalogo/lojas`, passam a compor `GET /ofertas` e os 3 endpoints pagos.
 */
export interface PromotionalStoreMetadata {
  readonly storeId: PromotionalStoreId;
  readonly storeName: string;
  readonly badge: string;
  readonly advantage: string;
}

export const PROMOTIONAL_STORE_CATALOG: readonly PromotionalStoreMetadata[] = [
  {
    storeId: 'loja-promo-c',
    storeName: 'Loja C — Oferta Relâmpago',
    badge: 'Cupons Exclusivos',
    advantage: 'Cupons relâmpago (Fone -R$ 45, Teclado -R$ 25, Mouse -R$ 65) com entrega expressa.',
  },
  {
    storeId: 'loja-promo-d',
    storeName: 'Loja D — Frete Grátis',
    badge: 'Preço Competitivo',
    advantage:
      'Preços diretos com frete grátis em todo o catálogo (Fone R$ 189, Teclado R$ 305, Mouse R$ 239).',
  },
];

export const PROMOTIONAL_FREE_LISTINGS: readonly FreeProductListing[] = [
  {
    productId: HEADPHONE_PRODUCT_ID,
    productName: 'Fone Bluetooth ANC Studio',
    storeId: 'loja-promo-c',
    storeName: 'Loja C — Oferta Relâmpago',
    basePriceCents: 20_500,
    freeShipping: false,
    pickupAvailable: true,
    pickupPriceCents: 0,
    shippingNote: 'Oferta relâmpago com cupom elegível; entrega expressa e retirada grátis.',
    couponMayApply: true,
    updatedAt: FIXTURE_UPDATED_AT,
  },
  {
    productId: HEADPHONE_PRODUCT_ID,
    productName: 'Fone Bluetooth ANC Studio',
    storeId: 'loja-promo-d',
    storeName: 'Loja D — Frete Grátis',
    basePriceCents: 18_900,
    freeShipping: true,
    pickupAvailable: true,
    pickupPriceCents: 0,
    shippingNote: 'Preço promocional fechado com frete grátis e retirada grátis.',
    couponMayApply: false,
    updatedAt: FIXTURE_UPDATED_AT,
  },
  {
    productId: KEYBOARD_PRODUCT_ID,
    productName: 'Teclado Mecânico Compacto',
    storeId: 'loja-promo-c',
    storeName: 'Loja C — Oferta Relâmpago',
    basePriceCents: 31_500,
    freeShipping: false,
    pickupAvailable: true,
    pickupPriceCents: 0,
    shippingNote: 'Cupom relâmpago elegível; entrega sob cotação e retirada grátis.',
    couponMayApply: true,
    updatedAt: FIXTURE_UPDATED_AT,
  },
  {
    productId: KEYBOARD_PRODUCT_ID,
    productName: 'Teclado Mecânico Compacto',
    storeId: 'loja-promo-d',
    storeName: 'Loja D — Frete Grátis',
    basePriceCents: 30_500,
    freeShipping: true,
    pickupAvailable: true,
    pickupPriceCents: 0,
    shippingNote: 'Preço promocional fechado com frete grátis e retirada grátis.',
    couponMayApply: false,
    updatedAt: FIXTURE_UPDATED_AT,
  },
  {
    productId: MOUSE_PRODUCT_ID,
    productName: 'Mouse Gamer Sem Fio',
    storeId: 'loja-promo-c',
    storeName: 'Loja C — Oferta Relâmpago',
    basePriceCents: 26_500,
    freeShipping: false,
    pickupAvailable: true,
    pickupPriceCents: 0,
    shippingNote: 'Super cupom relâmpago elegível; entrega expressa e retirada grátis.',
    couponMayApply: true,
    updatedAt: FIXTURE_UPDATED_AT,
  },
  {
    productId: MOUSE_PRODUCT_ID,
    productName: 'Mouse Gamer Sem Fio',
    storeId: 'loja-promo-d',
    storeName: 'Loja D — Frete Grátis',
    basePriceCents: 23_900,
    freeShipping: true,
    pickupAvailable: true,
    pickupPriceCents: 0,
    shippingNote: 'Preço promocional fechado com frete grátis e retirada grátis.',
    couponMayApply: false,
    updatedAt: FIXTURE_UPDATED_AT,
  },
];

export const PROMOTIONAL_PUBLIC_COUPONS: readonly PublicCoupon[] = [
  {
    code: 'RELAMPAGO45',
    storeId: 'loja-promo-c',
    storeName: 'Loja C — Oferta Relâmpago',
    productId: HEADPHONE_PRODUCT_ID,
    description: 'R$ 45,00 de desconto relâmpago no Fone Bluetooth ANC Studio',
    discountType: 'fixed_cents',
    discountValue: 4_500,
    requiresProfileValidation: true,
    updatedAt: FIXTURE_UPDATED_AT,
  },
  {
    code: 'RELAMPAGO25',
    storeId: 'loja-promo-c',
    storeName: 'Loja C — Oferta Relâmpago',
    productId: KEYBOARD_PRODUCT_ID,
    description: 'R$ 25,00 de desconto relâmpago no Teclado Mecânico Compacto',
    discountType: 'fixed_cents',
    discountValue: 2_500,
    requiresProfileValidation: true,
    updatedAt: FIXTURE_UPDATED_AT,
  },
  {
    code: 'MOUSEPROMO65',
    storeId: 'loja-promo-c',
    storeName: 'Loja C — Oferta Relâmpago',
    productId: MOUSE_PRODUCT_ID,
    description: 'R$ 65,00 de desconto exclusivo no Mouse Gamer Sem Fio',
    discountType: 'fixed_cents',
    discountValue: 6_500,
    requiresProfileValidation: true,
    updatedAt: FIXTURE_UPDATED_AT,
  },
];

export const PROMOTIONAL_APPLICABLE_COUPONS: Readonly<Record<string, ApplicableCouponsResponse>> = {
  [`loja-promo-c:${HEADPHONE_PRODUCT_ID}`]: {
    storeId: 'loja-promo-c',
    productId: HEADPHONE_PRODUCT_ID,
    basePriceCents: 20_500,
    appliedCouponCode: 'RELAMPAGO45',
    discountCents: 4_500,
    subtotalCents: 16_000,
    updatedAt: FIXTURE_UPDATED_AT,
  },
  [`loja-promo-d:${HEADPHONE_PRODUCT_ID}`]: {
    storeId: 'loja-promo-d',
    productId: HEADPHONE_PRODUCT_ID,
    basePriceCents: 18_900,
    appliedCouponCode: null,
    discountCents: 0,
    subtotalCents: 18_900,
    updatedAt: FIXTURE_UPDATED_AT,
  },
  [`loja-promo-c:${KEYBOARD_PRODUCT_ID}`]: {
    storeId: 'loja-promo-c',
    productId: KEYBOARD_PRODUCT_ID,
    basePriceCents: 31_500,
    appliedCouponCode: 'RELAMPAGO25',
    discountCents: 2_500,
    subtotalCents: 29_000,
    updatedAt: FIXTURE_UPDATED_AT,
  },
  [`loja-promo-d:${KEYBOARD_PRODUCT_ID}`]: {
    storeId: 'loja-promo-d',
    productId: KEYBOARD_PRODUCT_ID,
    basePriceCents: 30_500,
    appliedCouponCode: null,
    discountCents: 0,
    subtotalCents: 30_500,
    updatedAt: FIXTURE_UPDATED_AT,
  },
  [`loja-promo-c:${MOUSE_PRODUCT_ID}`]: {
    storeId: 'loja-promo-c',
    productId: MOUSE_PRODUCT_ID,
    basePriceCents: 26_500,
    appliedCouponCode: 'MOUSEPROMO65',
    discountCents: 6_500,
    subtotalCents: 20_000,
    updatedAt: FIXTURE_UPDATED_AT,
  },
  [`loja-promo-d:${MOUSE_PRODUCT_ID}`]: {
    storeId: 'loja-promo-d',
    productId: MOUSE_PRODUCT_ID,
    basePriceCents: 23_900,
    appliedCouponCode: null,
    discountCents: 0,
    subtotalCents: 23_900,
    updatedAt: FIXTURE_UPDATED_AT,
  },
};

export const PROMOTIONAL_SHIPPING_QUOTES_DELIVERY: readonly ShippingQuote[] = [
  {
    storeId: 'loja-promo-c',
    storeName: 'Loja C — Oferta Relâmpago',
    mode: 'delivery',
    shippingCents: 1_500,
    estimatedDays: 2,
    pickupAvailable: true,
    pickupCents: 0,
  },
  {
    storeId: 'loja-promo-d',
    storeName: 'Loja D — Frete Grátis',
    mode: 'delivery',
    shippingCents: 0,
    estimatedDays: 3,
    pickupAvailable: true,
    pickupCents: 0,
  },
];

export const PROMOTIONAL_SHIPPING_QUOTES_PICKUP: readonly ShippingQuote[] = [
  {
    storeId: 'loja-promo-c',
    storeName: 'Loja C — Oferta Relâmpago',
    mode: 'pickup',
    shippingCents: 0,
    estimatedDays: 0,
    pickupAvailable: true,
    pickupCents: 0,
  },
  {
    storeId: 'loja-promo-d',
    storeName: 'Loja D — Frete Grátis',
    mode: 'pickup',
    shippingCents: 0,
    estimatedDays: 0,
    pickupAvailable: true,
    pickupCents: 0,
  },
];

/** Cotações de entrega específicas por produto (Teclado Mecânico e Mouse Gamer). */
export const PRODUCT_SHIPPING_QUOTES_DELIVERY: Readonly<Record<string, readonly ShippingQuote[]>> =
  {
    [KEYBOARD_PRODUCT_ID]: [
      {
        storeId: 'loja-a',
        storeName: 'Loja A',
        mode: 'delivery',
        shippingCents: 0,
        estimatedDays: 3,
        pickupAvailable: true,
        pickupCents: 0,
      },
      {
        storeId: 'loja-b',
        storeName: 'Loja B',
        mode: 'delivery',
        shippingCents: 4_200,
        estimatedDays: 4,
        pickupAvailable: true,
        pickupCents: 0,
      },
    ],
    [MOUSE_PRODUCT_ID]: [
      {
        storeId: 'loja-a',
        storeName: 'Loja A',
        mode: 'delivery',
        shippingCents: 0,
        estimatedDays: 2,
        pickupAvailable: true,
        pickupCents: 0,
      },
      {
        storeId: 'loja-b',
        storeName: 'Loja B',
        mode: 'delivery',
        shippingCents: 1_800,
        estimatedDays: 3,
        pickupAvailable: true,
        pickupCents: 0,
      },
    ],
  };

export const PROMOTIONAL_PRODUCT_SHIPPING_QUOTES_DELIVERY: Readonly<
  Record<string, readonly ShippingQuote[]>
> = {
  [KEYBOARD_PRODUCT_ID]: [
    {
      storeId: 'loja-promo-c',
      storeName: 'Loja C — Oferta Relâmpago',
      mode: 'delivery',
      shippingCents: 3_500,
      estimatedDays: 3,
      pickupAvailable: true,
      pickupCents: 0,
    },
    {
      storeId: 'loja-promo-d',
      storeName: 'Loja D — Frete Grátis',
      mode: 'delivery',
      shippingCents: 0,
      estimatedDays: 3,
      pickupAvailable: true,
      pickupCents: 0,
    },
  ],
  [MOUSE_PRODUCT_ID]: [
    {
      storeId: 'loja-promo-c',
      storeName: 'Loja C — Oferta Relâmpago',
      mode: 'delivery',
      shippingCents: 1_500,
      estimatedDays: 2,
      pickupAvailable: true,
      pickupCents: 0,
    },
    {
      storeId: 'loja-promo-d',
      storeName: 'Loja D — Frete Grátis',
      mode: 'delivery',
      shippingCents: 0,
      estimatedDays: 2,
      pickupAvailable: true,
      pickupCents: 0,
    },
  ],
};
