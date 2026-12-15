import {
  formatUsdc,
  paymentDecisionRecordSchema,
  taskResultSummarySchema,
  taskStatusResponseSchema,
  type BudgetState,
  type PaymentDecisionRecord,
  type TaskResultSummary,
  type TaskStatus,
  type TaskStatusResponse,
} from '@agentic-shop/shared';
import {
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';

export interface StoredTaskItem {
  readonly taskId: string;
  readonly ownerSub: string | null;
  readonly task: string;
  readonly status: TaskStatus;
  readonly taskBudgetUnits: bigint;
  readonly confirmedSpentUnits: bigint;
  readonly pendingReservedUnits: bigint;
  readonly result: TaskResultSummary | null;
  readonly errorMessage: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CreateTaskParams {
  readonly taskId: string;
  readonly ownerSub?: string;
  readonly task: string;
  readonly taskBudgetUnits: bigint;
  readonly createdAt: string;
}

export type AtomicReservationResult =
  | { readonly ok: true; readonly state: BudgetState }
  | { readonly ok: false; readonly reasonCode: 'BUDGET_EXCEEDED' };

export interface BuyerRepository {
  createTask(params: CreateTaskParams): Promise<StoredTaskItem>;
  claimTaskExecution(taskId: string, startedAt: string): Promise<boolean>;
  getTaskRecord(taskId: string): Promise<StoredTaskItem | null>;
  getTaskStatus(taskId: string): Promise<TaskStatusResponse | null>;
  reserveBudgetAtomic(
    taskId: string,
    amountUnits: bigint,
    updatedAt: string,
  ): Promise<AtomicReservationResult>;
  confirmReservationAtomic(
    taskId: string,
    amountUnits: bigint,
    updatedAt: string,
  ): Promise<BudgetState>;
  releaseReservationAtomic(
    taskId: string,
    amountUnits: bigint,
    updatedAt: string,
  ): Promise<BudgetState>;
  recordDecision(decisionId: string, record: PaymentDecisionRecord): Promise<void>;
  listDecisions(taskId: string): Promise<PaymentDecisionRecord[]>;
  completeTask(taskId: string, result: TaskResultSummary, updatedAt: string): Promise<void>;
  failTask(taskId: string, errorMessage: string, updatedAt: string): Promise<void>;
}

function toSafeNumberUnits(units: bigint, label: string): number {
  if (units < 0n || units > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError(`${label} out of safe DynamoDB integer range`);
  }
  return Number(units);
}

function fromStoredUnits(value: unknown, label: string): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    return BigInt(value);
  }
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    return BigInt(value);
  }
  throw new Error(`Corrupted DynamoDB numeric attribute: ${label}`);
}

function isConditionalCheckFailed(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error as { name?: unknown }).name === 'ConditionalCheckFailedException'
  );
}

function parseStoredTaskItem(raw: Record<string, unknown>): StoredTaskItem {
  const status = raw.status;
  if (status !== 'running' && status !== 'completed' && status !== 'failed') {
    throw new Error('Corrupted task status in DynamoDB');
  }
  if (
    typeof raw.taskId !== 'string' ||
    typeof raw.task !== 'string' ||
    typeof raw.createdAt !== 'string' ||
    typeof raw.updatedAt !== 'string'
  ) {
    throw new Error('Corrupted task identity fields in DynamoDB');
  }

  const parsedResult =
    raw.result === null || raw.result === undefined
      ? null
      : taskResultSummarySchema.parse(raw.result);

  const ownerSub =
    typeof raw.ownerSub === 'string' && raw.ownerSub.trim().length > 0 ? raw.ownerSub : null;
  const errorMessage = typeof raw.errorMessage === 'string' ? raw.errorMessage : null;

  return {
    taskId: raw.taskId,
    ownerSub,
    task: raw.task,
    status,
    taskBudgetUnits: fromStoredUnits(raw.taskBudgetUnits, 'taskBudgetUnits'),
    confirmedSpentUnits: fromStoredUnits(raw.confirmedSpentUnits, 'confirmedSpentUnits'),
    pendingReservedUnits: fromStoredUnits(raw.pendingReservedUnits, 'pendingReservedUnits'),
    result: parsedResult,
    errorMessage,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  };
}

export interface DynamoRepositoryConfig {
  readonly docClient: Pick<DynamoDBDocumentClient, 'send'>;
  readonly tasksTableName: string;
  readonly paymentDecisionsTableName: string;
}

/**
 * Repositório DynamoDB para `TasksTable` e `PaymentDecisionsTable`.
 * Reservas de orçamento usam `UpdateCommand` com `ConditionExpression` atômica
 * garantindo que reservas concorrentes nunca ultrapassem o teto da tarefa.
 */
export class DynamoBuyerRepository implements BuyerRepository {
  private readonly docClient: Pick<DynamoDBDocumentClient, 'send'>;
  private readonly tasksTableName: string;
  private readonly paymentDecisionsTableName: string;

  constructor(config: DynamoRepositoryConfig) {
    this.docClient = config.docClient;
    this.tasksTableName = config.tasksTableName;
    this.paymentDecisionsTableName = config.paymentDecisionsTableName;
  }

  async createTask(params: CreateTaskParams): Promise<StoredTaskItem> {
    const budgetNum = toSafeNumberUnits(params.taskBudgetUnits, 'taskBudgetUnits');
    const normalizedOwnerSub =
      params.ownerSub !== undefined && params.ownerSub.trim().length > 0 ? params.ownerSub : null;
    await this.docClient.send(
      new PutCommand({
        TableName: this.tasksTableName,
        Item: {
          taskId: params.taskId,
          ...(normalizedOwnerSub !== null ? { ownerSub: normalizedOwnerSub } : {}),
          task: params.task,
          status: 'running',
          taskBudgetUnits: budgetNum,
          confirmedSpentUnits: 0,
          pendingReservedUnits: 0,
          availableBudgetUnits: budgetNum,
          result: null,
          errorMessage: null,
          createdAt: params.createdAt,
          updatedAt: params.createdAt,
        },
        ConditionExpression: 'attribute_not_exists(taskId)',
      }),
    );

    return {
      taskId: params.taskId,
      ownerSub: normalizedOwnerSub,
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
  }

  async claimTaskExecution(taskId: string, startedAt: string): Promise<boolean> {
    try {
      await this.docClient.send(
        new UpdateCommand({
          TableName: this.tasksTableName,
          Key: { taskId },
          UpdateExpression: 'SET executionStartedAt = :startedAt, updatedAt = :startedAt',
          ConditionExpression: '#status = :running AND attribute_not_exists(executionStartedAt)',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: {
            ':running': 'running',
            ':startedAt': startedAt,
          },
        }),
      );
      return true;
    } catch (error: unknown) {
      if (isConditionalCheckFailed(error)) {
        return false;
      }
      throw error;
    }
  }

  async getTaskRecord(taskId: string): Promise<StoredTaskItem | null> {
    const response = await this.docClient.send(
      new GetCommand({
        TableName: this.tasksTableName,
        Key: { taskId },
      }),
    );
    if (!response.Item) return null;
    return parseStoredTaskItem(response.Item);
  }

  async getTaskStatus(taskId: string): Promise<TaskStatusResponse | null> {
    const [task, decisions] = await Promise.all([
      this.getTaskRecord(taskId),
      this.listDecisions(taskId),
    ]);
    if (!task) return null;

    return taskStatusResponseSchema.parse({
      taskId: task.taskId,
      task: task.task,
      status: task.status,
      budgetUsdc: formatUsdc(task.taskBudgetUnits),
      totalSpentUsdc: formatUsdc(task.confirmedSpentUnits),
      pendingReservedUsdc: formatUsdc(task.pendingReservedUnits),
      result: task.result,
      decisions,
      errorMessage: task.errorMessage,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
    });
  }

  async reserveBudgetAtomic(
    taskId: string,
    amountUnits: bigint,
    updatedAt: string,
  ): Promise<AtomicReservationResult> {
    const amountNum = toSafeNumberUnits(amountUnits, 'amountUnits');
    if (amountNum <= 0) {
      return { ok: false, reasonCode: 'BUDGET_EXCEEDED' };
    }

    try {
      const response = await this.docClient.send(
        new UpdateCommand({
          TableName: this.tasksTableName,
          Key: { taskId },
          UpdateExpression:
            'SET pendingReservedUnits = pendingReservedUnits + :amount, availableBudgetUnits = availableBudgetUnits - :amount, updatedAt = :updatedAt',
          ConditionExpression: '#status = :running AND availableBudgetUnits >= :amount',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: {
            ':amount': amountNum,
            ':running': 'running',
            ':updatedAt': updatedAt,
          },
          ReturnValues: 'ALL_NEW',
        }),
      );

      if (!response.Attributes) {
        throw new Error('DynamoDB UpdateCommand did not return updated task attributes');
      }
      const updated = parseStoredTaskItem(response.Attributes);
      return {
        ok: true,
        state: {
          taskBudgetUnits: updated.taskBudgetUnits,
          confirmedSpentUnits: updated.confirmedSpentUnits,
          pendingReservedUnits: updated.pendingReservedUnits,
        },
      };
    } catch (error: unknown) {
      if (isConditionalCheckFailed(error)) {
        return { ok: false, reasonCode: 'BUDGET_EXCEEDED' };
      }
      throw error;
    }
  }

  async confirmReservationAtomic(
    taskId: string,
    amountUnits: bigint,
    updatedAt: string,
  ): Promise<BudgetState> {
    const amountNum = toSafeNumberUnits(amountUnits, 'amountUnits');
    const response = await this.docClient.send(
      new UpdateCommand({
        TableName: this.tasksTableName,
        Key: { taskId },
        UpdateExpression:
          'SET pendingReservedUnits = pendingReservedUnits - :amount, confirmedSpentUnits = confirmedSpentUnits + :amount, updatedAt = :updatedAt',
        ConditionExpression: 'pendingReservedUnits >= :amount',
        ExpressionAttributeValues: {
          ':amount': amountNum,
          ':updatedAt': updatedAt,
        },
        ReturnValues: 'ALL_NEW',
      }),
    );

    if (!response.Attributes) {
      throw new Error('DynamoDB confirmReservation did not return updated task attributes');
    }
    const updated = parseStoredTaskItem(response.Attributes);
    return {
      taskBudgetUnits: updated.taskBudgetUnits,
      confirmedSpentUnits: updated.confirmedSpentUnits,
      pendingReservedUnits: updated.pendingReservedUnits,
    };
  }

  async releaseReservationAtomic(
    taskId: string,
    amountUnits: bigint,
    updatedAt: string,
  ): Promise<BudgetState> {
    const amountNum = toSafeNumberUnits(amountUnits, 'amountUnits');
    const response = await this.docClient.send(
      new UpdateCommand({
        TableName: this.tasksTableName,
        Key: { taskId },
        UpdateExpression:
          'SET pendingReservedUnits = pendingReservedUnits - :amount, availableBudgetUnits = availableBudgetUnits + :amount, updatedAt = :updatedAt',
        ConditionExpression: 'pendingReservedUnits >= :amount',
        ExpressionAttributeValues: {
          ':amount': amountNum,
          ':updatedAt': updatedAt,
        },
        ReturnValues: 'ALL_NEW',
      }),
    );

    if (!response.Attributes) {
      throw new Error('DynamoDB releaseReservation did not return updated task attributes');
    }
    const updated = parseStoredTaskItem(response.Attributes);
    return {
      taskBudgetUnits: updated.taskBudgetUnits,
      confirmedSpentUnits: updated.confirmedSpentUnits,
      pendingReservedUnits: updated.pendingReservedUnits,
    };
  }

  async recordDecision(decisionId: string, record: PaymentDecisionRecord): Promise<void> {
    const validated = paymentDecisionRecordSchema.parse(record);
    await this.docClient.send(
      new PutCommand({
        TableName: this.paymentDecisionsTableName,
        Item: {
          decisionId,
          ...validated,
        },
      }),
    );
  }

  async listDecisions(taskId: string): Promise<PaymentDecisionRecord[]> {
    const response = await this.docClient.send(
      new QueryCommand({
        TableName: this.paymentDecisionsTableName,
        KeyConditionExpression: 'taskId = :taskId',
        ExpressionAttributeValues: { ':taskId': taskId },
        ScanIndexForward: true,
      }),
    );

    return (response.Items ?? []).map((item) => {
      const rest: Record<string, unknown> = { ...item };
      delete rest.decisionId;
      return paymentDecisionRecordSchema.parse(rest);
    });
  }

  async completeTask(taskId: string, result: TaskResultSummary, updatedAt: string): Promise<void> {
    const validatedResult = taskResultSummarySchema.parse(result);
    await this.docClient.send(
      new UpdateCommand({
        TableName: this.tasksTableName,
        Key: { taskId },
        UpdateExpression:
          'SET #status = :completed, #result = :result, errorMessage = :nullVal, updatedAt = :updatedAt',
        ConditionExpression: 'attribute_exists(taskId)',
        ExpressionAttributeNames: { '#status': 'status', '#result': 'result' },
        ExpressionAttributeValues: {
          ':completed': 'completed',
          ':result': validatedResult,
          ':nullVal': null,
          ':updatedAt': updatedAt,
        },
      }),
    );
  }

  async failTask(taskId: string, errorMessage: string, updatedAt: string): Promise<void> {
    await this.docClient.send(
      new UpdateCommand({
        TableName: this.tasksTableName,
        Key: { taskId },
        UpdateExpression:
          'SET #status = :failed, errorMessage = :errorMessage, updatedAt = :updatedAt',
        ConditionExpression: 'attribute_exists(taskId)',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: {
          ':failed': 'failed',
          ':errorMessage': errorMessage.slice(0, 500),
          ':updatedAt': updatedAt,
        },
      }),
    );
  }
}
