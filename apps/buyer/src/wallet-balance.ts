import {
  BASE_SEPOLIA_USDC_ASSET,
  formatUsdc,
  walletBalanceResponseSchema,
  type WalletBalanceResponse,
} from '@agentic-shop/shared';
import { GetPublicKeyCommand } from '@aws-sdk/client-kms';
import { encodeFunctionData, parseAbi, type Address } from 'viem';
import { deriveAddressFromSpkiDer, type KmsSignerClient } from './kms-signer.js';
import type { FetchLike } from './x402-client.js';

export const DEFAULT_BASE_SEPOLIA_RPC_URL = 'https://sepolia.base.org' as const;
export const DEFAULT_RPC_TIMEOUT_MS = 5_000;

const ERC20_BALANCE_OF_ABI = parseAbi(['function balanceOf(address owner) view returns (uint256)']);

export interface WalletBalanceReader {
  getBalance(): Promise<WalletBalanceResponse>;
}

export interface CreateKmsWalletBalanceReaderParams {
  readonly kmsKeyId: string;
  readonly kmsClient: Pick<KmsSignerClient, 'send'>;
  readonly rpcUrl?: string;
  readonly usdcAssetAddress?: Address;
  readonly fetchImpl?: FetchLike;
  readonly timeoutMs?: number;
}

interface JsonRpcResponse {
  readonly result?: unknown;
  readonly error?: { readonly message?: unknown };
}

/**
 * Lê apenas a chave pública via `kms:GetPublicKey` (nunca `kms:Sign`) e consulta
 * `balanceOf(address)` no contrato USDC da Base Sepolia via JSON-RPC `eth_call`.
 */
export function createKmsWalletBalanceReader(
  params: CreateKmsWalletBalanceReaderParams,
): WalletBalanceReader {
  const rpcUrl = params.rpcUrl ?? DEFAULT_BASE_SEPOLIA_RPC_URL;
  const usdcAssetAddress = params.usdcAssetAddress ?? BASE_SEPOLIA_USDC_ASSET;
  const fetchImpl = params.fetchImpl ?? globalThis.fetch;
  const timeoutMs = params.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;

  let cachedAddress: Address | undefined;

  async function resolvePublicAddress(): Promise<Address> {
    if (cachedAddress) return cachedAddress;
    const response = await params.kmsClient.send(
      new GetPublicKeyCommand({ KeyId: params.kmsKeyId }),
    );
    if (!response.PublicKey) {
      throw new Error('AWS KMS GetPublicKey returned empty PublicKey');
    }
    cachedAddress = deriveAddressFromSpkiDer(response.PublicKey);
    return cachedAddress;
  }

  return {
    async getBalance(): Promise<WalletBalanceResponse> {
      const address = await resolvePublicAddress();
      const callData = encodeFunctionData({
        abi: ERC20_BALANCE_OF_ABI,
        functionName: 'balanceOf',
        args: [address],
      });

      const rpcResponse = await fetchImpl(rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'eth_call',
          params: [{ to: usdcAssetAddress, data: callData }, 'latest'],
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (!rpcResponse.ok) {
        throw new Error(`Base Sepolia RPC error: HTTP ${String(rpcResponse.status)}`);
      }

      const payload = (await rpcResponse.json()) as JsonRpcResponse;
      if (payload.error) {
        throw new Error('Base Sepolia RPC returned error on eth_call');
      }
      if (typeof payload.result !== 'string' || !/^0x[0-9a-fA-F]+$/.test(payload.result)) {
        throw new Error('Base Sepolia RPC returned invalid hex balance result');
      }

      const balanceUnits = BigInt(payload.result);
      return walletBalanceResponseSchema.parse({
        address,
        balanceUsdc: formatUsdc(balanceUnits),
        network: 'base-sepolia',
      });
    },
  };
}
