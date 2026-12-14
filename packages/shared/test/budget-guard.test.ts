import { describe, expect, it } from 'vitest';
import {
  buildPaymentDecisionRecord,
  computeAvailableBalance,
  confirmReservation,
  evaluatePaymentGuard,
  releaseReservation,
  toAgentPaymentFeedback,
  validateTaskBudget,
  type BudgetState,
  type PaymentGuardPolicy,
} from '../src/budget-guard.js';
import { parseUsdc } from '../src/money.js';
import {
  BASE_SEPOLIA_NETWORK,
  BASE_SEPOLIA_USDC_ASSET,
  type PaymentRequirement,
} from '../src/schemas.js';

const EXPECTED_PAY_TO = '0x1111111111111111111111111111111111111111';
const OTHER_PAY_TO = '0x2222222222222222222222222222222222222222';
const OTHER_ASSET = '0x3333333333333333333333333333333333333333';
const MAX_GLOBAL_BUDGET = parseUsdc('0.10');
const TEST_TIMESTAMP = '2026-04-01T12:00:00Z';

function makePolicy(overrides: Partial<PaymentGuardPolicy> = {}): PaymentGuardPolicy {
  return {
    expectedPayTo: EXPECTED_PAY_TO,
    maxGlobalBudgetUnits: MAX_GLOBAL_BUDGET,
    ...overrides,
  };
}

function makeRequirement(overrides: Partial<PaymentRequirement> = {}): PaymentRequirement {
  return {
    scheme: 'exact',
    network: BASE_SEPOLIA_NETWORK,
    amount: '30000',
    asset: BASE_SEPOLIA_USDC_ASSET,
    payTo: EXPECTED_PAY_TO,
    maxTimeoutSeconds: 60,
    ...overrides,
  };
}

function makeState(budgetUsdc: string, spentUsdc = '0', reservedUsdc = '0'): BudgetState {
  return {
    taskBudgetUnits: parseUsdc(budgetUsdc),
    confirmedSpentUnits: parseUsdc(spentUsdc),
    pendingReservedUnits: parseUsdc(reservedUsdc),
  };
}

describe('validateTaskBudget', () => {
  it('accepts 0 and budgets up to maxGlobalBudgetUnits', () => {
    expect(validateTaskBudget(0n, MAX_GLOBAL_BUDGET)).toEqual({
      ok: true,
      effectiveBudgetUnits: 0n,
    });
    expect(validateTaskBudget(parseUsdc('0.05'), MAX_GLOBAL_BUDGET)).toEqual({
      ok: true,
      effectiveBudgetUnits: 50_000n,
    });
    expect(validateTaskBudget(MAX_GLOBAL_BUDGET, MAX_GLOBAL_BUDGET)).toEqual({
      ok: true,
      effectiveBudgetUnits: MAX_GLOBAL_BUDGET,
    });
  });

  it('rejects negative budget and budget above server global max', () => {
    expect(validateTaskBudget(-1n, MAX_GLOBAL_BUDGET)).toEqual({
      ok: false,
      reasonCode: 'BUDGET_EXCEEDED',
    });
    expect(validateTaskBudget(parseUsdc('0.11'), MAX_GLOBAL_BUDGET)).toEqual({
      ok: false,
      reasonCode: 'BUDGET_EXCEEDED',
    });
  });

  it('throws if maxGlobalBudgetUnits is negative', () => {
    expect(() => validateTaskBudget(0n, -1n)).toThrow(RangeError);
  });
});

describe('computeAvailableBalance', () => {
  it('computes budget minus confirmed spent minus pending reserved', () => {
    expect(computeAvailableBalance(makeState('0.05', '0.02', '0.01'))).toBe(20_000n);
    expect(computeAvailableBalance(makeState('0'))).toBe(0n);
    expect(computeAvailableBalance(makeState('0.03', '0.03', '0.01'))).toBe(0n);
  });

  it('rejects negative confirmed or reserved counters', () => {
    expect(() =>
      computeAvailableBalance({
        taskBudgetUnits: 50_000n,
        confirmedSpentUnits: -1n,
        pendingReservedUnits: 0n,
      }),
    ).toThrow(RangeError);
    expect(() =>
      computeAvailableBalance({
        taskBudgetUnits: 50_000n,
        confirmedSpentUnits: 0n,
        pendingReservedUnits: -1n,
      }),
    ).toThrow(RangeError);
  });
});

describe('evaluatePaymentGuard', () => {
  it('approves valid Base Sepolia 402 requirement and creates reservation (case-insensitive addresses)', () => {
    const decision = evaluatePaymentGuard(
      makePolicy({ expectedAmountUnits: parseUsdc('0.03') }),
      makeState('0.05'),
      makeRequirement({
        asset: BASE_SEPOLIA_USDC_ASSET.toLowerCase(),
        payTo: EXPECTED_PAY_TO.toUpperCase().replace('0X', '0x'),
      }),
    );

    expect(decision.decision).toBe('approved');
    if (decision.decision === 'approved') {
      expect(decision.reasonCode).toBeNull();
      expect(decision.amountUnits).toBe(30_000n);
      expect(decision.balanceBeforeUnits).toBe(50_000n);
      expect(decision.balanceAfterUnits).toBe(20_000n);
      expect(decision.nextState.pendingReservedUnits).toBe(30_000n);
      expect(decision.nextState.confirmedSpentUnits).toBe(0n);
    }
  });

  it('blocks wrong network (e.g. Base Mainnet) with NETWORK_MISMATCH', () => {
    const decision = evaluatePaymentGuard(
      makePolicy(),
      makeState('0.05'),
      makeRequirement({ network: 'eip155:8453' }),
    );
    expect(decision).toMatchObject({ decision: 'blocked', reasonCode: 'NETWORK_MISMATCH' });
  });

  it('blocks wrong asset with ASSET_MISMATCH', () => {
    const decision = evaluatePaymentGuard(
      makePolicy(),
      makeState('0.05'),
      makeRequirement({ asset: OTHER_ASSET }),
    );
    expect(decision).toMatchObject({ decision: 'blocked', reasonCode: 'ASSET_MISMATCH' });
  });

  it('blocks wrong recipient with PAYEE_MISMATCH', () => {
    const decision = evaluatePaymentGuard(
      makePolicy(),
      makeState('0.05'),
      makeRequirement({ payTo: OTHER_PAY_TO }),
    );
    expect(decision).toMatchObject({ decision: 'blocked', reasonCode: 'PAYEE_MISMATCH' });
  });

  it('blocks amount mismatch, zero amount, or unparseable amount with AMOUNT_MISMATCH', () => {
    expect(
      evaluatePaymentGuard(
        makePolicy({ expectedAmountUnits: parseUsdc('0.02') }),
        makeState('0.05'),
        makeRequirement({ amount: '30000' }),
      ),
    ).toMatchObject({ decision: 'blocked', reasonCode: 'AMOUNT_MISMATCH' });

    expect(
      evaluatePaymentGuard(makePolicy(), makeState('0.05'), makeRequirement({ amount: '0' })),
    ).toMatchObject({ decision: 'blocked', reasonCode: 'AMOUNT_MISMATCH' });

    expect(
      evaluatePaymentGuard(makePolicy(), makeState('0.05'), makeRequirement({ amount: 'invalid' })),
    ).toMatchObject({ decision: 'blocked', reasonCode: 'AMOUNT_MISMATCH' });
  });

  it('blocks when budget is 0 or exceeds global server max', () => {
    expect(
      evaluatePaymentGuard(makePolicy(), makeState('0'), makeRequirement({ amount: '10000' })),
    ).toMatchObject({ decision: 'blocked', reasonCode: 'BUDGET_EXCEEDED' });

    expect(
      evaluatePaymentGuard(
        makePolicy({ maxGlobalBudgetUnits: parseUsdc('0.05') }),
        makeState('0.08'),
        makeRequirement({ amount: '10000' }),
      ),
    ).toMatchObject({ decision: 'blocked', reasonCode: 'BUDGET_EXCEEDED' });
  });

  it('enforces concurrent reservations atomically without overspending', () => {
    const first = evaluatePaymentGuard(
      makePolicy(),
      makeState('0.05'),
      makeRequirement({ amount: '30000' }),
    );
    expect(first.decision).toBe('approved');
    if (first.decision !== 'approved') return;

    // Segunda compra concorrente de 0.03 enquanto 0.03 já está reservado -> bloqueia.
    const conflicting = evaluatePaymentGuard(
      makePolicy(),
      first.nextState,
      makeRequirement({ amount: '30000' }),
    );
    expect(conflicting).toMatchObject({
      decision: 'blocked',
      reasonCode: 'BUDGET_EXCEEDED',
      balanceBeforeUnits: 20_000n,
      balanceAfterUnits: 20_000n,
    });

    // Compra concorrente de 0.02 cabe exatamente no saldo restante de 0.02.
    const second = evaluatePaymentGuard(
      makePolicy(),
      first.nextState,
      makeRequirement({ amount: '20000' }),
    );
    expect(second.decision).toBe('approved');
    if (second.decision !== 'approved') return;
    expect(second.balanceAfterUnits).toBe(0n);
    expect(second.nextState.pendingReservedUnits).toBe(50_000n);
  });

  it('reproduces scenario B: budget 0.05 allows 0.03 + 0.02, while 0.03 blocks 0.02', () => {
    // Teto 0.05
    const step1 = evaluatePaymentGuard(
      makePolicy({ expectedAmountUnits: parseUsdc('0.03') }),
      makeState('0.05'),
      makeRequirement({ amount: '30000' }),
    );
    expect(step1.decision).toBe('approved');
    if (step1.decision !== 'approved') return;

    const afterStep1 = confirmReservation(step1.nextState, 30_000n);
    const step2 = evaluatePaymentGuard(
      makePolicy({ expectedAmountUnits: parseUsdc('0.02') }),
      afterStep1,
      makeRequirement({ amount: '20000' }),
    );
    expect(step2.decision).toBe('approved');

    // Teto 0.03: primeira compra consome o teto inteiro; segunda (0.02) é bloqueada.
    const tightStep1 = evaluatePaymentGuard(
      makePolicy({ expectedAmountUnits: parseUsdc('0.03') }),
      makeState('0.03'),
      makeRequirement({ amount: '30000' }),
    );
    expect(tightStep1.decision).toBe('approved');
    if (tightStep1.decision !== 'approved') return;

    const afterTightStep1 = confirmReservation(tightStep1.nextState, 30_000n);
    const tightStep2 = evaluatePaymentGuard(
      makePolicy({ expectedAmountUnits: parseUsdc('0.02') }),
      afterTightStep1,
      makeRequirement({ amount: '20000' }),
    );
    expect(tightStep2).toMatchObject({
      decision: 'blocked',
      reasonCode: 'BUDGET_EXCEEDED',
      balanceBeforeUnits: 0n,
      balanceAfterUnits: 0n,
    });
  });
});

describe('reservation lifecycle, agent feedback and audit record', () => {
  it('confirms or releases pending reservations and prevents underflow', () => {
    const reserved = makeState('0.05', '0', '0.03');

    const confirmed = confirmReservation(reserved, 30_000n);
    expect(confirmed).toEqual({
      taskBudgetUnits: 50_000n,
      confirmedSpentUnits: 30_000n,
      pendingReservedUnits: 0n,
    });

    const released = releaseReservation(reserved, 30_000n);
    expect(released).toEqual({
      taskBudgetUnits: 50_000n,
      confirmedSpentUnits: 0n,
      pendingReservedUnits: 0n,
    });
    expect(computeAvailableBalance(released)).toBe(50_000n);

    expect(() => confirmReservation(reserved, 40_000n)).toThrow(RangeError);
    expect(() => releaseReservation(reserved, 40_000n)).toThrow(RangeError);
  });

  it('never leaks budget or remaining balance in agent feedback', () => {
    const approved = evaluatePaymentGuard(
      makePolicy(),
      makeState('0.05'),
      makeRequirement({ amount: '10000' }),
    );
    const blocked = evaluatePaymentGuard(
      makePolicy(),
      makeState('0.01'),
      makeRequirement({ amount: '30000' }),
    );

    const approvedFeedback = toAgentPaymentFeedback(approved);
    const blockedFeedback = toAgentPaymentFeedback(blocked);

    expect(Object.keys(approvedFeedback)).toEqual(['approved']);
    expect(approvedFeedback).toEqual({ approved: true });
    expect(Object.keys(blockedFeedback).sort()).toEqual(['approved', 'reasonCode']);
    expect(blockedFeedback).toEqual({ approved: false, reasonCode: 'BUDGET_EXCEEDED' });
  });

  it('builds structured decision records with and without txHash', () => {
    const txHash = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const confirmedRecord = buildPaymentDecisionRecord({
      taskId: 'task-1',
      route: '/loja/cupons/aplicaveis',
      amountUnits: 30_000n,
      decision: 'confirmed',
      reasonCode: null,
      balanceBeforeUnits: 50_000n,
      balanceAfterUnits: 20_000n,
      timestamp: TEST_TIMESTAMP,
      txHash,
    });
    expect(confirmedRecord.txHash).toBe(txHash);
    expect(confirmedRecord.amountUsdc).toBe('0.03');

    const blockedRecord = buildPaymentDecisionRecord({
      taskId: 'task-1',
      route: '/entregas/cotacoes',
      amountUnits: 20_000n,
      decision: 'blocked',
      reasonCode: 'BUDGET_EXCEEDED',
      balanceBeforeUnits: 0n,
      balanceAfterUnits: 0n,
      timestamp: TEST_TIMESTAMP,
    });
    expect(blockedRecord.txHash).toBeUndefined();
    expect(blockedRecord.reasonCode).toBe('BUDGET_EXCEEDED');
  });
});
