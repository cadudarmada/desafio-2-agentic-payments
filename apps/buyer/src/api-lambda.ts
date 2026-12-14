export interface StubHttpResponse {
  readonly statusCode: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

/**
 * Stub mínimo de entrypoint para bundling esbuild no PR 4 (infra).
 * Será substituído pela API Hono do buyer (POST /tasks, GET /tasks/:id) no PR 6.
 */
export function handler(): Promise<StubHttpResponse> {
  return Promise.resolve({
    statusCode: 501,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ error: 'NOT_IMPLEMENTED', message: 'Buyer API pending PR 6' }),
  });
}
