// @vitest-environment jsdom
import type { CatalogStoresResponse, TaskStatusResponse } from '@agentic-shop/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionExpiredError, type WebApiClient } from '../src/api.js';
import { clearSession, saveSession } from '../src/auth.js';
import { loadWebConfig } from '../src/config.js';
import { bootstrapApp } from '../src/main.js';
import { mountApp } from '../src/ui.js';

const NOW = '2026-04-01T12:00:00Z';
const TX_HASH = `0x${'a'.repeat(64)}`;

const TEST_CONFIG = loadWebConfig({
  VITE_API_BASE_URL: 'https://api.example.test',
  VITE_COGNITO_DOMAIN: 'https://agentic-shop.auth.us-east-1.amazoncognito.com',
  VITE_COGNITO_CLIENT_ID: 'spa-client-1',
  VITE_COGNITO_REDIRECT_URI: 'http://localhost:5173',
  VITE_MAX_BUDGET_USDC: '0.10',
});

function makeCatalog(enabledStoreIds: ('loja-promo-c' | 'loja-promo-d')[]): CatalogStoresResponse {
  return {
    enabledStoreIds,
    stores: [
      {
        storeId: 'loja-promo-c',
        storeName: 'Loja C — Oferta Relâmpago',
        badge: 'Cupom RELAMPAGO45',
        advantage: 'Desconto relâmpago de R$ 45',
        enabled: enabledStoreIds.includes('loja-promo-c'),
      },
      {
        storeId: 'loja-promo-d',
        storeName: 'Loja D — Frete Grátis',
        badge: 'Preço Competitivo',
        advantage: 'R$ 189 com frete grátis',
        enabled: enabledStoreIds.includes('loja-promo-d'),
      },
    ],
    updatedAt: NOW,
  };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe('Interactive Web UI — sidebar toggles, presets, polling & audit panel', () => {
  beforeEach(() => {
    document.body.innerHTML = '<div id="app"></div>';
    window.sessionStorage.clear();
    clearSession(window.sessionStorage);
  });

  it('toggles promotional stores via POST /catalogo/lojas, fills presets separately and renders audit trail', async () => {
    const root = document.querySelector<HTMLElement>('#app');
    if (!root) throw new Error('Missing #app');

    const updateCatalogStores = vi.fn((ids: readonly ('loja-promo-c' | 'loja-promo-d')[]) =>
      Promise.resolve(makeCatalog([...ids])),
    );
    const createTask = vi.fn(() =>
      Promise.resolve({ taskId: 'task-ui-1', status: 'running' as const, createdAt: NOW }),
    );
    const finalStatus: TaskStatusResponse = {
      taskId: 'task-ui-1',
      task: 'Onde o Fone Bluetooth ANC Studio sai mais barato com entrega no CEP 01310100? Pode consultar frete e cupom.',
      status: 'completed',
      budgetUsdc: '0.03',
      totalSpentUsdc: '0.03',
      result: {
        answer: 'Cupom aplicado na Loja B (R$ 180,00); cotação de frete bloqueada pela guarda.',
        winningStoreId: 'loja-a',
        winningTotalCents: 20_000,
        paidDataImpact: ['Cupom FONE30 consultado (0.03 USDC).'],
      },
      decisions: [
        {
          taskId: 'task-ui-1',
          route: '/loja/cupons/aplicaveis',
          amountUsdc: '0.03',
          decision: 'confirmed',
          reasonCode: null,
          balanceBeforeUsdc: '0.03',
          balanceAfterUsdc: '0',
          txHash: TX_HASH,
          timestamp: NOW,
        },
        {
          taskId: 'task-ui-1',
          route: '/entregas/cotacoes',
          amountUsdc: '0.02',
          decision: 'blocked',
          reasonCode: 'BUDGET_EXCEEDED',
          balanceBeforeUsdc: '0',
          balanceAfterUsdc: '0',
          timestamp: NOW,
        },
      ],
      errorMessage: null,
      createdAt: NOW,
      updatedAt: NOW,
    };

    const apiClient: WebApiClient = {
      fetchCatalogStores: vi.fn(() => Promise.resolve(makeCatalog([]))),
      updateCatalogStores,
      createTask,
      getTaskStatus: vi.fn(() => Promise.resolve(finalStatus)),
      pollTaskUntilDone: vi.fn<WebApiClient['pollTaskUntilDone']>((_taskId, _token, opts) => {
        opts?.onUpdate?.(finalStatus);
        return Promise.resolve(finalStatus);
      }),
    };

    const navigate = vi.fn();
    const { ready } = mountApp(root, {
      config: TEST_CONFIG,
      apiClient,
      storage: window.sessionStorage,
      navigate,
      pollIntervalMs: 1,
    });
    await ready;

    // Sem sessão: clicar no toggle avisa para fazer login sem chamar POST /catalogo/lojas
    const toggleC = root.querySelector<HTMLButtonElement>('[data-testid="toggle-loja-promo-c"]');
    expect(toggleC?.getAttribute('aria-checked')).toBe('false');
    toggleC?.click();
    await flushMicrotasks();
    expect(updateCatalogStores).not.toHaveBeenCalled();
    expect(root.querySelector('[data-testid="error-banner"]')?.textContent).toContain('login');

    // Simula sessão Cognito ativa em sessionStorage
    saveSession(
      { accessToken: 'valid-access-token', expiresAtMs: Date.now() + 3_600_000 },
      window.sessionStorage,
    );

    // Agora clicar no toggle da Loja C chama POST /catalogo/lojas com ['loja-promo-c']
    root.querySelector<HTMLButtonElement>('[data-testid="toggle-loja-promo-c"]')?.click();
    await flushMicrotasks();
    expect(updateCatalogStores).toHaveBeenCalledWith(['loja-promo-c'], 'valid-access-token');
    expect(
      root.querySelector('[data-testid="toggle-loja-promo-c"]')?.getAttribute('aria-checked'),
    ).toBe('true');

    // Clicar no atalho de teto apertado preenche pedido e budgetUsdc separadamente (nunca no prompt)
    root.querySelector<HTMLButtonElement>('[data-testid="preset-fone-teto-apertado"]')?.click();
    const taskInput = root.querySelector<HTMLTextAreaElement>('#task-input');
    const budgetInput = root.querySelector<HTMLInputElement>('#budget-input');
    expect(taskInput?.value).toContain('Fone Bluetooth ANC Studio');
    expect(taskInput?.value).not.toContain('0.03');
    expect(budgetInput?.value).toBe('0.03');

    // Submete formulário -> POST /tasks -> polling -> painel auditável completo
    const form = root.querySelector<HTMLFormElement>('[data-testid="task-form"]');
    form?.dispatchEvent(new Event('submit', { cancelable: true }));
    await flushMicrotasks();

    expect(createTask).toHaveBeenCalledWith(
      { task: taskInput?.value, budgetUsdc: '0.03' },
      'valid-access-token',
    );
    expect(root.querySelector('[data-testid="total-spent"]')?.textContent).toContain('0.03 USDC');
    expect(root.querySelector('[data-testid="winning-store"]')?.textContent).toContain('R$ 200,00');
    const trailText = root.querySelector('[data-testid="decision-trail"]')?.textContent ?? '';
    expect(trailText).toContain(TX_HASH);
    expect(trailText).toContain('BUDGET_EXCEEDED');
  });

  it('handles 401 session expiration cleanly, logout button, and bootstrap config error', async () => {
    const root = document.querySelector<HTMLElement>('#app');
    if (!root) throw new Error('Missing #app');

    saveSession(
      { accessToken: 'expiring-token', expiresAtMs: Date.now() + 3_600_000 },
      window.sessionStorage,
    );

    const apiClient: WebApiClient = {
      fetchCatalogStores: vi.fn(() => Promise.resolve(makeCatalog([]))),
      updateCatalogStores: vi.fn(() => Promise.reject(new SessionExpiredError())),
      createTask: vi.fn(() => Promise.reject(new SessionExpiredError())),
      getTaskStatus: vi.fn(() => Promise.reject(new SessionExpiredError())),
      pollTaskUntilDone: vi.fn(() => Promise.reject(new SessionExpiredError())),
    };

    const navigate = vi.fn();
    const { ready } = mountApp(root, {
      config: TEST_CONFIG,
      apiClient,
      storage: window.sessionStorage,
      navigate,
    });
    await ready;

    // 401 limpa sessão e mostra alerta amigável
    root.querySelector<HTMLButtonElement>('[data-testid="toggle-loja-promo-d"]')?.click();
    await flushMicrotasks();
    expect(root.querySelector('[data-testid="error-banner"]')?.textContent).toContain(
      'Sessão expirada',
    );
    expect(root.querySelector('[data-testid="auth-action"]')?.textContent).toBe(
      'Entrar com Cognito',
    );

    // Botão de login inicia redirect PKCE (crypto.subtle.digest é assíncrono)
    root.querySelector<HTMLButtonElement>('[data-testid="auth-action"]')?.click();
    await vi.waitFor(() => {
      expect(navigate).toHaveBeenCalledWith(expect.stringContaining('/oauth2/authorize'));
    });

    // Bootstrap com env inválido mostra alerta sanitizado sem crash
    await bootstrapApp(root, {});
    expect(root.textContent).toContain('Falha na inicialização');
  });
});
