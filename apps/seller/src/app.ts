import {
  BASE_SEPOLIA_NETWORK,
  PAID_ENDPOINT_OFFERS,
  evmAddressSchema,
  type PaidEndpointOffer,
} from '@agentic-shop/shared';
import {
  HTTPFacilitatorClient,
  type FacilitatorClient,
  type RouteConfig,
  type RoutesConfig,
} from '@x402/core/server';
import { ExactEvmScheme } from '@x402/evm/exact/server';
import { paymentMiddleware, x402ResourceServer } from '@x402/hono';
import { Hono, type Context } from 'hono';
import { extractBearerToken, type SellerAccessTokenVerifier } from './auth.js';
import { InMemoryCatalogStore, type CatalogStore } from './catalog-store.js';
import { DEFAULT_FACILITATOR_URL } from './config.js';
import {
  handleGetAggregatorCoupons,
  handleGetCatalogStores,
  handleGetOffers,
  handlePostApplicableCoupons,
  handlePostShippingQuotes,
  parseUpdateCatalogStoresBody,
} from './handlers.js';

export interface SellerAppOptions {
  readonly payTo: string;
  readonly network?: typeof BASE_SEPOLIA_NETWORK;
  readonly facilitatorUrl?: string;
  readonly facilitatorClient?: FacilitatorClient;
  readonly syncFacilitatorOnStart?: boolean;
  readonly catalogStore?: CatalogStore;
  readonly tokenVerifier?: SellerAccessTokenVerifier;
  readonly now?: () => string;
}

function buildRouteConfig(
  offer: PaidEndpointOffer,
  payTo: string,
  network: typeof BASE_SEPOLIA_NETWORK,
): RouteConfig {
  return {
    accepts: {
      scheme: 'exact',
      price: `$${offer.priceUsdc}`,
      network,
      payTo,
    },
    description: offer.description,
    mimeType: 'application/json',
    // Além do cabeçalho oficial PAYMENT-REQUIRED (x402 v2), devolve body JSON legível no 402.
    unpaidResponseBody: () => ({
      contentType: 'application/json',
      body: {
        error: 'Payment Required',
        x402Version: 2,
        route: offer.route,
        priceUsdc: offer.priceUsdc,
        network,
        payTo,
      },
    }),
  };
}

function buildPaidRoutesConfig(payTo: string, network: typeof BASE_SEPOLIA_NETWORK): RoutesConfig {
  const routes: Record<string, RouteConfig> = {};
  for (const offer of PAID_ENDPOINT_OFFERS) {
    routes[`${offer.method} ${offer.route}`] = buildRouteConfig(offer, payTo, network);
  }
  return routes;
}

async function parseJsonBody(c: Context): Promise<{ ok: true; data: unknown } | { ok: false }> {
  try {
    const data: unknown = await c.req.json();
    return { ok: true, data };
  } catch {
    return { ok: false };
  }
}

/**
 * Cria a aplicação Hono do seller:
 * - `GET /health`, `GET /ofertas`, `GET /catalogo/lojas` e as 3 rotas pagas x402 são públicas (sem Cognito).
 * - `POST /catalogo/lojas` exige access token Cognito válido para alternar lojas promocionais extras.
 */
export function createSellerApp(options: SellerAppOptions): Hono {
  const payTo = evmAddressSchema.parse(options.payTo);
  const network = options.network ?? BASE_SEPOLIA_NETWORK;
  const catalogStore = options.catalogStore ?? new InMemoryCatalogStore();
  const now = options.now ?? (() => new Date().toISOString());
  const facilitatorClient =
    options.facilitatorClient ??
    new HTTPFacilitatorClient({ url: options.facilitatorUrl ?? DEFAULT_FACILITATOR_URL });

  const resourceServer = new x402ResourceServer(facilitatorClient).register(
    network,
    new ExactEvmScheme(),
  );

  const app = new Hono();

  app.use(
    '*',
    paymentMiddleware(
      buildPaidRoutesConfig(payTo, network),
      resourceServer,
      undefined,
      undefined,
      options.syncFacilitatorOnStart ?? true,
    ),
  );

  app.get('/health', (c) => c.json({ status: 'ok', network }));

  app.get('/catalogo/lojas', async (c) => {
    const state = await catalogStore.getState();
    return c.json(handleGetCatalogStores(state.enabledStoreIds, state.updatedAt));
  });

  app.post('/catalogo/lojas', async (c) => {
    if (!options.tokenVerifier) {
      return c.json({ error: 'UNAUTHORIZED' }, 401);
    }
    const token = extractBearerToken(c.req.header('authorization'));
    if (!token) {
      return c.json({ error: 'UNAUTHORIZED' }, 401);
    }
    try {
      await options.tokenVerifier.verify(token);
    } catch {
      return c.json({ error: 'UNAUTHORIZED' }, 401);
    }

    const body = await parseJsonBody(c);
    if (!body.ok) {
      return c.json({ error: 'INVALID_JSON', details: ['Request body must be valid JSON'] }, 400);
    }

    const parsed = parseUpdateCatalogStoresBody(body.data);
    if (!parsed.ok) {
      return c.json({ error: parsed.error, details: parsed.details }, 400);
    }

    const nextState = await catalogStore.setEnabledStoreIds(parsed.data, now());
    return c.json(handleGetCatalogStores(nextState.enabledStoreIds, nextState.updatedAt));
  });

  app.get('/ofertas', async (c) => {
    const state = await catalogStore.getState();
    return c.json(handleGetOffers(state.enabledStoreIds));
  });

  app.get('/agregador/cupons', async (c) => {
    const query: { productId?: string; storeId?: string } = {};
    const productId = c.req.query('productId');
    const storeId = c.req.query('storeId');
    if (productId !== undefined) query.productId = productId;
    if (storeId !== undefined) query.storeId = storeId;

    const state = await catalogStore.getState();
    const result = handleGetAggregatorCoupons(query, state.enabledStoreIds);
    if (!result.ok) {
      return c.json({ error: result.error, details: result.details }, 400);
    }
    return c.json(result.data);
  });

  app.post('/loja/cupons/aplicaveis', async (c) => {
    const body = await parseJsonBody(c);
    if (!body.ok) {
      return c.json({ error: 'INVALID_JSON', details: ['Request body must be valid JSON'] }, 400);
    }

    const state = await catalogStore.getState();
    const result = handlePostApplicableCoupons(body.data, state.enabledStoreIds);
    if (!result.ok) {
      return c.json({ error: result.error, details: result.details }, 400);
    }
    return c.json(result.data);
  });

  app.post('/entregas/cotacoes', async (c) => {
    const body = await parseJsonBody(c);
    if (!body.ok) {
      return c.json({ error: 'INVALID_JSON', details: ['Request body must be valid JSON'] }, 400);
    }

    const state = await catalogStore.getState();
    const result = handlePostShippingQuotes(body.data, state.enabledStoreIds);
    if (!result.ok) {
      return c.json({ error: result.error, details: result.details }, 400);
    }
    return c.json(result.data);
  });

  return app;
}
