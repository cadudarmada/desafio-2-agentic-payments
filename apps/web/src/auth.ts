import { z } from 'zod';
import type { WebConfig } from './config.js';

export const PKCE_VERIFIER_STORAGE_KEY = 'agentic_shop_pkce_verifier' as const;
export const PKCE_STATE_STORAGE_KEY = 'agentic_shop_pkce_state' as const;
export const AUTH_SESSION_STORAGE_KEY = 'agentic_shop_auth_session' as const;

const SESSION_EXPIRY_SKEW_MS = 10_000;

export interface SessionStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const tokenEndpointResponseSchema = z.object({
  access_token: z.string().min(1),
  token_type: z.string().min(1),
  expires_in: z.number().int().positive(),
});

const storedSessionSchema = z
  .object({
    accessToken: z.string().min(1),
    expiresAtMs: z.number().int().positive(),
  })
  .strict();

export type AuthSession = z.infer<typeof storedSessionSchema>;

let inMemorySession: AuthSession | null = null;

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCodePoint(byte);
  }
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

/** Gera string criptograficamente aleatória compatível com PKCE RFC 7636. */
export function generateRandomBase64Url(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  globalThis.crypto.getRandomValues(bytes);
  return toBase64Url(bytes);
}

/** Calcula `BASE64URL(SHA-256(verifier))` usando Web Crypto API. */
export async function computePkceChallenge(verifier: string): Promise<string> {
  const encoded = new TextEncoder().encode(verifier);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', encoded);
  return toBase64Url(new Uint8Array(digest));
}

/**
 * Inicia fluxo Cognito Hosted UI (Authorization Code + PKCE S256, sem client_secret).
 * Persiste `verifier` e `state` exclusivamente em `sessionStorage` (nunca `localStorage`).
 */
export async function createLoginRedirectUrl(
  config: WebConfig,
  storage: SessionStorageLike,
): Promise<string> {
  const verifier = generateRandomBase64Url(32);
  const state = generateRandomBase64Url(16);
  const challenge = await computePkceChallenge(verifier);

  storage.setItem(PKCE_VERIFIER_STORAGE_KEY, verifier);
  storage.setItem(PKCE_STATE_STORAGE_KEY, state);

  const url = new URL(`${config.cognitoDomain}/oauth2/authorize`);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', config.cognitoClientId);
  url.searchParams.set('redirect_uri', config.cognitoRedirectUri);
  url.searchParams.set('scope', 'openid email profile');
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('state', state);
  return url.toString();
}

export function buildLogoutUrl(config: WebConfig): string {
  const url = new URL(`${config.cognitoDomain}/logout`);
  url.searchParams.set('client_id', config.cognitoClientId);
  url.searchParams.set('logout_uri', config.cognitoRedirectUri);
  return url.toString();
}

export function saveSession(session: AuthSession, storage: SessionStorageLike): void {
  const validated = storedSessionSchema.parse(session);
  inMemorySession = validated;
  storage.setItem(AUTH_SESSION_STORAGE_KEY, JSON.stringify(validated));
}

export function clearSession(storage: SessionStorageLike): void {
  inMemorySession = null;
  storage.removeItem(AUTH_SESSION_STORAGE_KEY);
  storage.removeItem(PKCE_VERIFIER_STORAGE_KEY);
  storage.removeItem(PKCE_STATE_STORAGE_KEY);
}

/**
 * Retorna a sessão ativa (memória ou `sessionStorage`) se ainda não estiver expirada.
 * Sessões expiradas ou corrompidas são removidas imediatamente.
 */
export function getActiveSession(
  storage: SessionStorageLike,
  nowMs: () => number = () => Date.now(),
): AuthSession | null {
  let candidate = inMemorySession;
  if (!candidate) {
    const raw = storage.getItem(AUTH_SESSION_STORAGE_KEY);
    if (!raw) return null;
    try {
      candidate = storedSessionSchema.parse(JSON.parse(raw));
      inMemorySession = candidate;
    } catch {
      clearSession(storage);
      return null;
    }
  }

  if (candidate.expiresAtMs - SESSION_EXPIRY_SKEW_MS <= nowMs()) {
    clearSession(storage);
    return null;
  }

  return candidate;
}

/**
 * Conclui o callback `?code=...&state=...` trocando o código por `access_token` via PKCE.
 */
export async function handleCognitoCallback(params: {
  readonly config: WebConfig;
  readonly search: string;
  readonly storage: SessionStorageLike;
  readonly fetchImpl?: typeof globalThis.fetch;
  readonly nowMs?: () => number;
}): Promise<AuthSession | null> {
  const query = new URLSearchParams(params.search);
  const errorParam = query.get('error');
  if (errorParam) {
    clearSession(params.storage);
    throw new Error('Autenticação cancelada ou recusada pelo Cognito.');
  }

  const code = query.get('code');
  if (!code) {
    return null;
  }

  const returnedState = query.get('state');
  const expectedState = params.storage.getItem(PKCE_STATE_STORAGE_KEY);
  const verifier = params.storage.getItem(PKCE_VERIFIER_STORAGE_KEY);
  params.storage.removeItem(PKCE_STATE_STORAGE_KEY);
  params.storage.removeItem(PKCE_VERIFIER_STORAGE_KEY);

  if (!returnedState || !expectedState || returnedState !== expectedState || !verifier) {
    clearSession(params.storage);
    throw new Error('Estado PKCE inválido ou expirado. Tente fazer login novamente.');
  }

  const fetchImpl = params.fetchImpl ?? globalThis.fetch;
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: params.config.cognitoClientId,
    code,
    redirect_uri: params.config.cognitoRedirectUri,
    code_verifier: verifier,
  });

  const response = await fetchImpl(`${params.config.cognitoDomain}/oauth2/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });

  if (!response.ok) {
    clearSession(params.storage);
    throw new Error(`Falha ao trocar código OAuth (HTTP ${String(response.status)}).`);
  }

  const parsed = tokenEndpointResponseSchema.parse(await response.json());
  const nowMs = params.nowMs ?? (() => Date.now());
  const session: AuthSession = {
    accessToken: parsed.access_token,
    expiresAtMs: nowMs() + parsed.expires_in * 1000,
  };
  saveSession(session, params.storage);
  return session;
}
