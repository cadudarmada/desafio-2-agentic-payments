import './styles.css';
import { createWebApiClient, sanitizeUiError } from './api.js';
import { handleCognitoCallback } from './auth.js';
import { loadWebConfig } from './config.js';
import { mountApp } from './ui.js';

export async function bootstrapApp(
  root: HTMLElement,
  env: Readonly<Record<string, unknown>>,
): Promise<void> {
  try {
    const config = loadWebConfig(env);

    if (window.location.search.includes('code=') || window.location.search.includes('error=')) {
      try {
        await handleCognitoCallback({
          config,
          search: window.location.search,
          storage: window.sessionStorage,
        });
      } finally {
        window.history.replaceState({}, document.title, window.location.pathname);
      }
    }

    const apiClient = createWebApiClient({ apiBaseUrl: config.apiBaseUrl });
    await mountApp(root, {
      config,
      apiClient,
      storage: window.sessionStorage,
    }).ready;
  } catch (error: unknown) {
    const fallback = document.createElement('div');
    fallback.className = 'alert';
    fallback.textContent = `Falha na inicialização: ${sanitizeUiError(error)}`;
    root.replaceChildren(fallback);
  }
}

/* v8 ignore next 4 -- entrypoint de navegador ao carregar index.html */
const mountNode =
  typeof document !== 'undefined' ? document.querySelector<HTMLElement>('#app') : null;
if (mountNode) {
  void bootstrapApp(mountNode, import.meta.env);
}
