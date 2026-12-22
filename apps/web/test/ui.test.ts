// @vitest-environment jsdom
import type { CatalogStoresResponse, TaskStatusResponse } from '@agentic-shop/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PollingCancelledError, SessionExpiredError, type WebApiClient } from '../src/api.js';
import { clearSession, saveSession } from '../src/auth.js';
import { loadWebConfig } from '../src/config.js';
import { renderFormattedAnswer } from '../src/format-answer.js';
import { bootstrapApp } from '../src/main.js';
import { BUYER_ORDER_PRESETS } from '../src/presets.js';
import { mountApp } from '../src/ui.js';

const NOW = '2026-04-01T12:00:00Z';
const TX_HASH = `0x${'a'.repeat(64)}`;
const BUYER_WALLET = '0x4e4eF2C5723B8bCAA086D31Db1B3b608e8930a74';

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
        badge: 'Cupons Exclusivos',
        advantage: 'Desconto relâmpago no catálogo',
        enabled: enabledStoreIds.includes('loja-promo-c'),
      },
      {
        storeId: 'loja-promo-d',
        storeName: 'Loja D — Frete Grátis',
        badge: 'Preço Competitivo',
        advantage: 'Preços diretos com frete grátis',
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

describe('Interactive Web UI — login gate, sidebar toggles, presets, clear & audit panel', () => {
  beforeEach(() => {
    document.body.innerHTML = '<div id="app"></div>';
    window.sessionStorage.clear();
    clearSession(window.sessionStorage);
  });

  it('enforces mandatory login screen when unauthenticated and hides sidebar, chat and audit panel', async () => {
    const root = document.querySelector<HTMLElement>('#app');
    if (!root) throw new Error('Missing #app');

    const fetchCatalogStores = vi.fn(() => Promise.resolve(makeCatalog([])));
    const apiClient: WebApiClient = {
      fetchCatalogStores,
      updateCatalogStores: vi.fn(),
      fetchWalletBalance: vi.fn(),
      createTask: vi.fn(),
      getTaskStatus: vi.fn(),
      pollTaskUntilDone: vi.fn(),
    };
    const navigate = vi.fn();

    const { ready } = mountApp(root, {
      config: TEST_CONFIG,
      apiClient,
      storage: window.sessionStorage,
      navigate,
    });
    await ready;

    expect(root.querySelector('[data-testid="login-screen"]')).not.toBeNull();
    expect(root.querySelector('[data-testid="promo-store-list"]')).toBeNull();
    expect(root.querySelector('[data-testid="order-presets"]')).toBeNull();
    expect(root.querySelector('[data-testid="task-form"]')).toBeNull();
    expect(root.querySelector('[data-testid="audit-panel"]')).toBeNull();
    expect(fetchCatalogStores).not.toHaveBeenCalled();

    const loginBtn = root.querySelector<HTMLButtonElement>('[data-testid="auth-action"]');
    expect(loginBtn?.textContent).toBe('Entrar com Cognito');
    loginBtn?.click();

    await vi.waitFor(() => {
      expect(navigate).toHaveBeenCalledWith(expect.stringContaining('/oauth2/authorize'));
    });
  });

  it('presets never mention CEP or budget inside task prompt and cover Teclado and Mouse', () => {
    const ids = BUYER_ORDER_PRESETS.map((p) => p.id);
    expect(ids).toContain('fone-entrega');
    expect(ids).toContain('teclado-entrega');
    expect(ids).toContain('mouse-entrega');
    expect(ids).not.toContain('fone-preco-alvo');
    expect(BUYER_ORDER_PRESETS.find((p) => p.id === 'fone-teto-apertado')?.subtitle).toBe(
      'Cenário B · Teto 0.03 USDC (bloqueia chamadas extras além do teto)',
    );

    for (const preset of BUYER_ORDER_PRESETS) {
      expect(preset.label).not.toMatch(/cep|01310100/i);
      expect(preset.subtitle).not.toMatch(/cep|01310100/i);
      expect(preset.task).not.toMatch(/cep|01310100/i);
      expect(preset.task).not.toContain(preset.budgetUsdc === '0' ? '0 USDC' : preset.budgetUsdc);
    }
  });

  it('toggles promo stores, fills presets, shows active stores snapshot in audit panel and supports Limpar consulta', async () => {
    const root = document.querySelector<HTMLElement>('#app');
    if (!root) throw new Error('Missing #app');

    saveSession(
      { accessToken: 'valid-access-token', expiresAtMs: Date.now() + 3_600_000 },
      window.sessionStorage,
    );

    const updateCatalogStores = vi.fn((ids: readonly ('loja-promo-c' | 'loja-promo-d')[]) =>
      Promise.resolve(makeCatalog([...ids])),
    );
    const createTask = vi.fn(() =>
      Promise.resolve({ taskId: 'task-ui-1', status: 'running' as const, createdAt: NOW }),
    );
    const finalStatus: TaskStatusResponse = {
      taskId: 'task-ui-1',
      task: 'Onde o Mouse Gamer Sem Fio sai mais barato com entrega?',
      status: 'completed',
      budgetUsdc: '0.05',
      totalSpentUsdc: '0.05',
      result: {
        answer:
          '## Resultado Final\n**Loja C — Oferta Relâmpago** vence por **R$ 215,00**.\n- Loja C: R$ 200,00 + frete R$ 15,00\n- Loja A: R$ 250,00 (frete grátis)',
        winningStoreId: 'loja-promo-c',
        winningTotalCents: 21_500,
        paidDataImpact: ['Cupom MOUSEPROMO65 na Loja C reduziu o preço para R$ 200,00.'],
      },
      decisions: [
        {
          taskId: 'task-ui-1',
          route: '/loja/cupons/aplicaveis',
          amountUsdc: '0.03',
          decision: 'confirmed',
          reasonCode: null,
          balanceBeforeUsdc: '0.05',
          balanceAfterUsdc: '0.02',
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

    const fetchWalletBalance = vi
      .fn<WebApiClient['fetchWalletBalance']>()
      .mockResolvedValueOnce({
        address: BUYER_WALLET,
        balanceUsdc: '20',
        network: 'base-sepolia',
      })
      .mockResolvedValue({
        address: BUYER_WALLET,
        balanceUsdc: '19.95',
        network: 'base-sepolia',
      });

    const apiClient: WebApiClient = {
      fetchCatalogStores: vi.fn(() => Promise.resolve(makeCatalog([]))),
      updateCatalogStores,
      fetchWalletBalance,
      createTask,
      getTaskStatus: vi.fn(() => Promise.resolve(finalStatus)),
      pollTaskUntilDone: vi.fn<WebApiClient['pollTaskUntilDone']>((_taskId, _token, opts) => {
        opts?.onUpdate?.(finalStatus);
        return Promise.resolve(finalStatus);
      }),
    };

    const { ready } = mountApp(root, {
      config: TEST_CONFIG,
      apiClient,
      storage: window.sessionStorage,
      navigate: vi.fn(),
      pollIntervalMs: 1,
    });
    await ready;

    // Cabeçalho exibe endereço abreviado com link BaseScan Sepolia e saldo inicial 20.00 USDC
    const walletLink = root.querySelector<HTMLAnchorElement>('[data-testid="wallet-address-link"]');
    expect(walletLink?.textContent).toBe('0x4e4e...0a74');
    expect(walletLink?.href).toBe(`https://sepolia.basescan.org/address/${BUYER_WALLET}`);
    expect(walletLink?.target).toBe('_blank');
    expect(walletLink?.rel).toBe('noopener noreferrer');
    expect(root.querySelector('[data-testid="wallet-balance"]')?.textContent).toBe(
      'Saldo da carteira: 20.00 USDC',
    );

    // Habilita Loja C via switch
    root.querySelector<HTMLButtonElement>('[data-testid="toggle-loja-promo-c"]')?.click();
    await flushMicrotasks();
    expect(updateCatalogStores).toHaveBeenCalledWith(['loja-promo-c'], 'valid-access-token');
    expect(
      root.querySelector('[data-testid="toggle-loja-promo-c"]')?.getAttribute('aria-checked'),
    ).toBe('true');

    // Clica no atalho do Mouse Gamer (campos separados, sem CEP)
    root.querySelector<HTMLButtonElement>('[data-testid="preset-mouse-entrega"]')?.click();
    const taskInput = root.querySelector<HTMLTextAreaElement>('#task-input');
    const budgetInput = root.querySelector<HTMLInputElement>('#budget-input');
    expect(taskInput?.value).toBe('Onde o Mouse Gamer Sem Fio sai mais barato com entrega?');
    expect(budgetInput?.value).toBe('0.05');

    // Envia pedido e valida painel auditável + snapshot das lojas promocionais ativas
    const form = root.querySelector<HTMLFormElement>('[data-testid="task-form"]');
    form?.dispatchEvent(new Event('submit', { cancelable: true }));
    await flushMicrotasks();

    expect(createTask).toHaveBeenCalledWith(
      { task: taskInput?.value, budgetUsdc: '0.05' },
      'valid-access-token',
    );
    expect(root.querySelector('[data-testid="active-stores-snapshot"]')?.textContent).toContain(
      'Loja C — Oferta Relâmpago',
    );
    expect(root.querySelector('[data-testid="total-spent"]')?.textContent).toContain('0.05 USDC');
    expect(root.querySelector('[data-testid="winning-store"]')?.textContent).toContain('R$ 215,00');

    const answerEl = root.querySelector('[data-testid="task-answer"]');
    expect(answerEl?.textContent).not.toContain('**');
    expect(answerEl?.querySelectorAll('strong').length).toBe(2);
    expect(answerEl?.querySelectorAll('li').length).toBe(2);
    expect(answerEl?.querySelector('h4')?.textContent).toBe('Resultado Final');

    const trailText = root.querySelector('[data-testid="decision-trail"]')?.textContent ?? '';
    expect(trailText).toContain(TX_HASH);
    expect(trailText).toContain('BUDGET_EXCEEDED');

    const txLink = root.querySelector<HTMLAnchorElement>('[data-testid="tx-link"]');
    expect(txLink).not.toBeNull();
    expect(txLink?.href).toBe(`https://sepolia.basescan.org/tx/${TX_HASH}`);
    expect(txLink?.target).toBe('_blank');
    expect(txLink?.rel).toBe('noopener noreferrer');

    // Saldo da carteira foi atualizado automaticamente após conclusão da tarefa (19.95 USDC)
    expect(fetchWalletBalance).toHaveBeenCalledTimes(2);
    expect(root.querySelector('[data-testid="wallet-balance"]')?.textContent).toBe(
      'Saldo da carteira: 19.95 USDC',
    );

    // Botão manual de atualizar saldo consulta novamente GET /wallet/balance
    root.querySelector<HTMLButtonElement>('[data-testid="refresh-wallet-balance"]')?.click();
    await flushMicrotasks();
    expect(fetchWalletBalance).toHaveBeenCalledTimes(3);

    // Botão "Limpar consulta" reseta formulário e painel auditável
    root.querySelector<HTMLButtonElement>('[data-testid="clear-query"]')?.click();
    expect(taskInput?.value).toBe('');
    expect(budgetInput?.value).toBe('0.05');
    expect(root.querySelector('[data-testid="active-stores-snapshot"]')).toBeNull();
    expect(root.querySelector('[data-testid="audit-panel"]')?.textContent).toContain(
      'Nenhum pedido executado ainda',
    );
  });

  it('returns to login screen with expiration notice on 401 and handles bootstrap config error', async () => {
    const root = document.querySelector<HTMLElement>('#app');
    if (!root) throw new Error('Missing #app');

    saveSession(
      { accessToken: 'expiring-token', expiresAtMs: Date.now() + 3_600_000 },
      window.sessionStorage,
    );

    const apiClient: WebApiClient = {
      fetchCatalogStores: vi.fn(() => Promise.resolve(makeCatalog([]))),
      updateCatalogStores: vi.fn(() => Promise.reject(new SessionExpiredError())),
      fetchWalletBalance: vi.fn(() =>
        Promise.resolve({
          address: BUYER_WALLET,
          balanceUsdc: '20',
          network: 'base-sepolia' as const,
        }),
      ),
      createTask: vi.fn(() => Promise.reject(new SessionExpiredError())),
      getTaskStatus: vi.fn(() => Promise.reject(new SessionExpiredError())),
      pollTaskUntilDone: vi.fn(() => Promise.reject(new SessionExpiredError())),
    };

    const { ready } = mountApp(root, {
      config: TEST_CONFIG,
      apiClient,
      storage: window.sessionStorage,
      navigate: vi.fn(),
    });
    await ready;

    // 401 retorna imediatamente para a tela de login com aviso de sessão expirada
    root.querySelector<HTMLButtonElement>('[data-testid="toggle-loja-promo-d"]')?.click();
    await flushMicrotasks();

    expect(root.querySelector('[data-testid="login-screen"]')).not.toBeNull();
    expect(root.querySelector('[data-testid="promo-store-list"]')).toBeNull();
    expect(root.querySelector('[data-testid="error-banner"]')?.textContent).toContain(
      'Sessão expirada',
    );

    // Bootstrap com env inválido mostra alerta sanitizado sem crash
    await bootstrapApp(root, {});
    expect(root.textContent).toContain('Falha na inicialização');
  });

  it('renders structured lists/bold safely without XSS or raw ** markers', () => {
    const container = document.createElement('div');
    const malicious =
      '1. **Loja C** vence com <img src=x onerror=alert(1)>\n2. Subtotal: **R$ 160,00**\nTexto com **asterisco aberto';
    container.append(renderFormattedAnswer(malicious));

    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelectorAll('ol li')).toHaveLength(2);
    expect(container.querySelectorAll('strong')).toHaveLength(2);
    expect(container.textContent).not.toContain('**');
    expect(container.textContent).toContain('<img src=x onerror=alert(1)>');
  });

  it('normalizes literal escaped \\n\\n and \\n into real paragraphs and bullet lists without raw \\n', () => {
    const container = document.createElement('div');
    const escapedText =
      'Comparação concluída.\\n\\n**Loja A** vence com entrega.\\n\\n- **Loja A**: R$ 200,00 (frete grátis)\\n* **Loja B**: R$ 208,00 (com frete)';
    container.append(renderFormattedAnswer(escapedText));

    expect(container.querySelectorAll('p')).toHaveLength(2);
    expect(container.querySelectorAll('ul li')).toHaveLength(2);
    expect(container.querySelectorAll('strong')).toHaveLength(3);
    expect(container.textContent).not.toContain('\\n');
    expect(container.textContent).not.toContain('**');
  });

  it('cancels active polling on Limpar consulta, renders reconciliation warning and surfaces wallet load failure', async () => {
    const root = document.querySelector<HTMLElement>('#app');
    if (!root) throw new Error('Missing #app');

    saveSession(
      { accessToken: 'valid-access-token', expiresAtMs: Date.now() + 3_600_000 },
      window.sessionStorage,
    );

    let capturedSignal: AbortSignal | undefined;
    let rejectPoll: ((reason: unknown) => void) | undefined;

    const fetchWalletBalance = vi
      .fn<WebApiClient['fetchWalletBalance']>()
      .mockRejectedValueOnce(new Error('RPC offline'))
      .mockResolvedValueOnce({
        address: BUYER_WALLET,
        balanceUsdc: '19.50',
        network: 'base-sepolia',
      })
      .mockRejectedValueOnce(new Error('RPC offline again'));

    const pollTaskUntilDone = vi.fn<WebApiClient['pollTaskUntilDone']>((_id, _token, opts) => {
      capturedSignal = opts?.signal;
      opts?.onUpdate?.({
        taskId: 'task-reconcile',
        task: 'Fone com entrega',
        status: 'running',
        budgetUsdc: '0.05',
        totalSpentUsdc: '0',
        pendingReservedUsdc: '0.02',
        result: null,
        decisions: [
          {
            taskId: 'task-reconcile',
            route: '/entregas/cotacoes',
            amountUsdc: '0.02',
            decision: 'reconciliation_pending',
            reasonCode: null,
            balanceBeforeUsdc: '0.03',
            balanceAfterUsdc: '0.03',
            timestamp: NOW,
          },
        ],
        errorMessage: null,
        createdAt: NOW,
        updatedAt: NOW,
      });
      return new Promise<TaskStatusResponse>((_resolve, reject) => {
        rejectPoll = reject;
        opts?.signal?.addEventListener('abort', () => {
          reject(new PollingCancelledError());
        });
      });
    });

    const apiClient: WebApiClient = {
      fetchCatalogStores: vi.fn(() => Promise.resolve(makeCatalog([]))),
      updateCatalogStores: vi.fn(),
      fetchWalletBalance,
      createTask: vi.fn(() =>
        Promise.resolve({ taskId: 'task-reconcile', status: 'running' as const, createdAt: NOW }),
      ),
      getTaskStatus: vi.fn(),
      pollTaskUntilDone,
    };

    const { ready } = mountApp(root, {
      config: TEST_CONFIG,
      apiClient,
      storage: window.sessionStorage,
      navigate: vi.fn(),
    });
    await ready;

    // 1. Falha inicial no saldo da carteira aparece de forma visível (sem silenciar)
    expect(root.querySelector('[data-testid="wallet-balance"]')?.textContent).toBe(
      'Falha ao atualizar saldo',
    );

    // 2. Refresh bem-sucedido mostra saldo; falha seguinte marca como desatualizado
    root.querySelector<HTMLButtonElement>('[data-testid="refresh-wallet-balance"]')?.click();
    await flushMicrotasks();
    expect(root.querySelector('[data-testid="wallet-balance"]')?.textContent).toBe(
      'Saldo da carteira: 19.50 USDC',
    );

    root.querySelector<HTMLButtonElement>('[data-testid="refresh-wallet-balance"]')?.click();
    await flushMicrotasks();
    expect(root.querySelector('[data-testid="wallet-balance"]')?.textContent).toBe(
      'Saldo da carteira: 19.50 USDC (desatualizado)',
    );

    // 3. Dispara tarefa -> exibe aviso de reconciliação pendente -> Limpar consulta aborta polling
    const taskInput = root.querySelector<HTMLTextAreaElement>('#task-input');
    if (taskInput) taskInput.value = 'Fone com entrega';
    root.querySelector<HTMLFormElement>('[data-testid="task-form"]')?.requestSubmit();
    await flushMicrotasks();

    expect(root.querySelector('[data-testid="reconciliation-warning"]')?.textContent).toContain(
      'Reconciliação pendente: 0.02 USDC',
    );
    expect(capturedSignal?.aborted).toBe(false);

    root.querySelector<HTMLButtonElement>('[data-testid="clear-query"]')?.click();
    await flushMicrotasks();

    expect(capturedSignal?.aborted).toBe(true);
    expect(rejectPoll).toBeDefined();
    expect(root.querySelector('[data-testid="reconciliation-warning"]')).toBeNull();
    expect(root.querySelector<HTMLButtonElement>('[data-testid="submit-task"]')?.disabled).toBe(
      false,
    );
  });
});
