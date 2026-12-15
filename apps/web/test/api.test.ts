import { describe, expect, it, vi } from 'vitest';
import {
  PollingCancelledError,
  SessionExpiredError,
  createWebApiClient,
  sanitizeUiError,
} from '../src/api.js';

const NOW = '2026-04-01T12:00:00Z';

describe('createWebApiClient & error sanitization', () => {
  it('sanitizes Bearer tokens and non-Error messages', () => {
    const mockToken = 'mock-access-token-for-test';
    const cleaned = sanitizeUiError(new Error(`Auth failed: Bearer ${mockToken}`));
    expect(cleaned).not.toContain(mockToken);
    expect(cleaned).toBe('Auth failed: Bearer [REDACTED]');

    expect(sanitizeUiError('Upstream error detail')).toBe('Upstream error detail');
  });

  it('executes GET/POST /catalogo/lojas, POST /tasks and polling GET /tasks/:id with Bearer header', async () => {
    let pollCount = 0;

    const fetchMock = vi.fn((input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);

      if (url.endsWith('/catalogo/lojas') && init?.method === 'GET') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              enabledStoreIds: [],
              stores: [
                {
                  storeId: 'loja-promo-c',
                  storeName: 'Loja C',
                  badge: 'RELAMPAGO45',
                  advantage: 'R$ 45 off',
                  enabled: false,
                },
              ],
              updatedAt: NOW,
            }),
            { status: 200 },
          ),
        );
      }

      if (url.endsWith('/catalogo/lojas') && init?.method === 'POST') {
        expect(headers.get('authorization')).toBe('Bearer access-tok');
        return Promise.resolve(
          new Response(
            JSON.stringify({
              enabledStoreIds: ['loja-promo-c'],
              stores: [
                {
                  storeId: 'loja-promo-c',
                  storeName: 'Loja C',
                  badge: 'RELAMPAGO45',
                  advantage: 'R$ 45 off',
                  enabled: true,
                },
              ],
              updatedAt: NOW,
            }),
            { status: 200 },
          ),
        );
      }

      if (url.endsWith('/wallet/balance') && init?.method === 'GET') {
        expect(headers.get('authorization')).toBe('Bearer access-tok');
        return Promise.resolve(
          new Response(
            JSON.stringify({
              address: '0x4e4eF2C5723B8bCAA086D31Db1B3b608e8930a74',
              balanceUsdc: '19.95',
              network: 'base-sepolia',
            }),
            { status: 200 },
          ),
        );
      }

      if (url.endsWith('/tasks') && init?.method === 'POST') {
        expect(headers.get('authorization')).toBe('Bearer access-tok');
        const bodyText = typeof init.body === 'string' ? init.body : '';
        expect(JSON.parse(bodyText)).toEqual({
          task: 'Fone com entrega',
          budgetUsdc: '0.05',
        });
        return Promise.resolve(
          new Response(JSON.stringify({ taskId: 'task-42', status: 'running', createdAt: NOW }), {
            status: 202,
          }),
        );
      }

      if (url.endsWith('/tasks/task-42') && init?.method === 'GET') {
        expect(headers.get('authorization')).toBe('Bearer access-tok');
        pollCount += 1;
        return Promise.resolve(
          new Response(
            JSON.stringify({
              taskId: 'task-42',
              task: 'Fone com entrega',
              status: pollCount === 1 ? 'running' : 'completed',
              budgetUsdc: '0.05',
              totalSpentUsdc: pollCount === 1 ? '0' : '0.05',
              result:
                pollCount === 1
                  ? null
                  : {
                      answer: 'Loja A vence por R$ 200,00.',
                      winningStoreId: 'loja-a',
                      winningTotalCents: 20_000,
                      paidDataImpact: ['Cupom Loja B e cotação de entrega'],
                    },
              decisions: [],
              errorMessage: null,
              createdAt: NOW,
              updatedAt: NOW,
            }),
            { status: 200 },
          ),
        );
      }

      return Promise.resolve(new Response('not found', { status: 404 }));
    });

    const api = createWebApiClient({
      apiBaseUrl: 'https://api.example.test///',
      fetchImpl: fetchMock,
      sleep: () => Promise.resolve(),
    });

    const initial = await api.fetchCatalogStores();
    expect(initial.enabledStoreIds).toEqual([]);

    const updated = await api.updateCatalogStores(['loja-promo-c'], 'access-tok');
    expect(updated.enabledStoreIds).toEqual(['loja-promo-c']);

    const wallet = await api.fetchWalletBalance('access-tok');
    expect(wallet).toEqual({
      address: '0x4e4eF2C5723B8bCAA086D31Db1B3b608e8930a74',
      balanceUsdc: '19.95',
      network: 'base-sepolia',
    });

    const accepted = await api.createTask(
      { task: 'Fone com entrega', budgetUsdc: '0.05' },
      'access-tok',
    );
    expect(accepted.taskId).toBe('task-42');

    const updates: string[] = [];
    const finalStatus = await api.pollTaskUntilDone('task-42', 'access-tok', {
      intervalMs: 1,
      maxAttempts: 5,
      onUpdate: (s) => updates.push(s.status),
    });
    expect(updates).toEqual(['running', 'completed']);
    expect(finalStatus.totalSpentUsdc).toBe('0.05');
  });

  it('throws SessionExpiredError on 401 and surfaces sanitized error on 400/timeout', async () => {
    const api401 = createWebApiClient({
      apiBaseUrl: 'https://api.example.test',
      fetchImpl: () =>
        Promise.resolve(new Response(JSON.stringify({ error: 'UNAUTHORIZED' }), { status: 401 })),
    });
    await expect(api401.getTaskStatus('t1', 'expired')).rejects.toBeInstanceOf(SessionExpiredError);

    const api400 = createWebApiClient({
      apiBaseUrl: 'https://api.example.test',
      fetchImpl: () =>
        Promise.resolve(
          new Response(
            JSON.stringify({ error: 'BUDGET_EXCEEDED', details: ['Above max global budget'] }),
            { status: 400 },
          ),
        ),
    });
    await expect(api400.createTask({ task: 'Fone', budgetUsdc: '0.90' }, 'tok')).rejects.toThrow(
      /BUDGET_EXCEEDED/,
    );

    const apiRunningForever = createWebApiClient({
      apiBaseUrl: 'https://api.example.test',
      fetchImpl: () =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              taskId: 't-slow',
              task: 'Fone',
              status: 'running',
              budgetUsdc: '0.05',
              totalSpentUsdc: '0',
              result: null,
              decisions: [],
              errorMessage: null,
              createdAt: NOW,
              updatedAt: NOW,
            }),
            { status: 200 },
          ),
        ),
      sleep: () => Promise.resolve(),
    });
    await expect(
      apiRunningForever.pollTaskUntilDone('t-slow', 'tok', { intervalMs: 1, maxAttempts: 2 }),
    ).rejects.toThrow(/Tempo limite/);

    // Cancelamento via AbortSignal antes da primeira tentativa e durante o sleep
    const alreadyAborted = new AbortController();
    alreadyAborted.abort();
    await expect(
      apiRunningForever.pollTaskUntilDone('t-slow', 'tok', {
        intervalMs: 1,
        maxAttempts: 5,
        signal: alreadyAborted.signal,
      }),
    ).rejects.toBeInstanceOf(PollingCancelledError);

    const midFlightAbort = new AbortController();
    const apiSlowSleep = createWebApiClient({
      apiBaseUrl: 'https://api.example.test',
      fetchImpl: () =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              taskId: 't-slow',
              task: 'Fone',
              status: 'running',
              budgetUsdc: '0.05',
              totalSpentUsdc: '0',
              pendingReservedUsdc: '0',
              result: null,
              decisions: [],
              errorMessage: null,
              createdAt: NOW,
              updatedAt: NOW,
            }),
            { status: 200 },
          ),
        ),
      sleep: () => new Promise(() => undefined),
    });

    const pollPromise = apiSlowSleep.pollTaskUntilDone('t-slow', 'tok', {
      intervalMs: 1000,
      maxAttempts: 5,
      signal: midFlightAbort.signal,
      onUpdate: () => {
        midFlightAbort.abort();
      },
    });
    await expect(pollPromise).rejects.toBeInstanceOf(PollingCancelledError);
  });
});
