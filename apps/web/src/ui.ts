import {
  DEFAULT_BUDGET_USDC,
  formatBrlFromCents,
  type CatalogStoresResponse,
  type PromotionalStoreId,
  type TaskStatusResponse,
} from '@agentic-shop/shared';
import { SessionExpiredError, sanitizeUiError, type WebApiClient } from './api.js';
import {
  buildLogoutUrl,
  clearSession,
  createLoginRedirectUrl,
  getActiveSession,
  type SessionStorageLike,
} from './auth.js';
import type { WebConfig } from './config.js';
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

/**
 * Monta a interface interativa do Agentic Shop com:
 * - Login Cognito Hosted UI (Authorization Code + PKCE)
 * - Barra lateral: switches de Lojas Promocionais + atalhos de pedido do comprador
 * - Chat + Opções avançadas (`budgetUsdc` separado do texto do prompt)
 * - Painel auditável de decisão, loja vencedora, dados pagos, total gasto em USDC e trilha x402
 */
export function mountApp(root: HTMLElement, deps: MountAppDeps): { readonly ready: Promise<void> } {
  const navigate =
    deps.navigate ??
    ((url: string) => {
      window.location.assign(url);
    });

  let catalog: CatalogStoresResponse | null = null;
  let currentTask: TaskStatusResponse | null = null;
  let bannerError: string | null = null;
  let isSubmitting = false;
  let togglingStoreId: PromotionalStoreId | null = null;

  root.replaceChildren();
  const shell = el('div', 'app-shell');

  // Topbar
  const topbar = el('header', 'topbar');
  const title = el('h1', undefined, 'Agentic Shop · Compras x402');
  const topbarMeta = el('div', 'topbar-meta');
  const networkBadge = el('span', 'pill', 'Base Sepolia (eip155:84532)');
  const authBadge = el('span', 'pill');
  const authBtn = el('button', 'btn btn-primary');
  authBtn.type = 'button';
  authBtn.dataset.testid = 'auth-action';
  topbarMeta.append(networkBadge, authBadge, authBtn);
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
  taskInput.placeholder = 'Ex.: Onde este fone sai mais barato com entrega no CEP 01310100?';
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

  const submitBtn = el('button', 'btn btn-primary', 'Enviar pedido');
  submitBtn.type = 'submit';
  submitBtn.dataset.testid = 'submit-task';

  form.append(taskField, advancedDetails, submitBtn);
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

  function renderAuth(): void {
    const session = getActiveSession(deps.storage);
    if (session) {
      authBadge.className = 'pill pill-ok';
      authBadge.textContent = 'Sessão Cognito ativa';
      authBtn.textContent = 'Sair';
    } else {
      authBadge.className = 'pill pill-warn';
      authBadge.textContent = 'Não autenticado';
      authBtn.textContent = 'Entrar com Cognito';
    }
    submitBtn.disabled = isSubmitting;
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

    if (currentTask.result) {
      const answerBox = el('p');
      answerBox.dataset.testid = 'task-answer';
      answerBox.textContent = currentTask.result.answer;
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

        if (dec.txHash) {
          const txLink = el('a', 'tx-link', `tx: ${dec.txHash}`);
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

  function handleApiFailure(error: unknown): void {
    if (error instanceof SessionExpiredError) {
      clearSession(deps.storage);
      renderAuth();
    }
    bannerError = sanitizeUiError(error);
    renderError();
  }

  async function handleStoreToggle(storeId: PromotionalStoreId, enable: boolean): Promise<void> {
    const session = getActiveSession(deps.storage);
    if (!session) {
      bannerError = 'Faça login no Cognito para habilitar ou desabilitar lojas promocionais.';
      renderError();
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
      renderStores();
    }
  }

  authBtn.addEventListener('click', () => {
    const session = getActiveSession(deps.storage);
    if (session) {
      clearSession(deps.storage);
      renderAuth();
      navigate(buildLogoutUrl(deps.config));
      return;
    }
    void createLoginRedirectUrl(deps.config, deps.storage)
      .then((url) => {
        navigate(url);
      })
      .catch((error: unknown) => {
        bannerError = sanitizeUiError(error);
        renderError();
      });
  });

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void (async () => {
      const session = getActiveSession(deps.storage);
      if (!session) {
        bannerError = 'Faça login no Cognito antes de enviar pedidos ao agente comprador.';
        renderError();
        return;
      }

      const taskText = taskInput.value.trim();
      const budgetText = budgetInput.value.trim();
      if (taskText.length === 0) {
        bannerError = 'Digite um pedido antes de enviar.';
        renderError();
        return;
      }

      isSubmitting = true;
      bannerError = null;
      renderError();
      renderAuth();

      try {
        const accepted = await deps.apiClient.createTask(
          { task: taskText, budgetUsdc: budgetText },
          session.accessToken,
        );

        await deps.apiClient.pollTaskUntilDone(accepted.taskId, session.accessToken, {
          ...(deps.pollIntervalMs !== undefined ? { intervalMs: deps.pollIntervalMs } : {}),
          onUpdate: (status) => {
            currentTask = status;
            renderAuditPanel();
          },
        });
      } catch (error: unknown) {
        handleApiFailure(error);
      } finally {
        isSubmitting = false;
        renderAuth();
      }
    })();
  });

  renderAuth();
  renderPresets();
  renderStores();
  renderAuditPanel();

  const ready = deps.apiClient
    .fetchCatalogStores()
    .then((loaded) => {
      catalog = loaded;
      renderStores();
    })
    .catch((error: unknown) => {
      bannerError = sanitizeUiError(error);
      renderError();
    });

  return { ready };
}
