import { randomUUID } from 'node:crypto';
import {
  BASE_SEPOLIA_NETWORK,
  BASE_SEPOLIA_USDC_ASSET,
  buildPaymentDecisionRecord,
  computeAvailableBalance,
  evaluatePaymentGuard,
  offersResponseSchema,
  parseUsdc,
  paymentRequiredResponseSchema,
  toAgentPaymentFeedback,
  txHashSchema,
  type AgentPaymentFeedback,
  type OffersResponse,
  type PaidRoutePath,
  type PaymentGuardPolicy,
} from '@agentic-shop/shared';
import { x402Client, x402HTTPClient } from '@x402/core/client';
import type { ClientEvmSigner } from '@x402/evm';
import { ExactEvmScheme } from '@x402/evm/exact/client';
import type { z } from 'zod';
import { stripTrailingSlashes } from './config.js';
import type { BuyerRepository } from './repository.js';

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export const DEFAULT_SELLER_TIMEOUT_MS = 15_000;

export interface GuardedSellerClientOptions {
  readonly sellerApiUrl: string;
  readonly expectedPayTo: string;
  readonly expectedAsset?: string;
  readonly maxGlobalBudgetUnits: bigint;
  readonly repository: BuyerRepository;
  readonly signer: ClientEvmSigner;
  readonly fetchImpl?: FetchLike;
  readonly timeoutMs?: number;
  readonly now?: () => string;
  readonly nextDecisionId?: () => string;
}

export interface PaidCallParams<T> {
  readonly taskId: string;
  readonly route: PaidRoutePath;
  readonly method: 'GET' | 'POST';
  readonly query?: Readonly<Record<string, string | undefined>>;
  readonly body?: unknown;
  readonly expectedPriceUsdc?: string;
  readonly responseSchema: z.ZodType<T>;
}

export type PaidCallResult<T> =
  | {
      readonly ok: true;
      readonly data: T;
      readonly feedback: { readonly approved: true };
      readonly txHash?: string;
    }
  | {
      readonly ok: false;
      readonly feedback:
        AgentPaymentFeedback | { readonly approved: false; readonly error: string };
    };

export interface GuardedSellerClient {
  fetchOffers(): Promise<OffersResponse>;
  callPaidEndpoint<T>(params: PaidCallParams<T>): Promise<PaidCallResult<T>>;
}

function buildUrl(
  baseUrl: string,
  route: string,
  query?: Readonly<Record<string, string | undefined>>,
): string {
  const cleanBase = stripTrailingSlashes(baseUrl);
  const url = new URL(`${cleanBase}${route}`);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value.length > 0) {
        url.searchParams.set(key, value);
      }
    }
  }
  return url.toString();
}

function buildRequestInit(
  method: 'GET' | 'POST',
  body: unknown,
  timeoutMs: number,
  extraHeaders?: Readonly<Record<string, string>>,
): RequestInit {
  const headers: Record<string, string> = { ...extraHeaders };
  const signal = AbortSignal.timeout(timeoutMs);
  if (method === 'POST') {
    headers['content-type'] = 'application/json';
    return {
      method,
      headers,
      body: JSON.stringify(body ?? {}),
      signal,
    };
  }
  return { method, headers, signal };
}

/**
 * Cliente HTTP x402 v2 governado pela guarda de orçamento determinística.
 * Fluxo: consulta → 402 → valida rede/ativo/payTo/valor/saldo → reserva atômica no DynamoDB
 * → assina via KMS (somente após reserva) → reenvia → confirma gasto ou libera reserva em falha.
 */
export function createGuardedSellerClient(
  options: GuardedSellerClientOptions,
): GuardedSellerClient {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_SELLER_TIMEOUT_MS;
  const now = options.now ?? (() => new Date().toISOString());
  const nextDecisionId = options.nextDecisionId ?? (() => `${now()}#${randomUUID()}`);
  const expectedAsset = options.expectedAsset ?? BASE_SEPOLIA_USDC_ASSET;

  const coreClient = new x402Client().register(
    BASE_SEPOLIA_NETWORK,
    new ExactEvmScheme(options.signer),
  );
  const httpClient = new x402HTTPClient(coreClient);

  return {
    async fetchOffers(): Promise<OffersResponse> {
      const url = buildUrl(options.sellerApiUrl, '/ofertas');
      const res = await fetchImpl(url, { method: 'GET', signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) {
        throw new Error(`Failed to fetch /ofertas: HTTP ${String(res.status)}`);
      }
      return offersResponseSchema.parse(await res.json());
    },

    async callPaidEndpoint<T>(params: PaidCallParams<T>): Promise<PaidCallResult<T>> {
      const url = buildUrl(options.sellerApiUrl, params.route, params.query);
      const initialRes = await fetchImpl(
        url,
        buildRequestInit(params.method, params.body, timeoutMs),
      );

      if (initialRes.status === 200) {
        const data = params.responseSchema.parse(await initialRes.json());
        return { ok: true, data, feedback: { approved: true } };
      }

      if (initialRes.status !== 402) {
        return {
          ok: false,
          feedback: { approved: false, error: `SELLER_HTTP_${String(initialRes.status)}` },
        };
      }

      // 1. Extrai e valida requisitos 402 (x402 v2)
      let rawPaymentRequired;
      try {
        rawPaymentRequired = httpClient.getPaymentRequiredResponse((name) =>
          initialRes.headers.get(name),
        );
      } catch {
        return {
          ok: false,
          feedback: { approved: false, error: 'INVALID_PAYMENT_REQUIRED_HEADER' },
        };
      }

      const parsed402 = paymentRequiredResponseSchema.safeParse(rawPaymentRequired);
      if (!parsed402.success) {
        return {
          ok: false,
          feedback: { approved: false, error: 'INVALID_PAYMENT_REQUIREMENTS' },
        };
      }

      const requirement = parsed402.data.accepts[0];
      if (!requirement) {
        return {
          ok: false,
          feedback: { approved: false, error: 'EMPTY_PAYMENT_REQUIREMENTS' },
        };
      }

      // 2. Avalia guarda de orçamento determinística ANTES de qualquer assinatura
      const taskRecord = await options.repository.getTaskRecord(params.taskId);
      if (!taskRecord) {
        throw new Error(`Task not found: ${params.taskId}`);
      }

      const currentState = {
        taskBudgetUnits: taskRecord.taskBudgetUnits,
        confirmedSpentUnits: taskRecord.confirmedSpentUnits,
        pendingReservedUnits: taskRecord.pendingReservedUnits,
      };

      const policy: PaymentGuardPolicy = {
        expectedNetwork: BASE_SEPOLIA_NETWORK,
        expectedAsset,
        expectedPayTo: options.expectedPayTo,
        maxGlobalBudgetUnits: options.maxGlobalBudgetUnits,
        ...(params.expectedPriceUsdc !== undefined
          ? { expectedAmountUnits: parseUsdc(params.expectedPriceUsdc) }
          : {}),
      };

      const guardDecision = evaluatePaymentGuard(policy, currentState, requirement);
      if (guardDecision.decision === 'blocked') {
        await options.repository.recordDecision(
          nextDecisionId(),
          buildPaymentDecisionRecord({
            taskId: params.taskId,
            route: params.route,
            amountUnits: guardDecision.amountUnits,
            decision: 'blocked',
            reasonCode: guardDecision.reasonCode,
            balanceBeforeUnits: guardDecision.balanceBeforeUnits,
            balanceAfterUnits: guardDecision.balanceAfterUnits,
            timestamp: now(),
          }),
        );
        return { ok: false, feedback: toAgentPaymentFeedback(guardDecision) };
      }

      // 3. Reserva condicional atômica no DynamoDB ANTES da assinatura KMS
      const reservation = await options.repository.reserveBudgetAtomic(
        params.taskId,
        guardDecision.amountUnits,
        now(),
      );
      if (!reservation.ok) {
        const balanceNow = computeAvailableBalance(currentState);
        await options.repository.recordDecision(
          nextDecisionId(),
          buildPaymentDecisionRecord({
            taskId: params.taskId,
            route: params.route,
            amountUnits: guardDecision.amountUnits,
            decision: 'blocked',
            reasonCode: 'BUDGET_EXCEEDED',
            balanceBeforeUnits: balanceNow,
            balanceAfterUnits: balanceNow,
            timestamp: now(),
          }),
        );
        return {
          ok: false,
          feedback: { approved: false, reasonCode: 'BUDGET_EXCEEDED' },
        };
      }

      const balanceAfterReserve = computeAvailableBalance(reservation.state);
      const balanceBeforeReserve = balanceAfterReserve + guardDecision.amountUnits;

      await options.repository.recordDecision(
        nextDecisionId(),
        buildPaymentDecisionRecord({
          taskId: params.taskId,
          route: params.route,
          amountUnits: guardDecision.amountUnits,
          decision: 'approved',
          reasonCode: null,
          balanceBeforeUnits: balanceBeforeReserve,
          balanceAfterUnits: balanceAfterReserve,
          timestamp: now(),
        }),
      );

      // 4. Assina via KMS (antes do envio HTTP: falha aqui confirma não liquidação -> libera reserva)
      let signatureHeaders: Record<string, string>;
      try {
        const paymentPayload = await httpClient.createPaymentPayload(rawPaymentRequired);
        signatureHeaders = httpClient.encodePaymentSignatureHeader(paymentPayload);
      } catch {
        const releasedState = await options.repository.releaseReservationAtomic(
          params.taskId,
          guardDecision.amountUnits,
          now(),
        );
        await options.repository.recordDecision(
          nextDecisionId(),
          buildPaymentDecisionRecord({
            taskId: params.taskId,
            route: params.route,
            amountUnits: guardDecision.amountUnits,
            decision: 'released',
            reasonCode: null,
            balanceBeforeUnits: balanceAfterReserve,
            balanceAfterUnits: computeAvailableBalance(releasedState),
            timestamp: now(),
          }),
        );
        return {
          ok: false,
          feedback: { approved: false, error: 'PAYMENT_SIGNING_FAILED' },
        };
      }

      async function recordReconciliationPending(txHash?: string): Promise<void> {
        try {
          await options.repository.recordDecision(
            nextDecisionId(),
            buildPaymentDecisionRecord({
              taskId: params.taskId,
              route: params.route,
              amountUnits: guardDecision.amountUnits,
              decision: 'reconciliation_pending',
              reasonCode: null,
              balanceBeforeUnits: balanceAfterReserve,
              balanceAfterUnits: balanceAfterReserve,
              timestamp: now(),
              ...(txHash !== undefined ? { txHash } : {}),
            }),
          );
        } catch {
          // Best-effort: nunca libera a reserva nem mascara a necessidade de reconciliação
        }
      }

      // 5. Envia requisição assinada; após este ponto, só libera reserva em rejeição explícita sem liquidação
      let paidRes: Response;
      try {
        paidRes = await fetchImpl(
          url,
          buildRequestInit(params.method, params.body, timeoutMs, signatureHeaders),
        );
      } catch {
        // Erro de rede/timeout após envio do pagamento é ambíguo: mantém reserva pendente para reconciliação
        await recordReconciliationPending();
        return {
          ok: false,
          feedback: { approved: false, error: 'PAYMENT_RECONCILIATION_REQUIRED' },
        };
      }

      let settledTxHash: string | undefined;
      let hasSettledConfirmation = false;
      try {
        const settle = httpClient.getPaymentSettleResponse((name) => paidRes.headers.get(name));
        hasSettledConfirmation = settle.success;
        const parsedHash = txHashSchema.safeParse(settle.transaction);
        if (parsedHash.success) {
          settledTxHash = parsedHash.data;
        }
      } catch {
        // Alguns cenários de mock podem omitir PAYMENT-RESPONSE; mantém txHash indefinido.
      }

      if (paidRes.status !== 200) {
        // Apenas rejeições 4xx explícitas sem confirmação de liquidação devolvem a reserva ao saldo
        const isConfirmedNonSettlement =
          paidRes.status >= 400 && paidRes.status < 500 && !hasSettledConfirmation;
        if (isConfirmedNonSettlement) {
          const releasedState = await options.repository.releaseReservationAtomic(
            params.taskId,
            guardDecision.amountUnits,
            now(),
          );
          await options.repository.recordDecision(
            nextDecisionId(),
            buildPaymentDecisionRecord({
              taskId: params.taskId,
              route: params.route,
              amountUnits: guardDecision.amountUnits,
              decision: 'released',
              reasonCode: null,
              balanceBeforeUnits: balanceAfterReserve,
              balanceAfterUnits: computeAvailableBalance(releasedState),
              timestamp: now(),
            }),
          );
          return {
            ok: false,
            feedback: {
              approved: false,
              error: `PAYMENT_REJECTED_HTTP_${String(paidRes.status)}`,
            },
          };
        }

        await recordReconciliationPending(settledTxHash);
        return {
          ok: false,
          feedback: { approved: false, error: 'PAYMENT_RECONCILIATION_REQUIRED' },
        };
      }

      // 6. Resposta 200: pagamento aceito/liquidado. Em erro de parse ou persistência,
      // nunca libera a reserva — mantém o valor pendente para reconciliação.
      let data: T;
      try {
        data = params.responseSchema.parse(await paidRes.json());
      } catch {
        await recordReconciliationPending(settledTxHash);
        return {
          ok: false,
          feedback: { approved: false, error: 'PAYMENT_RECONCILIATION_REQUIRED' },
        };
      }

      try {
        const confirmedState = await options.repository.confirmReservationAtomic(
          params.taskId,
          guardDecision.amountUnits,
          now(),
        );
        const balanceAfterConfirm = computeAvailableBalance(confirmedState);

        await options.repository.recordDecision(
          nextDecisionId(),
          buildPaymentDecisionRecord({
            taskId: params.taskId,
            route: params.route,
            amountUnits: guardDecision.amountUnits,
            decision: 'confirmed',
            reasonCode: null,
            balanceBeforeUnits: balanceAfterReserve,
            balanceAfterUnits: balanceAfterConfirm,
            timestamp: now(),
            ...(settledTxHash !== undefined ? { txHash: settledTxHash } : {}),
          }),
        );
      } catch {
        await recordReconciliationPending(settledTxHash);
        return {
          ok: false,
          feedback: { approved: false, error: 'PAYMENT_RECONCILIATION_REQUIRED' },
        };
      }

      return {
        ok: true,
        data,
        feedback: { approved: true },
        ...(settledTxHash !== undefined ? { txHash: settledTxHash } : {}),
      };
    },
  };
}
