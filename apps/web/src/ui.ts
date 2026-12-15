import {
  DEFAULT_BUDGET_USDC,
  evmAddressSchema,
  formatBrlFromCents,
  parseUsdc,
  txHashSchema,
  type CatalogStoresResponse,
  type PromotionalStoreId,
  type TaskStatusResponse,
  type WalletBalanceResponse,
} from '@agentic-shop/shared';
import {
  PollingCancelledError,
  SessionExpiredError,
  sanitizeUiError,
  type WebApiClient,
} from './api.js';
import {
  buildLogoutUrl,
  clearSession,
  createLoginRedirectUrl,
  getActiveSession,
  type SessionStorageLike,
} from './auth.js';
import type { WebConfig } from './config.js';
import { renderFormattedAnswer } from './format-answer.js';
import { BUYER_ORDER_PRESETS } from './presets.js';

export interface MountAppDeps {
  readonly config: WebConfig;
  readonly apiClient: WebApiClient;
  readonly storage: SessionStorageLike;
  readonly navigate?: (url: string) => void;
  readonly pollIntervalMs?: number;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function formatShortAddress(address: string): string {
  return `${address.slice(0, 6)}...${address.slice(-4)}`;
}

/** Formata string decimal USDC com pelo menos 2 casas decimais sem usar float. */
function formatDisplayUsdc(balanceUsdc: string): string {
  const dotIdx = balanceUsdc.indexOf('.');
  if (dotIdx === -1) {
    return `${balanceUsdc}.00`;
  }
  const whole = balanceUsdc.slice(0, dotIdx);
  const fraction = balanceUsdc.slice(dotIdx + 1);
  return `${whole}.${fraction.length < 2 ? fraction.padEnd(2, '0') : fraction}`;
}

/**
 * Monta a SPA do Agentic Shop com Login Gate obrigatório:
 * - Sem sessão Cognito válida: renderiza apenas a tela de login ("Entrar com Cognito").
 * - Com sessão ativa: exibe barra lateral (Lojas Promocionais + Atalhos), chat + Opções avançadas,
 *   botão "Limpar consulta" e painel auditável com snapshot das lojas ativas no envio.
 */
export function mountApp(root: HTMLElement, deps: MountAppDeps): { readonly ready: Promise<void> } {
  const navigate =
    deps.navigate ??
    ((url: string) => {
      window.location.assign(url);
    });

  let catalog: CatalogStoresResponse | null = null;
  let walletBalance: WalletBalanceResponse | null = null;
  let isLoadingWallet = false;
  let walletLoadFailed = false;
  let currentTask: TaskStatusResponse | null = null;
  let submittedPromoStoreNames: readonly string[] | null = null;
  let bannerError: string | null = null;
  let togglingStoreId: PromotionalStoreId | null = null;
  let activePollController: AbortController | null = null;

  function cancelActivePolling(): void {
    if (activePollController) {
      activePollController.abort();
      activePollController = null;
    }
  }

  function startLoginFlow(): void {
    void createLoginRedirectUrl(deps.config, deps.storage)
      .then((url) => {
        navigate(url);
      })
      .catch((error: unknown) => {
        bannerError = sanitizeUiError(error);
        renderLoginScreen();
      });
  }

  function renderLoginScreen(): void {
    root.replaceChildren();
    const shell = el('div', 'login-shell');
    shell.dataset.testid = 'login-screen';

    const card = el('section', 'card login-card');
    card.append(
      el('span', 'pill', 'Base Sepolia (eip155:84532)'),
      el('h1', 'login-title', 'Agentic Shop · Compras x402'),
      el(
        'p',
        'muted login-description',
        'Agente autônomo de compras com pagamentos x402 via AWS KMS, guarda determinística de orçamento e acesso exclusivo por convite via Amazon Cognito.',
      ),
    );

    if (bannerError) {
      const alertBox = el('div', 'alert login-alert', bannerError);
      alertBox.dataset.testid = 'error-banner';
      card.append(alertBox);
    }

    const loginBtn = el('button', 'btn btn-primary login-btn', 'Entrar com Cognito');
    loginBtn.type = 'button';
    loginBtn.dataset.testid = 'auth-action';
    loginBtn.addEventListener('click', startLoginFlow);

    card.append(loginBtn);
    shell.append(card);
    root.append(shell);
  }

  function renderAuthenticatedApp(): Promise<void> {
    root.replaceChildren();
    const shell = el('div', 'app-shell');

    // Topbar
    const topbar = el('header', 'topbar');
    const title = el('h1', undefined, 'Agentic Shop · Compras x402');
    const topbarMeta = el('div', 'topbar-meta');
    const networkBadge = el('span', 'pill', 'Base Sepolia (eip155:84532)');
    const walletChip = el('div', 'wallet-chip');
    walletChip.dataset.testid = 'wallet-indicator';
    const authBadge = el('span', 'pill pill-ok', 'Sessão Cognito ativa');
    const authBtn = el('button', 'btn', 'Sair');
    authBtn.type = 'button';
    authBtn.dataset.testid = 'auth-action';
    topbarMeta.append(networkBadge, walletChip, authBadge, authBtn);
    topbar.append(title, topbarMeta);

    // Layout 2 colunas
    const layout = el('main', 'layout');
    const sidebar = el('aside', 'sidebar');
    const mainCol = el('section', 'main-column');

    // --- Sidebar 1: Lojas Promocionais ---
    const storesCard = el('section', 'card');
    storesCard.append(
      el('h2', undefined, 'Lojas Promocionais'),
      el(
        'p',
        'muted',
        'Ligue ou desligue lojas extras no seller real (POST /catalogo/lojas). Lojas base A e B permanecem sempre ativas.',
      ),
    );
    const storeList = el('div', 'store-list');
    storeList.dataset.testid = 'promo-store-list';
    storesCard.append(storeList);

    // --- Sidebar 2: Atalhos de Pedido ---
    const presetsCard = el('section', 'card');
    presetsCard.append(
      el('h2', undefined, 'Atalhos de Pedido'),
      el(
        'p',
        'muted',
        'Preenche o pedido e o teto em campos separados (nunca injeta orçamento no prompt).',
      ),
    );
    const presetList = el('div', 'preset-list');
    presetList.dataset.testid = 'order-presets';
    presetsCard.append(presetList);

    sidebar.append(storesCard, presetsCard);

    // --- Main 1: Alerta de erro ---
    const alertBox = el('div', 'alert');
    alertBox.dataset.testid = 'error-banner';
    alertBox.hidden = true;

    // --- Main 2: Formulário de pedido + Opções avançadas ---
    const formCard = el('section', 'card');
    formCard.append(
      el('h2', undefined, 'Novo Pedido ao Agente Comprador'),
      el(
        'p',
        'muted',
        'O agente consulta GET /ofertas gratuitamente e só paga por dados extras se a guarda aprovar.',
      ),
    );

    const form = el('form');
    form.dataset.testid = 'task-form';

    const taskField = el('div', 'field');
    const taskLabel = el('label', undefined, 'Pedido');
    taskLabel.htmlFor = 'task-input';
    const taskInput = el('textarea');
    taskInput.id = 'task-input';
    taskInput.rows = 3;
    taskInput.placeholder = 'Ex.: Onde este fone sai mais barato com entrega?';
    taskField.append(taskLabel, taskInput);

    const advancedDetails = el('details', 'advanced-box');
    advancedDetails.open = true;
    advancedDetails.append(el('summary', undefined, 'Opções avançadas (teto no backend)'));

    const budgetField = el('div', 'field');
    const budgetLabel = el(
      'label',
      undefined,
      `Teto de gasto em USDC (máximo global: ${deps.config.maxBudgetUsdc} · 0 desativa compras)`,
    );
    budgetLabel.htmlFor = 'budget-input';
    const budgetInput = el('input');
    budgetInput.id = 'budget-input';
    budgetInput.type = 'text';
    budgetInput.value = DEFAULT_BUDGET_USDC;
    budgetField.append(budgetLabel, budgetInput);
    advancedDetails.append(budgetField);

    const formActions = el('div', 'form-actions');
    const submitBtn = el('button', 'btn btn-primary', 'Enviar pedido');
    submitBtn.type = 'submit';
    submitBtn.dataset.testid = 'submit-task';

    const clearBtn = el('button', 'btn', 'Limpar consulta');
    clearBtn.type = 'button';
    clearBtn.dataset.testid = 'clear-query';
    formActions.append(submitBtn, clearBtn);

    form.append(taskField, advancedDetails, formActions);
    formCard.append(form);

    // --- Main 3: Painel auditável de resultado e gastos ---
    const resultCard = el('section', 'card');
    resultCard.dataset.testid = 'audit-panel';
    resultCard.append(el('h2', undefined, 'Painel Auditável de Resultado e Gastos'));
    const resultBody = el('div');
    resultCard.append(resultBody);

    mainCol.append(alertBox, formCard, resultCard);
    layout.append(sidebar, mainCol);
    shell.append(topbar, layout);
    root.append(shell);

    function renderError(): void {
      if (bannerError) {
        alertBox.hidden = false;
        alertBox.textContent = bannerError;
      } else {
        alertBox.hidden = true;
        alertBox.textContent = '';
      }
    }

    function redirectToExpiredLogin(message: string): void {
      cancelActivePolling();
      clearSession(deps.storage);
      walletBalance = null;
      walletLoadFailed = false;
      currentTask = null;
      submittedPromoStoreNames = null;
      bannerError = sanitizeUiError(message);
      renderLoginScreen();
    }

    function renderWalletChip(): void {
      walletChip.replaceChildren();

      if (walletBalance && evmAddressSchema.safeParse(walletBalance.address).success) {
        const addrLink = el(
          'a',
          'tx-link wallet-address',
          formatShortAddress(walletBalance.address),
        );
        addrLink.dataset.testid = 'wallet-address-link';
        addrLink.href = `https://sepolia.basescan.org/address/${walletBalance.address}`;
        addrLink.target = '_blank';
        addrLink.rel = 'noopener noreferrer';
        addrLink.title = walletBalance.address;

        const staleSuffix = walletLoadFailed ? ' (desatualizado)' : '';
        const balSpan = el(
          'span',
          'wallet-balance-text',
          `Saldo da carteira: ${formatDisplayUsdc(walletBalance.balanceUsdc)} USDC${staleSuffix}`,
        );
        balSpan.dataset.testid = 'wallet-balance';

        walletChip.append(addrLink, balSpan);
      } else {
        const loadingSpan = el(
          'span',
          'muted wallet-balance-text',
          isLoadingWallet
            ? 'Carregando saldo...'
            : walletLoadFailed
              ? 'Falha ao atualizar saldo'
              : 'Saldo indisponível',
        );
        loadingSpan.dataset.testid = 'wallet-balance';
        walletChip.append(loadingSpan);
      }

      const refreshBtn = el('button', 'btn btn-compact', isLoadingWallet ? '...' : 'Atualizar');
      refreshBtn.type = 'button';
      refreshBtn.dataset.testid = 'refresh-wallet-balance';
      refreshBtn.disabled = isLoadingWallet;
      refreshBtn.addEventListener('click', () => {
        void refreshWalletBalance();
      });
      walletChip.append(refreshBtn);
    }

    async function refreshWalletBalance(): Promise<void> {
      const session = getActiveSession(deps.storage);
      if (!session) {
        redirectToExpiredLogin('Sua sessão expirou. Faça login novamente no Cognito.');
        return;
      }

      isLoadingWallet = true;
      renderWalletChip();
      try {
        walletBalance = await deps.apiClient.fetchWalletBalance(session.accessToken);
        walletLoadFailed = false;
      } catch (error: unknown) {
        if (error instanceof SessionExpiredError) {
          redirectToExpiredLogin(error.message);
          return;
        }
        walletLoadFailed = true;
      } finally {
        isLoadingWallet = false;
        if (getActiveSession(deps.storage)) {
          renderWalletChip();
        }
      }
    }

    function handleApiFailure(error: unknown): void {
      if (error instanceof SessionExpiredError) {
        redirectToExpiredLogin(error.message);
        return;
      }
      bannerError = sanitizeUiError(error);
      renderError();
    }

    function renderStores(): void {
      storeList.replaceChildren();
      if (!catalog) {
        storeList.append(el('p', 'muted', 'Carregando lojas promocionais...'));
        return;
      }

      for (const store of catalog.stores) {
        const item = el('div', 'store-item');
        const header = el('div', 'store-item-header');

        const info = el('div');
        info.append(el('div', 'store-name', store.storeName), el('span', 'pill', store.badge));

        const toggleBtn = el(
          'button',
          store.enabled ? 'btn btn-primary' : 'btn',
          store.enabled ? 'Ativa' : 'Desativada',
        );
        toggleBtn.type = 'button';
        toggleBtn.setAttribute('role', 'switch');
        toggleBtn.setAttribute('aria-checked', String(store.enabled));
        toggleBtn.dataset.testid = `toggle-${store.storeId}`;
        toggleBtn.disabled = togglingStoreId !== null;

        toggleBtn.addEventListener('click', () => {
          void handleStoreToggle(store.storeId, !store.enabled);
        });

        header.append(info, toggleBtn);
        item.append(header, el('p', 'store-advantage', store.advantage));
        storeList.append(item);
      }
    }

    function renderPresets(): void {
      presetList.replaceChildren();
      for (const preset of BUYER_ORDER_PRESETS) {
        const btn = el('button', 'btn preset-btn');
        btn.type = 'button';
        btn.dataset.testid = `preset-${preset.id}`;
        btn.append(
          el('span', undefined, preset.label),
          el('span', 'preset-subtitle', preset.subtitle),
        );
        btn.addEventListener('click', () => {
          taskInput.value = preset.task;
          budgetInput.value = preset.budgetUsdc;
          bannerError = null;
          renderError();
        });
        presetList.append(btn);
      }
    }

    function renderAuditPanel(): void {
      resultBody.replaceChildren();
      if (!currentTask) {
        resultBody.append(
          el('p', 'muted', 'Nenhum pedido executado ainda. Escolha um atalho ou digite um pedido.'),
        );
        return;
      }

      const statusBadgeClass =
        currentTask.status === 'completed'
          ? 'pill pill-ok'
          : currentTask.status === 'failed'
            ? 'pill pill-danger'
            : 'pill pill-warn';

      const headerRow = el('div', 'decision-row');
      headerRow.append(
        el('span', statusBadgeClass, `Status: ${currentTask.status}`),
        el('span', 'muted', `Tarefa: ${currentTask.taskId}`),
      );
      resultBody.append(headerRow);

      // Snapshot imutável das lojas promocionais habilitadas no momento do envio
      const snapshotBox = el('p', 'muted snapshot-row');
      snapshotBox.dataset.testid = 'active-stores-snapshot';
      const activeNames =
        submittedPromoStoreNames && submittedPromoStoreNames.length > 0
          ? submittedPromoStoreNames.join(', ')
          : 'Nenhuma (apenas lojas base A e B)';
      snapshotBox.textContent = `Lojas promocionais ativas no envio: ${activeNames}`;
      resultBody.append(snapshotBox);

      const metrics = el('div', 'metrics-grid');
      const spentMetric = el('div', 'metric');
      spentMetric.dataset.testid = 'total-spent';
      spentMetric.append(
        el('div', 'metric-label', 'Total gasto (x402)'),
        el('div', 'metric-value', `${currentTask.totalSpentUsdc} USDC`),
      );

      const winnerMetric = el('div', 'metric');
      winnerMetric.dataset.testid = 'winning-store';
      const winnerText = currentTask.result?.winningStoreId ?? '—';
      const totalPriceText =
        currentTask.result?.winningTotalCents !== null &&
        currentTask.result?.winningTotalCents !== undefined
          ? ` (${formatBrlFromCents(currentTask.result.winningTotalCents)})`
          : '';
      winnerMetric.append(
        el('div', 'metric-label', 'Loja vencedora'),
        el('div', 'metric-value', `${winnerText}${totalPriceText}`),
      );

      metrics.append(spentMetric, winnerMetric);
      resultBody.append(metrics);

      const pendingUnits =
        currentTask.pendingReservedUsdc !== undefined
          ? parseUsdc(currentTask.pendingReservedUsdc)
          : 0n;
      const hasPendingReconciliation =
        pendingUnits > 0n ||
        currentTask.decisions.some((dec) => dec.decision === 'reconciliation_pending');

      if (hasPendingReconciliation) {
        const pendingLabel = currentTask.pendingReservedUsdc ?? '0';
        const reconciliationAlert = el(
          'div',
          'alert',
          `Reconciliação pendente: ${pendingLabel} USDC permanece reservado para evitar gasto duplo após resposta ambígua.`,
        );
        reconciliationAlert.dataset.testid = 'reconciliation-warning';
        resultBody.append(reconciliationAlert);
      }

      if (currentTask.result) {
        const answerBox = el('div', 'answer-content');
        answerBox.dataset.testid = 'task-answer';
        answerBox.append(renderFormattedAnswer(currentTask.result.answer));
        resultBody.append(answerBox);

        if (currentTask.result.paidDataImpact.length > 0) {
          resultBody.append(el('h3', undefined, 'Dados pagos que alteraram a resposta'));
          const impactList = el('ul');
          for (const entry of currentTask.result.paidDataImpact) {
            impactList.append(el('li', undefined, entry));
          }
          resultBody.append(impactList);
        }
      } else if (currentTask.errorMessage) {
        resultBody.append(el('div', 'alert', sanitizeUiError(currentTask.errorMessage)));
      }

      resultBody.append(el('h3', undefined, 'Trilha de decisões de pagamento'));
      const decisionList = el('div', 'decision-list');
      decisionList.dataset.testid = 'decision-trail';

      if (currentTask.decisions.length === 0) {
        decisionList.append(el('p', 'muted', 'Nenhuma compra x402 executada (gasto 0 USDC).'));
      } else {
        for (const dec of currentTask.decisions) {
          const card = el('div', 'decision-item');
          const row = el('div', 'decision-row');
          const badgeClass =
            dec.decision === 'confirmed' || dec.decision === 'approved'
              ? 'pill pill-ok'
              : dec.decision === 'blocked'
                ? 'pill pill-danger'
                : 'pill pill-warn';

          row.append(
            el('strong', undefined, `${dec.route} · ${dec.amountUsdc} USDC`),
            el(
              'span',
              badgeClass,
              dec.reasonCode ? `${dec.decision} (${dec.reasonCode})` : dec.decision,
            ),
          );
          card.append(row);

          if (dec.txHash && txHashSchema.safeParse(dec.txHash).success) {
            const txLink = el('a', 'tx-link', `Ver no BaseScan Sepolia: ${dec.txHash}`);
            txLink.dataset.testid = 'tx-link';
            txLink.href = `https://sepolia.basescan.org/tx/${dec.txHash}`;
            txLink.target = '_blank';
            txLink.rel = 'noopener noreferrer';
            card.append(txLink);
          }

          decisionList.append(card);
        }
      }

      resultBody.append(decisionList);
    }

    async function handleStoreToggle(storeId: PromotionalStoreId, enable: boolean): Promise<void> {
      const session = getActiveSession(deps.storage);
      if (!session) {
        redirectToExpiredLogin('Sua sessão expirou. Faça login novamente no Cognito.');
        return;
      }

      const currentIds = new Set<PromotionalStoreId>(catalog?.enabledStoreIds ?? []);
      if (enable) {
        currentIds.add(storeId);
      } else {
        currentIds.delete(storeId);
      }

      togglingStoreId = storeId;
      bannerError = null;
      renderError();
      renderStores();

      try {
        catalog = await deps.apiClient.updateCatalogStores([...currentIds], session.accessToken);
      } catch (error: unknown) {
        handleApiFailure(error);
      } finally {
        togglingStoreId = null;
        if (getActiveSession(deps.storage)) {
          renderStores();
        }
      }
    }

    authBtn.addEventListener('click', () => {
      cancelActivePolling();
      clearSession(deps.storage);
      walletBalance = null;
      walletLoadFailed = false;
      currentTask = null;
      submittedPromoStoreNames = null;
      bannerError = null;
      renderLoginScreen();
      navigate(buildLogoutUrl(deps.config));
    });

    clearBtn.addEventListener('click', () => {
      cancelActivePolling();
      submitBtn.disabled = false;
      taskInput.value = '';
      budgetInput.value = DEFAULT_BUDGET_USDC;
      currentTask = null;
      submittedPromoStoreNames = null;
      bannerError = null;
      renderError();
      renderAuditPanel();
    });

    form.addEventListener('submit', (event) => {
      event.preventDefault();
      void (async () => {
        const session = getActiveSession(deps.storage);
        if (!session) {
          redirectToExpiredLogin('Sua sessão expirou. Faça login novamente no Cognito.');
          return;
        }

        const taskText = taskInput.value.trim();
        const budgetText = budgetInput.value.trim();
        if (taskText.length === 0) {
          bannerError = 'Digite um pedido antes de enviar.';
          renderError();
          return;
        }

        cancelActivePolling();
        const controller = new AbortController();
        activePollController = controller;

        submittedPromoStoreNames = catalog
          ? catalog.stores.filter((store) => store.enabled).map((store) => store.storeName)
          : [];
        submitBtn.disabled = true;
        bannerError = null;
        renderError();

        try {
          const accepted = await deps.apiClient.createTask(
            { task: taskText, budgetUsdc: budgetText },
            session.accessToken,
          );
          if (controller.signal.aborted) {
            return;
          }

          await deps.apiClient.pollTaskUntilDone(accepted.taskId, session.accessToken, {
            ...(deps.pollIntervalMs !== undefined ? { intervalMs: deps.pollIntervalMs } : {}),
            signal: controller.signal,
            onUpdate: (status) => {
              if (controller.signal.aborted) return;
              currentTask = status;
              renderAuditPanel();
            },
          });

          // Atualiza automaticamente o saldo da carteira KMS após a conclusão da tarefa
          await refreshWalletBalance();
        } catch (error: unknown) {
          if (error instanceof PollingCancelledError || controller.signal.aborted) {
            return;
          }
          handleApiFailure(error);
        } finally {
          if (activePollController === controller) {
            activePollController = null;
            if (getActiveSession(deps.storage)) {
              submitBtn.disabled = false;
            }
          }
        }
      })();
    });

    renderPresets();
    renderStores();
    renderWalletChip();
    renderAuditPanel();

    return Promise.all([
      deps.apiClient
        .fetchCatalogStores()
        .then((loaded) => {
          catalog = loaded;
          if (getActiveSession(deps.storage)) {
            renderStores();
          }
        })
        .catch((error: unknown) => {
          handleApiFailure(error);
        }),
      refreshWalletBalance(),
    ]).then(() => undefined);
  }

  if (!getActiveSession(deps.storage)) {
    renderLoginScreen();
    return { ready: Promise.resolve() };
  }

  return { ready: renderAuthenticatedApp() };
}
