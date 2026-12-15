import { generateKeyPairSync } from 'node:crypto';
import {
  BASE_SEPOLIA_USDC_ASSET,
  parseUsdc,
  walletBalanceResponseSchema,
} from '@agentic-shop/shared';
import { GetPublicKeyCommand } from '@aws-sdk/client-kms';
import { describe, expect, it, vi } from 'vitest';
import { createBuyerApiApp } from '../src/api.js';
import type { AccessTokenVerifier } from '../src/auth.js';
import { deriveAddressFromSpkiDer, type KmsSignerClient } from '../src/kms-signer.js';
import { createKmsWalletBalanceReader } from '../src/wallet-balance.js';
import { InMemoryBuyerRepository } from './helpers.js';

function makeVerifier(validToken: string): AccessTokenVerifier {
  return {
    verify(token: string) {
      if (token === validToken) {
        return Promise.resolve({ sub: 'user-1' });
      }
      return Promise.reject(new Error('Unauthorized'));
    },
  };
}

describe('GET /wallet/balance & createKmsWalletBalanceReader', () => {
  it('derives public address from KMS GetPublicKey, queries Base Sepolia USDC balanceOf via RPC and caches public key', async () => {
    const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'secp256k1' });
    const spkiDer = new Uint8Array(publicKey.export({ type: 'spki', format: 'der' }));
    const expectedAddress = deriveAddressFromSpkiDer(spkiDer);

    const kmsSendMock = vi.fn((cmd: unknown) => {
      expect(cmd).toBeInstanceOf(GetPublicKeyCommand);
      return Promise.resolve({ PublicKey: spkiDer });
    });

    // 19.95 USDC = 19_950_000 = 0x13069b0
    const fetchMock = vi.fn((_input: string | URL, init?: RequestInit) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
        method?: string;
        params?: [{ to?: string; data?: string }, string];
      };
      expect(body.method).toBe('eth_call');
      expect(body.params?.[0].to?.toLowerCase()).toBe(BASE_SEPOLIA_USDC_ASSET.toLowerCase());
      expect(body.params?.[0].data?.startsWith('0x70a08231')).toBe(true);

      return Promise.resolve(
        new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: '0x00000000000000000000000000000000000000000000000000000000013069b0',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
    });

    const reader = createKmsWalletBalanceReader({
      kmsKeyId: 'arn:aws:kms:us-east-1:123456789012:key/test-key',
      kmsClient: { send: kmsSendMock } as unknown as Pick<KmsSignerClient, 'send'>,
      rpcUrl: 'https://rpc.example.test',
      fetchImpl: fetchMock,
    });

    const first = await reader.getBalance();
    expect(walletBalanceResponseSchema.parse(first)).toEqual({
      address: expectedAddress,
      balanceUsdc: '19.95',
      network: 'base-sepolia',
    });

    // Segunda consulta reutiliza o endereço em cache (sem chamar KMS novamente)
    await reader.getBalance();
    expect(kmsSendMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('rejects empty KMS key, RPC HTTP error, RPC JSON error and malformed hex result', async () => {
    const emptyKms = createKmsWalletBalanceReader({
      kmsKeyId: 'key-1',
      kmsClient: {
        send: vi.fn(() => Promise.resolve({ PublicKey: undefined })),
      } as unknown as Pick<KmsSignerClient, 'send'>,
    });
    await expect(emptyKms.getBalance()).rejects.toThrow(/empty PublicKey/);

    const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'secp256k1' });
    const spkiDer = new Uint8Array(publicKey.export({ type: 'spki', format: 'der' }));
    const okKms = {
      send: vi.fn(() => Promise.resolve({ PublicKey: spkiDer })),
    } as unknown as Pick<KmsSignerClient, 'send'>;

    const httpFail = createKmsWalletBalanceReader({
      kmsKeyId: 'key-1',
      kmsClient: okKms,
      fetchImpl: () => Promise.resolve(new Response('err', { status: 503 })),
    });
    await expect(httpFail.getBalance()).rejects.toThrow(/HTTP 503/);

    const rpcErr = createKmsWalletBalanceReader({
      kmsKeyId: 'key-1',
      kmsClient: okKms,
      fetchImpl: () =>
        Promise.resolve(new Response(JSON.stringify({ error: { message: 'reverted' } }))),
    });
    await expect(rpcErr.getBalance()).rejects.toThrow(/RPC returned error/);

    const badHex = createKmsWalletBalanceReader({
      kmsKeyId: 'key-1',
      kmsClient: okKms,
      fetchImpl: () => Promise.resolve(new Response(JSON.stringify({ result: 'not-hex' }))),
    });
    await expect(badHex.getBalance()).rejects.toThrow(/invalid hex/);
  });

  it('exposes GET /wallet/balance protected by Cognito JWT (401/200/502/503)', async () => {
    const repo = new InMemoryBuyerRepository();
    const getBalance = vi.fn(() =>
      Promise.resolve({
        address: '0x4e4eF2C5723B8bCAA086D31Db1B3b608e8930a74',
        balanceUsdc: '20',
        network: 'base-sepolia' as const,
      }),
    );

    const app = createBuyerApiApp({
      repository: repo,
      tokenVerifier: makeVerifier('valid-access-token'),
      workerDispatcher: { dispatch: vi.fn(() => Promise.resolve()) },
      maxGlobalBudgetUnits: parseUsdc('0.10'),
      walletBalanceReader: { getBalance },
    });

    // Sem token -> 401
    expect((await app.request('/wallet/balance')).status).toBe(401);
    expect(getBalance).not.toHaveBeenCalled();

    // Com token válido -> 200
    const res = await app.request('/wallet/balance', {
      headers: { authorization: 'Bearer valid-access-token' },
    });
    expect(res.status).toBe(200);
    expect(walletBalanceResponseSchema.parse(await res.json())).toEqual({
      address: '0x4e4eF2C5723B8bCAA086D31Db1B3b608e8930a74',
      balanceUsdc: '20',
      network: 'base-sepolia',
    });

    // Erro no reader -> 502
    getBalance.mockRejectedValueOnce(new Error('RPC timeout'));
    expect(
      (
        await app.request('/wallet/balance', {
          headers: { authorization: 'Bearer valid-access-token' },
        })
      ).status,
    ).toBe(502);

    // Sem reader configurado -> 503
    const appNoWallet = createBuyerApiApp({
      repository: repo,
      tokenVerifier: makeVerifier('valid-access-token'),
      workerDispatcher: { dispatch: vi.fn(() => Promise.resolve()) },
      maxGlobalBudgetUnits: parseUsdc('0.10'),
    });
    expect(
      (
        await appNoWallet.request('/wallet/balance', {
          headers: { authorization: 'Bearer valid-access-token' },
        })
      ).status,
    ).toBe(503);
  });
});
