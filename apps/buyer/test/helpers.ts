import {
  computeAvailableBalance,
  confirmReservation,
  formatUsdc,
  paymentDecisionRecordSchema,
  releaseReservation,
  taskResultSummarySchema,
  taskStatusResponseSchema,
  type BudgetState,
  type PaymentDecisionRecord,
  type TaskResultSummary,
  type TaskStatusResponse,
} from '@agentic-shop/shared';
import type {
  AtomicReservationResult,
  BuyerRepository,
  CreateTaskParams,
  StoredTaskItem,
} from '../src/repository.js';

/**
 * Repositório in-memory determinístico apenas para testes de integração de buyer/agent/api.
 * O repositório DynamoDB real (`DynamoBuyerRepository`) é testado em `repository.test.ts`.
 */
export class InMemoryBuyerRepository implements BuyerRepository {
  private readonly tasks = new Map<string, StoredTaskItem>();
  private readonly decisions = new Map<string, PaymentDecisionRecord[]>();
  private readonly claimedTasks = new Set<string>();

  createTask(params: CreateTaskParams): Promise<StoredTaskItem> {
    if (this.tasks.has(params.taskId)) {
      return Promise.reject(new Error(`Task already exists: ${params.taskId}`));
    }
    const item: StoredTaskItem = {
      taskId: params.taskId,
      ownerSub:
        params.ownerSub !== undefined && params.ownerSub.trim().length > 0 ? params.ownerSub : null,
      task: params.task,
      status: 'running',
      taskBudgetUnits: params.taskBudgetUnits,
      confirmedSpentUnits: 0n,
      pendingReservedUnits: 0n,
      result: null,
      errorMessage: null,
      createdAt: params.createdAt,
      updatedAt: params.createdAt,
    };
    this.tasks.set(params.taskId, item);
    this.decisions.set(params.taskId, []);
    return Promise.resolve(item);
  }

  claimTaskExecution(taskId: string, startedAt: string): Promise<boolean> {
    const task = this.tasks.get(taskId);
    if (task?.status !== 'running' || this.claimedTasks.has(taskId)) {
      return Promise.resolve(false);
    }
    this.claimedTasks.add(taskId);
    this.tasks.set(taskId, { ...task, updatedAt: startedAt });
    return Promise.resolve(true);
  }

  getTaskRecord(taskId: string): Promise<StoredTaskItem | null> {
    return Promise.resolve(this.tasks.get(taskId) ?? null);
  }

  getTaskStatus(taskId: string): Promise<TaskStatusResponse | null> {
    const task = this.tasks.get(taskId);
    if (!task) return Promise.resolve(null);
    return Promise.resolve(
      taskStatusResponseSchema.parse({
        taskId: task.taskId,
        task: task.task,
        status: task.status,
        budgetUsdc: formatUsdc(task.taskBudgetUnits),
        totalSpentUsdc: formatUsdc(task.confirmedSpentUnits),
        pendingReservedUsdc: formatUsdc(task.pendingReservedUnits),
        result: task.result,
        decisions: [...(this.decisions.get(taskId) ?? [])],
        errorMessage: task.errorMessage,
        createdAt: task.createdAt,
        updatedAt: task.updatedAt,
      }),
    );
  }

  reserveBudgetAtomic(
    taskId: string,
    amountUnits: bigint,
    updatedAt: string,
  ): Promise<AtomicReservationResult> {
    const task = this.tasks.get(taskId);
    if (task?.status !== 'running') {
      return Promise.resolve({ ok: false, reasonCode: 'BUDGET_EXCEEDED' });
    }
    const available = computeAvailableBalance(task);
    if (amountUnits <= 0n || amountUnits > available) {
      return Promise.resolve({ ok: false, reasonCode: 'BUDGET_EXCEEDED' });
    }
    const updated: StoredTaskItem = {
      ...task,
      pendingReservedUnits: task.pendingReservedUnits + amountUnits,
      updatedAt,
    };
    this.tasks.set(taskId, updated);
    return Promise.resolve({
      ok: true,
      state: {
        taskBudgetUnits: updated.taskBudgetUnits,
        confirmedSpentUnits: updated.confirmedSpentUnits,
        pendingReservedUnits: updated.pendingReservedUnits,
      },
    });
  }

  confirmReservationAtomic(
    taskId: string,
    amountUnits: bigint,
    updatedAt: string,
  ): Promise<BudgetState> {
    const task = this.tasks.get(taskId);
    if (!task) return Promise.reject(new Error(`Task not found: ${taskId}`));
    const nextState = confirmReservation(task, amountUnits);
    this.tasks.set(taskId, {
      ...task,
      confirmedSpentUnits: nextState.confirmedSpentUnits,
      pendingReservedUnits: nextState.pendingReservedUnits,
      updatedAt,
    });
    return Promise.resolve(nextState);
  }

  releaseReservationAtomic(
    taskId: string,
    amountUnits: bigint,
    updatedAt: string,
  ): Promise<BudgetState> {
    const task = this.tasks.get(taskId);
    if (!task) return Promise.reject(new Error(`Task not found: ${taskId}`));
    const nextState = releaseReservation(task, amountUnits);
    this.tasks.set(taskId, {
      ...task,
      confirmedSpentUnits: nextState.confirmedSpentUnits,
      pendingReservedUnits: nextState.pendingReservedUnits,
      updatedAt,
    });
    return Promise.resolve(nextState);
  }

  recordDecision(_decisionId: string, record: PaymentDecisionRecord): Promise<void> {
    const validated = paymentDecisionRecordSchema.parse(record);
    const list = this.decisions.get(validated.taskId) ?? [];
    list.push(validated);
    this.decisions.set(validated.taskId, list);
    return Promise.resolve();
  }

  listDecisions(taskId: string): Promise<PaymentDecisionRecord[]> {
    return Promise.resolve([...(this.decisions.get(taskId) ?? [])]);
  }

  completeTask(taskId: string, result: TaskResultSummary, updatedAt: string): Promise<void> {
    const task = this.tasks.get(taskId);
    if (!task) return Promise.reject(new Error(`Task not found: ${taskId}`));
    this.tasks.set(taskId, {
      ...task,
      status: 'completed',
      result: taskResultSummarySchema.parse(result),
      errorMessage: null,
      updatedAt,
    });
    return Promise.resolve();
  }

  failTask(taskId: string, errorMessage: string, updatedAt: string): Promise<void> {
    const task = this.tasks.get(taskId);
    if (!task) return Promise.reject(new Error(`Task not found: ${taskId}`));
    this.tasks.set(taskId, {
      ...task,
      status: 'failed',
      errorMessage,
      updatedAt,
    });
    return Promise.resolve();
  }
}
