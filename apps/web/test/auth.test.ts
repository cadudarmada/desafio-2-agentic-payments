// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AUTH_SESSION_STORAGE_KEY,
  PKCE_STATE_STORAGE_KEY,
  PKCE_VERIFIER_STORAGE_KEY,
  buildLogoutUrl,
  clearSession,
  computePkceChallenge,
  createLoginRedirectUrl,
  getActiveSession,
  handleCognitoCallback,
  saveSession,
} from '../src/auth.js';
import { loadWebConfig, stripTrailingSlashes } from '../src/config.js';

const BASE_ENV = {
  VITE_API_BASE_URL: 'https://api.example.test////',
  VITE_COGNITO_DOMAIN: 'agentic-shop.auth.us-east-1.amazoncognito.com///',
  VITE_COGNITO_CLIENT_ID: 'spa-client-id-123',
  VITE_COGNITO_REDIRECT_URI: 'http://localhost:5173///',
  VITE_MAX_BUDGET_USDC: '0.10',
};

describe('web config & PKCE Cognito auth', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
    clearSession(window.sessionStorage);
  });

  it('validates VITE_* config with Zod and strips trailing slashes linearly', () => {
    expect(stripTrailingSlashes('https://x.test////')).toBe('https://x.test');
    expect(stripTrailingSlashes('')).toBe('');

    const cfg = loadWebConfig(BASE_ENV);
    expect(cfg).toEqual({
      apiBaseUrl: 'https://api.example.test',
      cognitoDomain: 'https://agentic-shop.auth.us-east-1.amazoncognito.com',
      cognitoClientId: 'spa-client-id-123',
      cognitoRedirectUri: 'http://localhost:5173',
      maxBudgetUsdc: '0.10',
    });

    expect(() =>
      loadWebConfig({
        ...BASE_ENV,
        VITE_COGNITO_DOMAIN: 'http://insecure.example.test',
      }),
    ).toThrow();

    expect(() =>
      loadWebConfig({
        ...BASE_ENV,
        VITE_MAX_BUDGET_USDC: '-0.01',
      }),
    ).toThrow();
  });

  it('creates PKCE S256 login URL using Web Crypto and sessionStorage (never localStorage)', async () => {
    const cfg = loadWebConfig(BASE_ENV);
    const loginUrl = await createLoginRedirectUrl(cfg, window.sessionStorage);
    const parsed = new URL(loginUrl);

    expect(parsed.origin).toBe('https://agentic-shop.auth.us-east-1.amazoncognito.com');
    expect(parsed.pathname).toBe('/oauth2/authorize');
    expect(parsed.searchParams.get('response_type')).toBe('code');
    expect(parsed.searchParams.get('client_id')).toBe('spa-client-id-123');
    expect(parsed.searchParams.get('code_challenge_method')).toBe('S256');

    const verifier = window.sessionStorage.getItem(PKCE_VERIFIER_STORAGE_KEY);
    const state = window.sessionStorage.getItem(PKCE_STATE_STORAGE_KEY);
    expect(verifier).toBeTruthy();
    expect(state).toBe(parsed.searchParams.get('state'));
    expect(parsed.searchParams.get('code_challenge')).toBe(
      await computePkceChallenge(verifier ?? ''),
    );

    // Nunca armazena nada em localStorage
    expect(window.localStorage.length).toBe(0);

    const logoutUrl = new URL(buildLogoutUrl(cfg));
    expect(logoutUrl.pathname).toBe('/logout');
    expect(logoutUrl.searchParams.get('logout_uri')).toBe('http://localhost:5173');
  });

  it('completes OAuth callback without client_secret, validates expiry and rejects bad state', async () => {
    const cfg = loadWebConfig(BASE_ENV);
    const loginUrl = await createLoginRedirectUrl(cfg, window.sessionStorage);
    const state = new URL(loginUrl).searchParams.get('state') ?? '';
    const verifier = window.sessionStorage.getItem(PKCE_VERIFIER_STORAGE_KEY) ?? '';

    const fetchMock = vi.fn((_input: string | URL | Request, init?: RequestInit) => {
      const rawBody = typeof init?.body === 'string' ? init.body : '';
      const formBody = new URLSearchParams(rawBody);
      expect(formBody.get('grant_type')).toBe('authorization_code');
      expect(formBody.get('code')).toBe('auth-code-xyz');
      expect(formBody.get('code_verifier')).toBe(verifier);
      expect(formBody.has('client_secret')).toBe(false);

      return Promise.resolve(
        new Response(
          JSON.stringify({
            access_token: 'cognito-access-jwt',
            token_type: 'Bearer',
            expires_in: 3600,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
    });

    const session = await handleCognitoCallback({
      config: cfg,
      search: `?code=auth-code-xyz&state=${encodeURIComponent(state)}`,
      storage: window.sessionStorage,
      fetchImpl: fetchMock,
      nowMs: () => 1_700_000_000_000,
    });

    expect(session?.accessToken).toBe('cognito-access-jwt');
    expect(window.sessionStorage.getItem(PKCE_VERIFIER_STORAGE_KEY)).toBeNull();
    expect(window.localStorage.length).toBe(0);

    // Sessão ativa antes da expiração
    expect(getActiveSession(window.sessionStorage, () => 1_700_000_100_000)?.accessToken).toBe(
      'cognito-access-jwt',
    );
    // Sessão expirada é limpa automaticamente
    expect(getActiveSession(window.sessionStorage, () => 1_700_003_600_000)).toBeNull();
    expect(window.sessionStorage.getItem(AUTH_SESSION_STORAGE_KEY)).toBeNull();

    // State inválido ou erro do Cognito
    await expect(
      handleCognitoCallback({
        config: cfg,
        search: '?code=abc&state=tampered',
        storage: window.sessionStorage,
      }),
    ).rejects.toThrow(/PKCE inválido/);

    await expect(
      handleCognitoCallback({
        config: cfg,
        search: '?error=access_denied',
        storage: window.sessionStorage,
      }),
    ).rejects.toThrow(/recusada/);

    // Sem código retorna null
    expect(
      await handleCognitoCallback({
        config: cfg,
        search: '',
        storage: window.sessionStorage,
      }),
    ).toBeNull();

    // Sessão corrompida no sessionStorage é descartada
    clearSession(window.sessionStorage);
    window.sessionStorage.setItem(AUTH_SESSION_STORAGE_KEY, '{broken');
    expect(getActiveSession(window.sessionStorage)).toBeNull();

    saveSession({ accessToken: 'tok', expiresAtMs: 2_000_000_000_000 }, window.sessionStorage);
    clearSession(window.sessionStorage);
    expect(getActiveSession(window.sessionStorage, () => 1_700_000_000_000)).toBeNull();
  });
});
