import { z } from 'zod';

export const BASE_SEPOLIA_NETWORK = 'eip155:84532' as const;

/** Contrato oficial Circle USDC na Base Sepolia (testnet). */
export const BASE_SEPOLIA_USDC_ASSET = '0x036CbD53842c5426634e7929541eC2318f3dCF7e' as const;

export const DEFAULT_BUDGET_USDC = '0.05' as const;

export const PAID_ROUTE_PATHS = [
  '/agregador/cupons',
  '/loja/cupons/aplicaveis',
  '/entregas/cotacoes',
] as const;

export const PAYMENT_ERROR_CODES = [
  'BUDGET_EXCEEDED',
  'NETWORK_MISMATCH',
  'ASSET_MISMATCH',
  'PAYEE_MISMATCH',
  'AMOUNT_MISMATCH',
] as const;

export const paidRoutePathSchema = z.enum(PAID_ROUTE_PATHS);
export type PaidRoutePath = z.infer<typeof paidRoutePathSchema>;

export const paymentErrorCodeSchema = z.enum(PAYMENT_ERROR_CODES);
export type PaymentErrorCode = z.infer<typeof paymentErrorCodeSchema>;

export const evmAddressSchema = z
  .string()
  .regex(/^0x[a-fA-F0-9]{40}$/, 'Expected 20-byte hex EVM address');

export const txHashSchema = z
  .string()
  .regex(/^0x[a-fA-F0-9]{64}$/, 'Expected 32-byte hex transaction hash');

export const isoDatetimeSchema = z.iso.datetime({ offset: true });

export const usdcDecimalSchema = z
  .string()
  .regex(/^\d+(?:\.\d{1,6})?$/, 'Expected non-negative USDC string with up to 6 decimal places');

export const usdcAtomicSchema = z
  .string()
  .regex(/^\d+$/, 'Expected non-negative integer string in atomic USDC units');

export const brlCentsSchema = z
  .number()
  .int()
  .nonnegative()
  .refine(Number.isSafeInteger, 'BRL cents must be a safe integer');

export const cepSchema = z.string().regex(/^\d{8}$/, 'Expected 8-digit Brazilian CEP');

export const fulfillmentModeSchema = z.enum(['delivery', 'pickup']);
export type FulfillmentMode = z.infer<typeof fulfillmentModeSchema>;

// --- GET /ofertas (endpoint gratuito) ---

export const paidEndpointOfferSchema = z.object({
  route: paidRoutePathSchema,
  method: z.enum(['GET', 'POST']),
  priceUsdc: usdcDecimalSchema,
  coverage: z.string().min(1),
  description: z.string().min(1),
  updatedAt: isoDatetimeSchema,
});
export type PaidEndpointOffer = z.infer<typeof paidEndpointOfferSchema>;

export const freeProductListingSchema = z.object({
  productId: z.string().min(1),
  productName: z.string().min(1),
  storeId: z.string().min(1),
  storeName: z.string().min(1),
  basePriceCents: brlCentsSchema,
  freeShipping: z.boolean(),
  pickupAvailable: z.boolean(),
  pickupPriceCents: brlCentsSchema,
  shippingNote: z.string().min(1),
  couponMayApply: z.boolean(),
  updatedAt: isoDatetimeSchema,
});
export type FreeProductListing = z.infer<typeof freeProductListingSchema>;

export const offersResponseSchema = z.object({
  updatedAt: isoDatetimeSchema,
  network: z.literal(BASE_SEPOLIA_NETWORK),
  asset: evmAddressSchema,
  paidEndpoints: z.array(paidEndpointOfferSchema).min(1),
  freeListings: z.array(freeProductListingSchema),
});
export type OffersResponse = z.infer<typeof offersResponseSchema>;

// --- GET /agregador/cupons (0,01 USDC) ---

export const aggregatorCouponsQuerySchema = z.object({
  productId: z.string().min(1).optional(),
  storeId: z.string().min(1).optional(),
});
export type AggregatorCouponsQuery = z.infer<typeof aggregatorCouponsQuerySchema>;

export const publicCouponSchema = z.object({
  code: z.string().min(1),
  storeId: z.string().min(1),
  storeName: z.string().min(1),
  productId: z.string().min(1),
  description: z.string().min(1),
  discountType: z.enum(['fixed_cents', 'percent']),
  discountValue: z.number().int().positive(),
  requiresProfileValidation: z.boolean(),
  updatedAt: isoDatetimeSchema,
});
export type PublicCoupon = z.infer<typeof publicCouponSchema>;

export const aggregatorCouponsResponseSchema = z.object({
  updatedAt: isoDatetimeSchema,
  coupons: z.array(publicCouponSchema),
});
export type AggregatorCouponsResponse = z.infer<typeof aggregatorCouponsResponseSchema>;

// --- POST /loja/cupons/aplicaveis (0,03 USDC) ---

export const customerProfileSchema = z.enum(['standard', 'first_purchase', 'member']);
export type CustomerProfile = z.infer<typeof customerProfileSchema>;

export const applicableCouponsRequestSchema = z.object({
  storeId: z.string().min(1),
  productId: z.string().min(1),
  basePriceCents: brlCentsSchema,
  customerProfile: customerProfileSchema.default('standard'),
});
export type ApplicableCouponsRequest = z.infer<typeof applicableCouponsRequestSchema>;

export const applicableCouponsResponseSchema = z
  .object({
    storeId: z.string().min(1),
    productId: z.string().min(1),
    basePriceCents: brlCentsSchema,
    appliedCouponCode: z.string().min(1).nullable(),
    discountCents: brlCentsSchema,
    subtotalCents: brlCentsSchema,
    updatedAt: isoDatetimeSchema,
  })
  .refine((data) => data.basePriceCents - data.discountCents === data.subtotalCents, {
    error: 'subtotalCents must equal basePriceCents minus discountCents',
    path: ['subtotalCents'],
  });
export type ApplicableCouponsResponse = z.infer<typeof applicableCouponsResponseSchema>;

// --- POST /entregas/cotacoes (0,02 USDC) ---

export const shippingQuotesRequestSchema = z.object({
  cep: cepSchema,
  productId: z.string().min(1),
  storeIds: z.array(z.string().min(1)).min(1),
  mode: fulfillmentModeSchema.default('delivery'),
});
export type ShippingQuotesRequest = z.infer<typeof shippingQuotesRequestSchema>;

export const shippingQuoteSchema = z.object({
  storeId: z.string().min(1),
  storeName: z.string().min(1),
  mode: fulfillmentModeSchema,
  shippingCents: brlCentsSchema,
  estimatedDays: z.number().int().nonnegative(),
  pickupAvailable: z.boolean(),
  pickupCents: brlCentsSchema,
});
export type ShippingQuote = z.infer<typeof shippingQuoteSchema>;

export const shippingQuotesResponseSchema = z.object({
  cep: cepSchema,
  productId: z.string().min(1),
  updatedAt: isoDatetimeSchema,
  quotes: z.array(shippingQuoteSchema),
});
export type ShippingQuotesResponse = z.infer<typeof shippingQuotesResponseSchema>;

// --- Requisitos HTTP 402 (x402 v2) ---

/**
 * `network` aceita string genérica no parser para que a guarda de orçamento
 * possa rejeitar redes divergentes com o código explícito `NETWORK_MISMATCH`.
 */
export const paymentRequirementSchema = z.object({
  scheme: z.string().min(1),
  network: z.string().min(1),
  amount: usdcAtomicSchema,
  asset: evmAddressSchema,
  payTo: evmAddressSchema,
  maxTimeoutSeconds: z.number().int().positive(),
  extra: z.record(z.string(), z.unknown()).optional(),
});
export type PaymentRequirement = z.infer<typeof paymentRequirementSchema>;

export const paymentRequiredResponseSchema = z.object({
  x402Version: z.literal(2),
  error: z.string().optional(),
  resource: z
    .object({
      url: z.string().min(1),
      description: z.string().optional(),
      mimeType: z.string().optional(),
    })
    .optional(),
  accepts: z.array(paymentRequirementSchema).min(1),
});
export type PaymentRequiredResponse = z.infer<typeof paymentRequiredResponseSchema>;

// --- Registros de decisão de pagamento (sem dados sensíveis) ---

export const paymentDecisionOutcomeSchema = z.enum([
  'approved',
  'blocked',
  'confirmed',
  'released',
  'reconciliation_pending',
]);
export type PaymentDecisionOutcome = z.infer<typeof paymentDecisionOutcomeSchema>;

/** `.strict()` impede gravar tokens, cabeçalhos Authorization ou payloads de assinatura. */
export const paymentDecisionRecordSchema = z
  .object({
    taskId: z.string().min(1),
    route: paidRoutePathSchema,
    amountUsdc: usdcDecimalSchema,
    decision: paymentDecisionOutcomeSchema,
    reasonCode: paymentErrorCodeSchema.nullable(),
    balanceBeforeUsdc: usdcDecimalSchema,
    balanceAfterUsdc: usdcDecimalSchema,
    txHash: txHashSchema.optional(),
    timestamp: isoDatetimeSchema,
  })
  .strict();
export type PaymentDecisionRecord = z.infer<typeof paymentDecisionRecordSchema>;

// --- Tarefas: POST /tasks e GET /tasks/:id ---

export const createTaskRequestSchema = z
  .object({
    task: z.string().trim().min(1).max(1000),
    budgetUsdc: usdcDecimalSchema.default(DEFAULT_BUDGET_USDC),
  })
  .strict();
export type CreateTaskRequest = z.infer<typeof createTaskRequestSchema>;

export const taskStatusSchema = z.enum(['running', 'completed', 'failed']);
export type TaskStatus = z.infer<typeof taskStatusSchema>;

export const createTaskAcceptedResponseSchema = z.object({
  taskId: z.string().min(1),
  status: z.literal('running'),
  createdAt: isoDatetimeSchema,
});
export type CreateTaskAcceptedResponse = z.infer<typeof createTaskAcceptedResponseSchema>;

export const taskResultSummarySchema = z.object({
  answer: z.string().min(1),
  winningStoreId: z.string().min(1).nullable(),
  winningTotalCents: brlCentsSchema.nullable(),
  paidDataImpact: z.array(z.string().min(1)),
});
export type TaskResultSummary = z.infer<typeof taskResultSummarySchema>;

export const taskStatusResponseSchema = z.object({
  taskId: z.string().min(1),
  task: z.string().min(1),
  status: taskStatusSchema,
  budgetUsdc: usdcDecimalSchema,
  totalSpentUsdc: usdcDecimalSchema,
  pendingReservedUsdc: usdcDecimalSchema.optional(),
  result: taskResultSummarySchema.nullable(),
  decisions: z.array(paymentDecisionRecordSchema),
  errorMessage: z.string().min(1).nullable(),
  createdAt: isoDatetimeSchema,
  updatedAt: isoDatetimeSchema,
});
export type TaskStatusResponse = z.infer<typeof taskStatusResponseSchema>;

// --- Catálogo de lojas promocionais extras: GET/POST /catalogo/lojas ---

export const PROMOTIONAL_STORE_IDS = ['loja-promo-c', 'loja-promo-d'] as const;

export const promotionalStoreIdSchema = z.enum(PROMOTIONAL_STORE_IDS);
export type PromotionalStoreId = z.infer<typeof promotionalStoreIdSchema>;

export const promotionalStoreSummarySchema = z
  .object({
    storeId: promotionalStoreIdSchema,
    storeName: z.string().min(1),
    badge: z.string().min(1),
    advantage: z.string().min(1),
    enabled: z.boolean(),
  })
  .strict();
export type PromotionalStoreSummary = z.infer<typeof promotionalStoreSummarySchema>;

export const catalogStoresResponseSchema = z
  .object({
    enabledStoreIds: z.array(promotionalStoreIdSchema),
    stores: z.array(promotionalStoreSummarySchema),
    updatedAt: isoDatetimeSchema,
  })
  .strict();
export type CatalogStoresResponse = z.infer<typeof catalogStoresResponseSchema>;

export const updateCatalogStoresRequestSchema = z
  .object({
    enabledStoreIds: z.array(promotionalStoreIdSchema),
  })
  .strict();
export type UpdateCatalogStoresRequest = z.infer<typeof updateCatalogStoresRequestSchema>;

// --- Saldo da carteira KMS do comprador: GET /wallet/balance ---

export const walletBalanceResponseSchema = z
  .object({
    address: evmAddressSchema,
    balanceUsdc: usdcDecimalSchema,
    network: z.literal('base-sepolia'),
  })
  .strict();
export type WalletBalanceResponse = z.infer<typeof walletBalanceResponseSchema>;
