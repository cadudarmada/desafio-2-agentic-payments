import {
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';
import { describe, expect, it, vi } from 'vitest';
import { DynamoBuyerRepository } from '../src/repository.js';

const NOW = '2026-04-01T12:00:00Z';

describe('DynamoBuyerRepository', () => {
  it('creates tasks, retrieves status with decisions, completes and fails tasks', async () => {
    const storedTask = {
      taskId: 'task-1',
      ownerSub: 'sub-user-1',
      task: 'Onde o fone sai mais barato?',
      status: 'running',
      taskBudgetUnits: 50_000,
      confirmedSpentUnits: 30_000,
      pendingReservedUnits: 0,
      availableBudgetUnits: 20_000,
      result: null,
      errorMessage: null,
      createdAt: NOW,
      updatedAt: NOW,
    };

    const storedDecision = {
      decisionId: 'd-1',
      taskId: 'task-1',
      route: '/loja/cupons/aplicaveis',
      amountUsdc: '0.03',
      decision: 'confirmed',
      reasonCode: null,
      balanceBeforeUsdc: '0.05',
      balanceAfterUsdc: '0.02',
      txHash: '0x' + 'a'.repeat(64),
      timestamp: NOW,
    };

    const sendMock = vi.fn((command: unknown) => {
      if (command instanceof PutCommand) {
        return Promise.resolve({});
      }
      if (command instanceof GetCommand) {
        if (command.input.Key?.taskId === 'missing') {
          return Promise.resolve({ Item: undefined });
        }
        return Promise.resolve({ Item: storedTask });
      }
      if (command instanceof QueryCommand) {
        return Promise.resolve({ Items: [storedDecision] });
      }
      if (command instanceof UpdateCommand) {
        return Promise.resolve({});
      }
      return Promise.reject(new Error('Unexpected command'));
    });

    const repo = new DynamoBuyerRepository({
      docClient: { send: sendMock as DynamoDBDocumentClient['send'] },
      tasksTableName: 'TasksTable',
      paymentDecisionsTableName: 'PaymentDecisionsTable',
    });

    const created = await repo.createTask({
      taskId: 'task-1',
      ownerSub: 'sub-user-1',
      task: 'Onde o fone sai mais barato?',
      taskBudgetUnits: 50_000n,
      createdAt: NOW,
    });
    expect(created.status).toBe('running');
    expect(created.ownerSub).toBe('sub-user-1');
    expect(created.taskBudgetUnits).toBe(50_000n);
    const loadedRecord = await repo.getTaskRecord('task-1');
    expect(loadedRecord?.ownerSub).toBe('sub-user-1');

    expect(await repo.getTaskStatus('missing')).toBeNull();

    const status = await repo.getTaskStatus('task-1');
    expect(status?.budgetUsdc).toBe('0.05');
    expect(status?.totalSpentUsdc).toBe('0.03');
    expect(status?.decisions).toHaveLength(1);

    await repo.recordDecision('d-1', {
      taskId: 'task-1',
      route: '/loja/cupons/aplicaveis',
      amountUsdc: '0.03',
      decision: 'confirmed',
      reasonCode: null,
      balanceBeforeUsdc: '0.05',
      balanceAfterUsdc: '0.02',
      txHash: '0x' + 'a'.repeat(64),
      timestamp: NOW,
    });

    await repo.completeTask(
      'task-1',
      {
        answer: 'Loja A vence com R$ 200,00.',
        winningStoreId: 'loja-a',
        winningTotalCents: 20_000,
        paidDataImpact: ['Cupom Loja B e frete'],
      },
      NOW,
    );

    await repo.failTask('task-1', 'Simulated safe failure', NOW);
    expect(sendMock).toHaveBeenCalled();
  });

  it('handles atomic reserve, confirm, release and ConditionalCheckFailedException under concurrency', async () => {
    let available = 50_000;
    let pending = 0;
    let confirmed = 0;

    const sendMock = vi.fn((command: unknown) => {
      if (!(command instanceof UpdateCommand)) {
        return Promise.reject(new Error('Expected UpdateCommand'));
      }
      const expr = command.input.UpdateExpression ?? '';
      const amount = Number(command.input.ExpressionAttributeValues?.[':amount'] ?? 0);

      if (expr.includes('availableBudgetUnits - :amount')) {
        if (available < amount) {
          const err = new Error('Conditional check failed');
          err.name = 'ConditionalCheckFailedException';
          return Promise.reject(err);
        }
        available -= amount;
        pending += amount;
      } else if (expr.includes('confirmedSpentUnits + :amount')) {
        pending -= amount;
        confirmed += amount;
      } else if (expr.includes('availableBudgetUnits + :amount')) {
        pending -= amount;
        available += amount;
      }

      return Promise.resolve({
        Attributes: {
          taskId: 'task-1',
          task: 'Fone',
          status: 'running',
          taskBudgetUnits: 50_000,
          confirmedSpentUnits: confirmed,
          pendingReservedUnits: pending,
          availableBudgetUnits: available,
          result: null,
          errorMessage: null,
          createdAt: NOW,
          updatedAt: NOW,
        },
      });
    });

    const repo = new DynamoBuyerRepository({
      docClient: { send: sendMock as DynamoDBDocumentClient['send'] },
      tasksTableName: 'TasksTable',
      paymentDecisionsTableName: 'PaymentDecisionsTable',
    });

    // Reserva 0.03 -> ok
    const r1 = await repo.reserveBudgetAtomic('task-1', 30_000n, NOW);
    expect(r1).toEqual({
      ok: true,
      state: {
        taskBudgetUnits: 50_000n,
        confirmedSpentUnits: 0n,
        pendingReservedUnits: 30_000n,
      },
    });

    // Reserva concorrente de 0.03 excede 0.02 restante -> ConditionalCheckFailedException -> BUDGET_EXCEEDED
    const r2 = await repo.reserveBudgetAtomic('task-1', 30_000n, NOW);
    expect(r2).toEqual({ ok: false, reasonCode: 'BUDGET_EXCEEDED' });

    // Reserva 0n -> rejeitada
    expect(await repo.reserveBudgetAtomic('task-1', 0n, NOW)).toEqual({
      ok: false,
      reasonCode: 'BUDGET_EXCEEDED',
    });

    // Libera 0.03 -> volta a 0 pendente
    const afterRelease = await repo.releaseReservationAtomic('task-1', 30_000n, NOW);
    expect(afterRelease.pendingReservedUnits).toBe(0n);

    // Nova reserva 0.03 + confirmação -> 0.03 gasto confirmado
    await repo.reserveBudgetAtomic('task-1', 30_000n, NOW);
    const afterConfirm = await repo.confirmReservationAtomic('task-1', 30_000n, NOW);
    expect(afterConfirm.confirmedSpentUnits).toBe(30_000n);
    expect(afterConfirm.pendingReservedUnits).toBe(0n);
  });

  it('propagates unexpected DynamoDB errors and rejects corrupted items or out-of-range units', async () => {
    const repo = new DynamoBuyerRepository({
      docClient: {
        send: vi.fn((cmd: unknown) => {
          if (cmd instanceof GetCommand) {
            return Promise.resolve({
              Item: {
                taskId: 'bad',
                task: 'x',
                status: 'corrupted',
              },
            });
          }
          return Promise.reject(new Error('DynamoDB throttled'));
        }) as DynamoDBDocumentClient['send'],
      },
      tasksTableName: 'TasksTable',
      paymentDecisionsTableName: 'PaymentDecisionsTable',
    });

    await expect(repo.getTaskRecord('bad')).rejects.toThrow(/Corrupted task status/);
    await expect(repo.reserveBudgetAtomic('t1', 10_000n, NOW)).rejects.toThrow(
      /DynamoDB throttled/,
    );
    await expect(repo.claimTaskExecution('t1', NOW)).rejects.toThrow(/DynamoDB throttled/);
    await expect(
      repo.createTask({
        taskId: 'neg',
        task: 'x',
        taskBudgetUnits: -1n,
        createdAt: NOW,
      }),
    ).rejects.toThrow(RangeError);
  });

  it('claims task execution at most once via conditional DynamoDB UpdateCommand', async () => {
    let claimed = false;
    const repo = new DynamoBuyerRepository({
      docClient: {
        send: vi.fn((cmd: unknown) => {
          if (!(cmd instanceof UpdateCommand)) {
            return Promise.reject(new Error('Expected UpdateCommand'));
          }
          expect(cmd.input.ConditionExpression).toContain(
            'attribute_not_exists(executionStartedAt)',
          );
          if (claimed) {
            const err = new Error('Already claimed');
            err.name = 'ConditionalCheckFailedException';
            return Promise.reject(err);
          }
          claimed = true;
          return Promise.resolve({});
        }) as DynamoDBDocumentClient['send'],
      },
      tasksTableName: 'TasksTable',
      paymentDecisionsTableName: 'PaymentDecisionsTable',
    });

    expect(await repo.claimTaskExecution('task-1', NOW)).toBe(true);
    expect(await repo.claimTaskExecution('task-1', NOW)).toBe(false);
  });
});
