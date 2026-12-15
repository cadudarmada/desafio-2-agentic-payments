import {
  BASE_SEPOLIA_NETWORK,
  BASE_SEPOLIA_USDC_ASSET,
  DEFAULT_DEMO_CEP,
  HEADPHONE_PRODUCT_ID,
  applicableCouponsResponseSchema,
  parseUsdc,
  shippingQuotesResponseSchema,
} from '@agentic-shop/shared';
import { createSellerApp } from '../../seller/src/app.js';
import { encodePaymentRequiredHeader } from '@x402/core/http';
import type { FacilitatorClient } from '@x402/core/server';
import type { ClientEvmSigner } from '@x402/evm';
import { describe, expect, it, vi } from 'vitest';
import { createGuardedSellerClient, type FetchLike } from '../src/x402-client.js';
import { InMemoryBuyerRepository } from './helpers.js';

const SELLER_PAY_TO = '0x1111111111111111111111111111111111111111';
const BUYER_ADDRESS = '0x9999999999999999999999999999999999999999' as const;
const TX_HASH = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const NOW = '2026-04-01T12:00:00Z';

function makeMockFacilitator(valid = true): FacilitatorClient {
  return {
    getSupported: vi.fn(() =>
      Promise.resolve({
        kinds: [{ x402Version: 2, scheme: 'exact', network: BASE_SEPOLIA_NETWORK }],
        extensions: [],
        signers: {},
      }),
    ),
    verify: vi.fn(() =>
      Promise.resolve(valid ? { isValid: true, payer: BUYER_ADDRESS } : { isValid: false }),
    ),
    settle: vi.fn(() =>
      Promise.resolve({
        success: true,
        transaction: TX_HASH,
        network: BASE_SEPOLIA_NETWORK,
        payer: BUYER_ADDRESS,
      }),
    ),
  };
}

function makeHonoFetch(app: ReturnType<typeof createSellerApp>): FetchLike {
  return async (input, init) => {
    const url = typeof input === 'string' ? new URL(input) : input;
    return app.request(`${url.pathname}${url.search}`, init);
  };
}

function makeMockSigner(shouldThrow = false): {
  readonly signer: ClientEvmSigner;
  readonly signSpy: ReturnType<typeof vi.fn>;
} {
  const signSpy = vi.fn(() => {
    if (shouldThrow) {
      return Promise.reject(new Error('KMS Sign throttled'));
    }
    return Promise.resolve(`0x${'11'.repeat(65)}` as const);
  });
  return {
    signer: {
      address: BUYER_ADDRESS,
      signTypedData: signSpy,
    },
    signSpy,
  };
}

describe('createGuardedSellerClient (integração com seller x402 v2)', () => {
  it('fetches GET /ofertas with zero spend and executes approved paid flow with txHash confirmation', async () => {
    const repo = new InMemoryBuyerRepository();
    await repo.createTask({
      taskId: 'task-1',
      task: 'Fone com entrega',
      taskBudgetUnits: parseUsdc('0.05'),
      createdAt: NOW,
    });

    const sellerApp = createSellerApp({
      payTo: SELLER_PAY_TO,
      facilitatorClient: makeMockFacilitator(true),
    });
    const { signer, signSpy } = makeMockSigner();

    const client = createGuardedSellerClient({
      sellerApiUrl: 'http://seller.local////',
      expectedPayTo: SELLER_PAY_TO,
      maxGlobalBudgetUnits: parseUsdc('0.10'),
      repository: repo,
      signer,
      fetchImpl: makeHonoFetch(sellerApp),
      now: () => NOW,
    });

    const offers = await client.fetchOffers();
    expect(offers.paidEndpoints).toHaveLength(3);

    const paid = await client.callPaidEndpoint({
      taskId: 'task-1',
      route: '/loja/cupons/aplicaveis',
      method: 'POST',
      body: { storeId: 'loja-b', productId: HEADPHONE_PRODUCT_ID, basePriceCents: 21_000 },
      expectedPriceUsdc: '0.03',
      responseSchema: applicableCouponsResponseSchema,
    });

    expect(paid.ok).toBe(true);
    if (paid.ok) {
      expect(paid.data.subtotalCents).toBe(18_000);
      expect(paid.txHash).toBe(TX_HASH);
    }
    expect(signSpy).toHaveBeenCalledTimes(1);

    const status = await repo.getTaskStatus('task-1');
    expect(status?.totalSpentUsdc).toBe('0.03');
    expect(status?.decisions.map((d) => d.decision)).toEqual(['approved', 'confirmed']);
  });

  it('blocks before KMS signing when budget is exceeded (0.03 spent, next 0.02 blocked)', async () => {
    const repo = new InMemoryBuyerRepository();
    await repo.createTask({
      taskId: 'task-tight',
      task: 'Fone com entrega',
      taskBudgetUnits: parseUsdc('0.03'),
      createdAt: NOW,
    });

    const sellerApp = createSellerApp({
      payTo: SELLER_PAY_TO,
      facilitatorClient: makeMockFacilitator(true),
    });
    const { signer, signSpy } = makeMockSigner();

    const client = createGuardedSellerClient({
      sellerApiUrl: 'http://seller.local////',
      expectedPayTo: SELLER_PAY_TO,
      maxGlobalBudgetUnits: parseUsdc('0.10'),
      repository: repo,
      signer,
      fetchImpl: makeHonoFetch(sellerApp),
      now: () => NOW,
    });

    const first = await client.callPaidEndpoint({
      taskId: 'task-tight',
      route: '/loja/cupons/aplicaveis',
      method: 'POST',
      body: { storeId: 'loja-b', productId: HEADPHONE_PRODUCT_ID, basePriceCents: 21_000 },
      expectedPriceUsdc: '0.03',
      responseSchema: applicableCouponsResponseSchema,
    });
    expect(first.ok).toBe(true);
    expect(signSpy).toHaveBeenCalledTimes(1);

    const second = await client.callPaidEndpoint({
      taskId: 'task-tight',
      route: '/entregas/cotacoes',
      method: 'POST',
      body: { cep: DEFAULT_DEMO_CEP, productId: HEADPHONE_PRODUCT_ID, storeIds: ['loja-a'] },
      expectedPriceUsdc: '0.02',
      responseSchema: shippingQuotesResponseSchema,
    });
    expect(second).toEqual({
      ok: false,
      feedback: { approved: false, reasonCode: 'BUDGET_EXCEEDED' },
    });
    // KMS NÃO foi chamado na compra bloqueada!
    expect(signSpy).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      label: 'NETWORK_MISMATCH',
      override: { network: 'eip155:8453' as const },
      expectedCode: 'NETWORK_MISMATCH',
    },
    {
      label: 'ASSET_MISMATCH',
      override: { asset: '0x2222222222222222222222222222222222222222' },
      expectedCode: 'ASSET_MISMATCH',
    },
    {
      label: 'PAYEE_MISMATCH',
      override: { payTo: '0x3333333333333333333333333333333333333333' },
      expectedCode: 'PAYEE_MISMATCH',
    },
    {
      label: 'AMOUNT_MISMATCH',
      override: { amount: '99999' },
      expectedCode: 'AMOUNT_MISMATCH',
    },
  ])('blocks $label before KMS signing', async ({ override, expectedCode }) => {
    const repo = new InMemoryBuyerRepository();
    await repo.createTask({
      taskId: 'task-mismatch',
      task: 'Teste',
      taskBudgetUnits: parseUsdc('0.05'),
      createdAt: NOW,
    });

    const badHeader = encodePaymentRequiredHeader({
      x402Version: 2,
      resource: {
        url: 'http://seller.local/entregas/cotacoes',
        description: 'Cotações de entrega',
        mimeType: 'application/json',
      },
      accepts: [
        {
          scheme: 'exact',
          network: BASE_SEPOLIA_NETWORK,
          amount: '20000',
          asset: BASE_SEPOLIA_USDC_ASSET,
          payTo: SELLER_PAY_TO,
          maxTimeoutSeconds: 60,
          extra: {},
          ...override,
        },
      ],
    });

    const { signer, signSpy } = makeMockSigner();
    const client = createGuardedSellerClient({
      sellerApiUrl: 'http://seller.local',
      expectedPayTo: SELLER_PAY_TO,
      maxGlobalBudgetUnits: parseUsdc('0.10'),
      repository: repo,
      signer,
      fetchImpl: () =>
        Promise.resolve(
          new Response('{}', { status: 402, headers: { 'payment-required': badHeader } }),
        ),
      now: () => NOW,
    });

    const res = await client.callPaidEndpoint({
      taskId: 'task-mismatch',
      route: '/entregas/cotacoes',
      method: 'POST',
      body: { cep: DEFAULT_DEMO_CEP, productId: HEADPHONE_PRODUCT_ID, storeIds: ['loja-a'] },
      expectedPriceUsdc: '0.02',
      responseSchema: shippingQuotesResponseSchema,
    });

    expect(res).toEqual({
      ok: false,
      feedback: { approved: false, reasonCode: expectedCode },
    });
    expect(signSpy).not.toHaveBeenCalled();
  });

  it('releases reservation when KMS signing fails or facilitator rejects payment', async () => {
    const repo = new InMemoryBuyerRepository();
    await repo.createTask({
      taskId: 'task-kms-fail',
      task: 'Fone',
      taskBudgetUnits: parseUsdc('0.05'),
      createdAt: NOW,
    });

    const sellerApp = createSellerApp({
      payTo: SELLER_PAY_TO,
      facilitatorClient: makeMockFacilitator(true),
    });

    // 1. Falha no KMS -> reserva é liberada e saldo permanece intacto
    const failingKms = makeMockSigner(true);
    const clientKmsFail = createGuardedSellerClient({
      sellerApiUrl: 'http://seller.local',
      expectedPayTo: SELLER_PAY_TO,
      maxGlobalBudgetUnits: parseUsdc('0.10'),
      repository: repo,
      signer: failingKms.signer,
      fetchImpl: makeHonoFetch(sellerApp),
      now: () => NOW,
    });

    const kmsRes = await clientKmsFail.callPaidEndpoint({
      taskId: 'task-kms-fail',
      route: '/entregas/cotacoes',
      method: 'POST',
      body: { cep: DEFAULT_DEMO_CEP, productId: HEADPHONE_PRODUCT_ID, storeIds: ['loja-a'] },
      expectedPriceUsdc: '0.02',
      responseSchema: shippingQuotesResponseSchema,
    });
    expect(kmsRes.ok).toBe(false);
    const afterKmsFail = await repo.getTaskRecord('task-kms-fail');
    expect(afterKmsFail?.pendingReservedUnits).toBe(0n);
    expect(afterKmsFail?.confirmedSpentUnits).toBe(0n);

    // 2. Facilitador rejeita assinatura (402) -> reserva também é liberada
    const rejectingSeller = createSellerApp({
      payTo: SELLER_PAY_TO,
      facilitatorClient: makeMockFacilitator(false),
    });
    const okSigner = makeMockSigner(false);
    const clientFacFail = createGuardedSellerClient({
      sellerApiUrl: 'http://seller.local',
      expectedPayTo: SELLER_PAY_TO,
      maxGlobalBudgetUnits: parseUsdc('0.10'),
      repository: repo,
      signer: okSigner.signer,
      fetchImpl: makeHonoFetch(rejectingSeller),
      now: () => NOW,
    });

    const facRes = await clientFacFail.callPaidEndpoint({
      taskId: 'task-kms-fail',
      route: '/entregas/cotacoes',
      method: 'POST',
      body: { cep: DEFAULT_DEMO_CEP, productId: HEADPHONE_PRODUCT_ID, storeIds: ['loja-a'] },
      expectedPriceUsdc: '0.02',
      responseSchema: shippingQuotesResponseSchema,
    });
    expect(facRes.ok).toBe(false);
    const afterFacFail = await repo.getTaskRecord('task-kms-fail');
    expect(afterFacFail?.pendingReservedUnits).toBe(0n);
    expect(afterFacFail?.confirmedSpentUnits).toBe(0n);
  });

  it('handles concurrent atomic reservation race, malformed 402 headers, non-402 errors and direct 200', async () => {
    const repo = new InMemoryBuyerRepository();
    await repo.createTask({
      taskId: 'task-race',
      task: 'Concorrência',
      taskBudgetUnits: parseUsdc('0.05'),
      createdAt: NOW,
    });

    // Simula corrida onde a guarda vê saldo, mas a reserva atômica no DynamoDB perde a corrida
    vi.spyOn(repo, 'reserveBudgetAtomic').mockResolvedValueOnce({
      ok: false,
      reasonCode: 'BUDGET_EXCEEDED',
    });

    const sellerApp = createSellerApp({
      payTo: SELLER_PAY_TO,
      facilitatorClient: makeMockFacilitator(true),
    });
    const { signer, signSpy } = makeMockSigner();

    const raceClient = createGuardedSellerClient({
      sellerApiUrl: 'http://seller.local',
      expectedPayTo: SELLER_PAY_TO,
      maxGlobalBudgetUnits: parseUsdc('0.10'),
      repository: repo,
      signer,
      fetchImpl: makeHonoFetch(sellerApp),
      now: () => NOW,
    });

    const raceRes = await raceClient.callPaidEndpoint({
      taskId: 'task-race',
      route: '/entregas/cotacoes',
      method: 'POST',
      body: { cep: DEFAULT_DEMO_CEP, productId: HEADPHONE_PRODUCT_ID, storeIds: ['loja-a'] },
      expectedPriceUsdc: '0.02',
      responseSchema: shippingQuotesResponseSchema,
    });
    expect(raceRes).toEqual({
      ok: false,
      feedback: { approved: false, reasonCode: 'BUDGET_EXCEEDED' },
    });
    expect(signSpy).not.toHaveBeenCalled();

    // fetchOffers com erro HTTP 500
    const errorClient = createGuardedSellerClient({
      sellerApiUrl: 'http://seller.local',
      expectedPayTo: SELLER_PAY_TO,
      maxGlobalBudgetUnits: parseUsdc('0.10'),
      repository: repo,
      signer,
      fetchImpl: () => Promise.resolve(new Response('err', { status: 500 })),
      now: () => NOW,
    });
    await expect(errorClient.fetchOffers()).rejects.toThrow(/HTTP 500/);

    const serverErr = await errorClient.callPaidEndpoint({
      taskId: 'task-race',
      route: '/entregas/cotacoes',
      method: 'POST',
      body: {},
      responseSchema: shippingQuotesResponseSchema,
    });
    expect(serverErr).toEqual({
      ok: false,
      feedback: { approved: false, error: 'SELLER_HTTP_500' },
    });

    // 402 sem cabeçalho PAYMENT-REQUIRED
    const missingHeaderClient = createGuardedSellerClient({
      sellerApiUrl: 'http://seller.local',
      expectedPayTo: SELLER_PAY_TO,
      maxGlobalBudgetUnits: parseUsdc('0.10'),
      repository: repo,
      signer,
      fetchImpl: () => Promise.resolve(new Response('{}', { status: 402 })),
      now: () => NOW,
    });
    const missingHeaderRes = await missingHeaderClient.callPaidEndpoint({
      taskId: 'task-race',
      route: '/entregas/cotacoes',
      method: 'POST',
      body: {},
      responseSchema: shippingQuotesResponseSchema,
    });
    expect(missingHeaderRes).toEqual({
      ok: false,
      feedback: { approved: false, error: 'INVALID_PAYMENT_REQUIRED_HEADER' },
    });

    // 200 direto (sem 402)
    const direct200Client = createGuardedSellerClient({
      sellerApiUrl: 'http://seller.local',
      expectedPayTo: SELLER_PAY_TO,
      maxGlobalBudgetUnits: parseUsdc('0.10'),
      repository: repo,
      signer,
      fetchImpl: () =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              cep: DEFAULT_DEMO_CEP,
              productId: HEADPHONE_PRODUCT_ID,
              updatedAt: NOW,
              quotes: [],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        ),
      now: () => NOW,
    });
    const directRes = await direct200Client.callPaidEndpoint({
      taskId: 'task-race',
      route: '/entregas/cotacoes',
      method: 'POST',
      body: {},
      responseSchema: shippingQuotesResponseSchema,
    });
    expect(directRes.ok).toBe(true);
  });

  it('keeps reservation pending (never releases) on HTTP 200 parse failure, persistence failure, or ambiguous post-send error', async () => {
    const paymentRequiredHeader = encodePaymentRequiredHeader({
      x402Version: 2,
      resource: {
        url: 'http://seller.local/entregas/cotacoes',
        description: 'Cotações de entrega',
        mimeType: 'application/json',
      },
      accepts: [
        {
          scheme: 'exact',
          network: BASE_SEPOLIA_NETWORK,
          amount: '20000',
          asset: BASE_SEPOLIA_USDC_ASSET,
          payTo: SELLER_PAY_TO,
          maxTimeoutSeconds: 60,
          extra: { name: 'USDC', version: '2' },
        },
      ],
    });

    // 1. Resposta 200 seguida de erro de parse do corpo -> reserva permanece pendente e saldo NÃO volta
    const repoParseFail = new InMemoryBuyerRepository();
    await repoParseFail.createTask({
      taskId: 'task-parse-fail',
      task: 'Fone',
      taskBudgetUnits: parseUsdc('0.03'),
      createdAt: NOW,
    });
    const releaseSpyParse = vi.spyOn(repoParseFail, 'releaseReservationAtomic');

    let callIndex = 0;
    const { signer: signer1 } = makeMockSigner();
    const parseFailClient = createGuardedSellerClient({
      sellerApiUrl: 'http://seller.local',
      expectedPayTo: SELLER_PAY_TO,
      maxGlobalBudgetUnits: parseUsdc('0.10'),
      repository: repoParseFail,
      signer: signer1,
      fetchImpl: () => {
        callIndex += 1;
        if (callIndex === 1) {
          return Promise.resolve(
            new Response('{}', {
              status: 402,
              headers: { 'payment-required': paymentRequiredHeader },
            }),
          );
        }
        return Promise.resolve(
          new Response('{"unexpected":"payload"}', {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        );
      },
      now: () => NOW,
    });

    const parseRes = await parseFailClient.callPaidEndpoint({
      taskId: 'task-parse-fail',
      route: '/entregas/cotacoes',
      method: 'POST',
      body: { cep: DEFAULT_DEMO_CEP, productId: HEADPHONE_PRODUCT_ID, storeIds: ['loja-a'] },
      expectedPriceUsdc: '0.02',
      responseSchema: shippingQuotesResponseSchema,
    });
    expect(parseRes).toEqual({
      ok: false,
      feedback: { approved: false, error: 'PAYMENT_RECONCILIATION_REQUIRED' },
    });
    expect(releaseSpyParse).not.toHaveBeenCalled();

    const recordAfterParse = await repoParseFail.getTaskRecord('task-parse-fail');
    expect(recordAfterParse?.pendingReservedUnits).toBe(20_000n);
    expect(recordAfterParse?.confirmedSpentUnits).toBe(0n);

    const statusAfterParse = await repoParseFail.getTaskStatus('task-parse-fail');
    expect(statusAfterParse?.pendingReservedUsdc).toBe('0.02');
    expect(statusAfterParse?.decisions.map((d) => d.decision)).toEqual([
      'approved',
      'reconciliation_pending',
    ]);

    // Próxima chamada de 0.02 em teto de 0.03 deve ser bloqueada porque os 0.02 seguem reservados
    callIndex = 0;
    const followUp = await parseFailClient.callPaidEndpoint({
      taskId: 'task-parse-fail',
      route: '/entregas/cotacoes',
      method: 'POST',
      body: { cep: DEFAULT_DEMO_CEP, productId: HEADPHONE_PRODUCT_ID, storeIds: ['loja-a'] },
      expectedPriceUsdc: '0.02',
      responseSchema: shippingQuotesResponseSchema,
    });
    expect(followUp).toEqual({
      ok: false,
      feedback: { approved: false, reasonCode: 'BUDGET_EXCEEDED' },
    });

    // 2. Resposta 200 seguida de falha ao persistir confirmação -> reserva permanece pendente
    const repoPersistFail = new InMemoryBuyerRepository();
    await repoPersistFail.createTask({
      taskId: 'task-persist-fail',
      task: 'Fone',
      taskBudgetUnits: parseUsdc('0.05'),
      createdAt: NOW,
    });
    const releaseSpyPersist = vi.spyOn(repoPersistFail, 'releaseReservationAtomic');
    vi.spyOn(repoPersistFail, 'confirmReservationAtomic').mockRejectedValueOnce(
      new Error('DynamoDB write failed'),
    );

    const sellerApp = createSellerApp({
      payTo: SELLER_PAY_TO,
      facilitatorClient: makeMockFacilitator(true),
    });
    const { signer: signer2 } = makeMockSigner();
    const persistFailClient = createGuardedSellerClient({
      sellerApiUrl: 'http://seller.local',
      expectedPayTo: SELLER_PAY_TO,
      maxGlobalBudgetUnits: parseUsdc('0.10'),
      repository: repoPersistFail,
      signer: signer2,
      fetchImpl: makeHonoFetch(sellerApp),
      now: () => NOW,
    });

    const persistRes = await persistFailClient.callPaidEndpoint({
      taskId: 'task-persist-fail',
      route: '/entregas/cotacoes',
      method: 'POST',
      body: { cep: DEFAULT_DEMO_CEP, productId: HEADPHONE_PRODUCT_ID, storeIds: ['loja-a'] },
      expectedPriceUsdc: '0.02',
      responseSchema: shippingQuotesResponseSchema,
    });
    expect(persistRes).toEqual({
      ok: false,
      feedback: { approved: false, error: 'PAYMENT_RECONCILIATION_REQUIRED' },
    });
    expect(releaseSpyPersist).not.toHaveBeenCalled();
    expect((await repoPersistFail.getTaskRecord('task-persist-fail'))?.pendingReservedUnits).toBe(
      20_000n,
    );

    // 3. Erro ambíguo pós-envio (HTTP 504 ou falha de rede) -> mantém reserva pendente
    const repoAmbiguous = new InMemoryBuyerRepository();
    await repoAmbiguous.createTask({
      taskId: 'task-ambiguous',
      task: 'Fone',
      taskBudgetUnits: parseUsdc('0.05'),
      createdAt: NOW,
    });
    const releaseSpyAmbiguous = vi.spyOn(repoAmbiguous, 'releaseReservationAtomic');
    let ambCall = 0;
    const { signer: signer3 } = makeMockSigner();
    const ambiguousClient = createGuardedSellerClient({
      sellerApiUrl: 'http://seller.local',
      expectedPayTo: SELLER_PAY_TO,
      maxGlobalBudgetUnits: parseUsdc('0.10'),
      repository: repoAmbiguous,
      signer: signer3,
      fetchImpl: () => {
        ambCall += 1;
        if (ambCall === 1) {
          return Promise.resolve(
            new Response('{}', {
              status: 402,
              headers: { 'payment-required': paymentRequiredHeader },
            }),
          );
        }
        return Promise.resolve(new Response('gateway timeout', { status: 504 }));
      },
      now: () => NOW,
    });

    const ambRes = await ambiguousClient.callPaidEndpoint({
      taskId: 'task-ambiguous',
      route: '/entregas/cotacoes',
      method: 'POST',
      body: { cep: DEFAULT_DEMO_CEP, productId: HEADPHONE_PRODUCT_ID, storeIds: ['loja-a'] },
      expectedPriceUsdc: '0.02',
      responseSchema: shippingQuotesResponseSchema,
    });
    expect(ambRes).toEqual({
      ok: false,
      feedback: { approved: false, error: 'PAYMENT_RECONCILIATION_REQUIRED' },
    });
    expect(releaseSpyAmbiguous).not.toHaveBeenCalled();
    expect((await repoAmbiguous.getTaskRecord('task-ambiguous'))?.pendingReservedUnits).toBe(
      20_000n,
    );
    const statusAfterAmbiguous = await repoAmbiguous.getTaskStatus('task-ambiguous');
    expect(statusAfterAmbiguous?.pendingReservedUsdc).toBe('0.02');
    expect(statusAfterAmbiguous?.decisions.map((d) => d.decision)).toEqual([
      'approved',
      'reconciliation_pending',
    ]);
  });
});
