export interface WorkerStubResult {
  readonly status: 'not_implemented';
}

/**
 * Stub mínimo de entrypoint para bundling esbuild no PR 4 (infra).
 * Será substituído pelo worker do agente comprador (Bedrock + KMS + x402) no PR 5.
 */
export function handler(): Promise<WorkerStubResult> {
  return Promise.resolve({ status: 'not_implemented' });
}
