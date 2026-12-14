import { formatUsdc, parseUsdcAtomic } from './money.js';
import {
  BASE_SEPOLIA_NETWORK,
  BASE_SEPOLIA_USDC_ASSET,
  paymentDecisionRecordSchema,
  type PaidRoutePath,
  type PaymentDecisionOutcome,
  type PaymentDecisionRecord,
  type PaymentErrorCode,
  type PaymentRequirement,
} from './schemas.js';

export interface BudgetState {
  readonly taskBudgetUnits: bigint;
  readonly confirmedSpentUnits: bigint;
  readonly pendingReservedUnits: bigint;
}

export interface PaymentGuardPolicy {
  /** Rede permitida; padrão Base Sepolia (`eip155:84532`). */
  readonly expectedNetwork?: string;
  /** Contrato USDC permitido; padrão Circle USDC da Base Sepolia. */
  readonly expectedAsset?: string;
  /** Endereço recebedor esperado para a rota sendo consultada. */
  readonly expectedPayTo: string;
  /** Preço esperado da rota em unidades mínimas USDC (opcional). */
  readonly expectedAmountUnits?: bigint;
  /** Teto máximo global configurado no servidor (nenhuma tarefa pode exceder). */
  readonly maxGlobalBudgetUnits: bigint;
}

export interface BudgetValidationOk {
  readonly ok: true;
  readonly effectiveBudgetUnits: bigint;
}

export interface BudgetValidationError {
  readonly ok: false;
  readonly reasonCode: 'BUDGET_EXCEEDED';
}

export type BudgetValidationResult = BudgetValidationOk | BudgetValidationError;

export interface ApprovedPaymentDecision {
  readonly decision: 'approved';
  readonly reasonCode: null;
  readonly amountUnits: bigint;
  readonly balanceBeforeUnits: bigint;
  readonly balanceAfterUnits: bigint;
  readonly nextState: BudgetState;
}

export interface BlockedPaymentDecision {
  readonly decision: 'blocked';
  readonly reasonCode: PaymentErrorCode;
  readonly amountUnits: bigint;
  readonly balanceBeforeUnits: bigint;
  readonly balanceAfterUnits: bigint;
}

export type PaymentGuardDecision = ApprovedPaymentDecision | BlockedPaymentDecision;

/**
 * Feedback mínimo retornado ao modelo/LLM: nunca expõe o valor do teto nem o saldo.
 * Garante conformidade estrutural com a regra 6 do AGENTS.md.
 */
export type AgentPaymentFeedback =
  { readonly approved: true } | { readonly approved: false; readonly reasonCode: PaymentErrorCode };

function normalizeAddress(address: string): string {
  return address.trim().toLowerCase();
}

function assertNonNegative(value: bigint, label: string): void {
  if (value < 0n) {
    throw new RangeError(`${label} cannot be negative`);
  }
}

/**
 * Valida se o teto de tarefa definido no backend respeita o intervalo [0, maxGlobalBudgetUnits].
 * `0n` é válido e desativa compras.
 */
export function validateTaskBudget(
  taskBudgetUnits: bigint,
  maxGlobalBudgetUnits: bigint,
): BudgetValidationResult {
  assertNonNegative(maxGlobalBudgetUnits, 'maxGlobalBudgetUnits');
  if (taskBudgetUnits < 0n || taskBudgetUnits > maxGlobalBudgetUnits) {
    return { ok: false, reasonCode: 'BUDGET_EXCEEDED' };
  }
  return { ok: true, effectiveBudgetUnits: taskBudgetUnits };
}

/**
 * Saldo disponível = teto − gastos confirmados − reservas pendentes (nunca negativo).
 */
export function computeAvailableBalance(state: BudgetState): bigint {
  assertNonNegative(state.confirmedSpentUnits, 'confirmedSpentUnits');
  assertNonNegative(state.pendingReservedUnits, 'pendingReservedUnits');
  if (state.taskBudgetUnits <= 0n) {
    return 0n;
  }
  const available = state.taskBudgetUnits - state.confirmedSpentUnits - state.pendingReservedUnits;
  return available > 0n ? available : 0n;
}

/**
 * Guarda de orçamento pura e determinística (sem rede, sem relógio, sem I/O).
 * Deve ser executada ANTES de qualquer assinatura no KMS.
 */
export function evaluatePaymentGuard(
  policy: PaymentGuardPolicy,
  state: BudgetState,
  requirement: PaymentRequirement,
): PaymentGuardDecision {
  const expectedNetwork = policy.expectedNetwork ?? BASE_SEPOLIA_NETWORK;
  const expectedAsset = policy.expectedAsset ?? BASE_SEPOLIA_USDC_ASSET;

  assertNonNegative(policy.maxGlobalBudgetUnits, 'maxGlobalBudgetUnits');
  const balanceBeforeUnits = computeAvailableBalance(state);

  let amountUnits: bigint;
  try {
    amountUnits = parseUsdcAtomic(requirement.amount);
  } catch {
    return {
      decision: 'blocked',
      reasonCode: 'AMOUNT_MISMATCH',
      amountUnits: 0n,
      balanceBeforeUnits,
      balanceAfterUnits: balanceBeforeUnits,
    };
  }

  if (requirement.network !== expectedNetwork) {
    return {
      decision: 'blocked',
      reasonCode: 'NETWORK_MISMATCH',
      amountUnits,
      balanceBeforeUnits,
      balanceAfterUnits: balanceBeforeUnits,
    };
  }

  if (normalizeAddress(requirement.asset) !== normalizeAddress(expectedAsset)) {
    return {
      decision: 'blocked',
      reasonCode: 'ASSET_MISMATCH',
      amountUnits,
      balanceBeforeUnits,
      balanceAfterUnits: balanceBeforeUnits,
    };
  }

  if (normalizeAddress(requirement.payTo) !== normalizeAddress(policy.expectedPayTo)) {
    return {
      decision: 'blocked',
      reasonCode: 'PAYEE_MISMATCH',
      amountUnits,
      balanceBeforeUnits,
      balanceAfterUnits: balanceBeforeUnits,
    };
  }

  if (amountUnits <= 0n) {
    return {
      decision: 'blocked',
      reasonCode: 'AMOUNT_MISMATCH',
      amountUnits,
      balanceBeforeUnits,
      balanceAfterUnits: balanceBeforeUnits,
    };
  }

  if (policy.expectedAmountUnits !== undefined && amountUnits !== policy.expectedAmountUnits) {
    return {
      decision: 'blocked',
      reasonCode: 'AMOUNT_MISMATCH',
      amountUnits,
      balanceBeforeUnits,
      balanceAfterUnits: balanceBeforeUnits,
    };
  }

  const budgetCheck = validateTaskBudget(state.taskBudgetUnits, policy.maxGlobalBudgetUnits);
  if (!budgetCheck.ok || state.taskBudgetUnits === 0n || amountUnits > balanceBeforeUnits) {
    return {
      decision: 'blocked',
      reasonCode: 'BUDGET_EXCEEDED',
      amountUnits,
      balanceBeforeUnits,
      balanceAfterUnits: balanceBeforeUnits,
    };
  }

  const nextState: BudgetState = {
    taskBudgetUnits: state.taskBudgetUnits,
    confirmedSpentUnits: state.confirmedSpentUnits,
    pendingReservedUnits: state.pendingReservedUnits + amountUnits,
  };

  return {
    decision: 'approved',
    reasonCode: null,
    amountUnits,
    balanceBeforeUnits,
    balanceAfterUnits: balanceBeforeUnits - amountUnits,
    nextState,
  };
}

/** Converte uma reserva pendente em gasto confirmado após liquidação bem-sucedida. */
export function confirmReservation(state: BudgetState, amountUnits: bigint): BudgetState {
  assertNonNegative(amountUnits, 'amountUnits');
  assertNonNegative(state.confirmedSpentUnits, 'confirmedSpentUnits');
  assertNonNegative(state.pendingReservedUnits, 'pendingReservedUnits');
  if (amountUnits > state.pendingReservedUnits) {
    throw new RangeError('Cannot confirm more than pending reserved units');
  }
  return {
    taskBudgetUnits: state.taskBudgetUnits,
    confirmedSpentUnits: state.confirmedSpentUnits + amountUnits,
    pendingReservedUnits: state.pendingReservedUnits - amountUnits,
  };
}

/** Libera uma reserva pendente quando o pagamento falha ou é abortado. */
export function releaseReservation(state: BudgetState, amountUnits: bigint): BudgetState {
  assertNonNegative(amountUnits, 'amountUnits');
  assertNonNegative(state.confirmedSpentUnits, 'confirmedSpentUnits');
  assertNonNegative(state.pendingReservedUnits, 'pendingReservedUnits');
  if (amountUnits > state.pendingReservedUnits) {
    throw new RangeError('Cannot release more than pending reserved units');
  }
  return {
    taskBudgetUnits: state.taskBudgetUnits,
    confirmedSpentUnits: state.confirmedSpentUnits,
    pendingReservedUnits: state.pendingReservedUnits - amountUnits,
  };
}

/** Projeta a decisão para o formato seguro que a ferramenta devolve ao modelo. */
export function toAgentPaymentFeedback(decision: PaymentGuardDecision): AgentPaymentFeedback {
  if (decision.decision === 'approved') {
    return { approved: true };
  }
  return { approved: false, reasonCode: decision.reasonCode };
}

export interface BuildDecisionRecordParams {
  readonly taskId: string;
  readonly route: PaidRoutePath;
  readonly amountUnits: bigint;
  readonly decision: PaymentDecisionOutcome;
  readonly reasonCode: PaymentErrorCode | null;
  readonly balanceBeforeUnits: bigint;
  readonly balanceAfterUnits: bigint;
  readonly timestamp: string;
  readonly txHash?: string;
}

/** Monta e valida um registro estruturado de auditoria (sem relógio interno nem dados sensíveis). */
export function buildPaymentDecisionRecord(
  params: BuildDecisionRecordParams,
): PaymentDecisionRecord {
  const payload = {
    taskId: params.taskId,
    route: params.route,
    amountUsdc: formatUsdc(params.amountUnits),
    decision: params.decision,
    reasonCode: params.reasonCode,
    balanceBeforeUsdc: formatUsdc(params.balanceBeforeUnits),
    balanceAfterUsdc: formatUsdc(params.balanceAfterUnits),
    timestamp: params.timestamp,
    ...(params.txHash !== undefined ? { txHash: params.txHash } : {}),
  };
  return paymentDecisionRecordSchema.parse(payload);
}
