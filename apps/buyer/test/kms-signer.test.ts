import { createHash, createSign, generateKeyPairSync } from 'node:crypto';
import { GetPublicKeyCommand, SignCommand } from '@aws-sdk/client-kms';
import { recoverAddress, toHex, type Hex } from 'viem';
import { describe, expect, it, vi } from 'vitest';
import {
  SECP256K1_HALF_N,
  SECP256K1_N,
  createKmsEvmSigner,
  derSignatureToEthereumSignature,
  deriveAddressFromSpkiDer,
  extractSecp256k1PublicKeyFromSpki,
  normalizeLowS,
  parseDerEcdsaSignature,
  type KmsSignerClient,
} from '../src/kms-signer.js';

function encodeDerInteger(value: bigint): Uint8Array {
  let hex = value.toString(16);
  if (hex.length % 2 !== 0) hex = `0${hex}`;
  const raw = Buffer.from(hex, 'hex');
  const needsLeadingZero = (raw[0] ?? 0) >= 0x80;
  const payload = needsLeadingZero ? Buffer.concat([Buffer.from([0x00]), raw]) : raw;
  return Buffer.concat([Buffer.from([0x02, payload.length]), payload]);
}

function encodeDerSequence(r: bigint, s: bigint): Uint8Array {
  const rPart = encodeDerInteger(r);
  const sPart = encodeDerInteger(s);
  const body = Buffer.concat([rPart, sPart]);
  return Buffer.concat([Buffer.from([0x30, body.length]), body]);
}

describe('KMS secp256k1 SPKI & DER signature conversion', () => {
  it('derives EIP-55 EVM address from SPKI DER and recovers exact signer from real ECDSA DER (low-s and high-s)', async () => {
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'secp256k1' });
    const spkiDer = new Uint8Array(publicKey.export({ type: 'spki', format: 'der' }));

    const uncompressed = extractSecp256k1PublicKeyFromSpki(spkiDer);
    expect(uncompressed).toHaveLength(65);
    expect(uncompressed[0]).toBe(0x04);

    const derivedAddress = deriveAddressFromSpkiDer(spkiDer);
    expect(derivedAddress).toMatch(/^0x[a-fA-F0-9]{40}$/);

    // Vetor real: assinatura DER de SHA-256(message) == assinatura KMS de digest SHA-256(message)
    const message = Buffer.from('agentic-shop-x402-kms-test-vector');
    const digest: Hex = toHex(createHash('sha256').update(message).digest());
    const derSignature = new Uint8Array(createSign('sha256').update(message).sign(privateKey));

    const { r, s } = parseDerEcdsaSignature(derSignature);
    const lowS = normalizeLowS(s);
    expect(lowS <= SECP256K1_HALF_N).toBe(true);

    // Testa tanto com o DER original quanto forçando um DER com high-s (SECP256K1_N - lowS)
    const highSDer = encodeDerSequence(r, SECP256K1_N - lowS);

    for (const candidateDer of [derSignature, highSDer]) {
      const evmSig = await derSignatureToEthereumSignature(digest, candidateDer, derivedAddress);
      expect(evmSig).toMatch(/^0x[a-fA-F0-9]{130}$/);
      const recovered = await recoverAddress({ hash: digest, signature: evmSig });
      expect(recovered).toBe(derivedAddress);
    }
  });

  it('rejects malformed SPKI DER, malformed DER signatures, out-of-range s and wrong expected address', async () => {
    expect(() => extractSecp256k1PublicKeyFromSpki(new Uint8Array([0x01, 0x00]))).toThrow();
    expect(() => extractSecp256k1PublicKeyFromSpki(new Uint8Array([0x30, 0x05]))).toThrow();
    expect(() => parseDerEcdsaSignature(new Uint8Array([0x02, 0x01, 0x01]))).toThrow();
    expect(() => parseDerEcdsaSignature(new Uint8Array([0x30, 0x01, 0x02]))).toThrow();
    expect(() => parseDerEcdsaSignature(encodeDerSequence(0n, 1n))).toThrow();
    expect(() => normalizeLowS(0n)).toThrow(RangeError);
    expect(() => normalizeLowS(SECP256K1_N)).toThrow(RangeError);

    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'secp256k1' });
    const message = Buffer.from('mismatch-vector');
    const digest: Hex = toHex(createHash('sha256').update(message).digest());
    const derSignature = new Uint8Array(createSign('sha256').update(message).sign(privateKey));
    const spkiDer = new Uint8Array(publicKey.export({ type: 'spki', format: 'der' }));
    const actualAddress = deriveAddressFromSpkiDer(spkiDer);
    const wrongAddress =
      actualAddress.toLowerCase() === '0x1111111111111111111111111111111111111111'
        ? '0x2222222222222222222222222222222222222222'
        : '0x1111111111111111111111111111111111111111';

    await expect(
      derSignatureToEthereumSignature(digest, derSignature, wrongAddress),
    ).rejects.toThrow(/Unable to recover expected buyer address/);
  });

  it('creates ClientEvmSigner backed by KMS GetPublicKey and Sign commands', async () => {
    const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'secp256k1' });
    const spkiDer = new Uint8Array(publicKey.export({ type: 'spki', format: 'der' }));
    const expectedAddress = deriveAddressFromSpkiDer(spkiDer);

    const sendMock = vi.fn((command: unknown) => {
      if (command instanceof GetPublicKeyCommand) {
        return Promise.resolve({ PublicKey: spkiDer });
      }
      if (command instanceof SignCommand) {
        expect(command.input.KeyId).toBe('alias/agentic-shop-buyer');
        expect(command.input.MessageType).toBe('DIGEST');
        expect(command.input.SigningAlgorithm).toBe('ECDSA_SHA_256');
        expect(command.input.Message).toHaveLength(32);
        return Promise.resolve({ Signature: undefined });
      }
      return Promise.reject(new Error('Unexpected KMS command'));
    });

    const signer = await createKmsEvmSigner({
      keyId: 'alias/agentic-shop-buyer',
      kmsClient: { send: sendMock } as unknown as KmsSignerClient,
    });

    expect(signer.address).toBe(expectedAddress);
    await expect(
      signer.signTypedData({
        domain: { name: 'USDC', version: '2', chainId: 84532 },
        types: {
          TransferWithAuthorization: [
            { name: 'from', type: 'address' },
            { name: 'to', type: 'address' },
            { name: 'value', type: 'uint256' },
          ],
        },
        primaryType: 'TransferWithAuthorization',
        message: {
          from: expectedAddress,
          to: '0x1111111111111111111111111111111111111111',
          value: 10_000n,
        },
      }),
    ).rejects.toThrow(/empty Signature/);
  });

  it('throws when KMS GetPublicKey returns empty PublicKey', async () => {
    const sendMock = vi.fn(() => Promise.resolve({ PublicKey: undefined }));
    await expect(
      createKmsEvmSigner({
        keyId: 'alias/agentic-shop-buyer',
        kmsClient: { send: sendMock } as unknown as KmsSignerClient,
      }),
    ).rejects.toThrow(/empty PublicKey/);
  });
});
