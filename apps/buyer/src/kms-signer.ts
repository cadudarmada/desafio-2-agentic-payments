import { GetPublicKeyCommand, SignCommand } from '@aws-sdk/client-kms';
import type { ClientEvmSigner } from '@x402/evm';
import {
  getAddress,
  hashTypedData,
  keccak256,
  recoverAddress,
  serializeSignature,
  toBytes,
  toHex,
  type Address,
  type Hex,
} from 'viem';

/** Ordem n da curva secp256k1. */
export const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
export const SECP256K1_HALF_N = SECP256K1_N >> 1n;

export interface KmsSignerClient {
  send(command: GetPublicKeyCommand): Promise<{ readonly PublicKey?: Uint8Array | undefined }>;
  send(command: SignCommand): Promise<{ readonly Signature?: Uint8Array | undefined }>;
}

interface DerLengthResult {
  readonly length: number;
  readonly nextOffset: number;
}

function readDerLength(bytes: Uint8Array, offset: number): DerLengthResult {
  const first = bytes[offset];
  if (first === undefined) {
    throw new Error('Unexpected end of DER input while reading length');
  }
  if (first < 0x80) {
    return { length: first, nextOffset: offset + 1 };
  }
  const numBytes = first & 0x7f;
  if (numBytes === 0 || numBytes > 2 || offset + 1 + numBytes > bytes.length) {
    throw new Error('Invalid DER length encoding');
  }
  let length = 0;
  for (let i = 0; i < numBytes; i += 1) {
    const b = bytes[offset + 1 + i];
    if (b === undefined) {
      throw new Error('Unexpected end of DER length bytes');
    }
    length = (length << 8) | b;
  }
  return { length, nextOffset: offset + 1 + numBytes };
}

function bytesToBigInt(bytes: Uint8Array): bigint {
  let result = 0n;
  for (const byte of bytes) {
    result = (result << 8n) | BigInt(byte);
  }
  return result;
}

/**
 * Extrai a chave pública secp256k1 não comprimida (65 bytes começando por 0x04)
 * de um SubjectPublicKeyInfo (DER ASN.1) retornado por `kms:GetPublicKey`.
 */
export function extractSecp256k1PublicKeyFromSpki(spkiDer: Uint8Array): Uint8Array {
  if (spkiDer[0] !== 0x30) {
    throw new Error('Invalid SPKI DER: expected outer SEQUENCE (0x30)');
  }
  const outer = readDerLength(spkiDer, 1);
  if (outer.nextOffset + outer.length !== spkiDer.length) {
    throw new Error('Invalid SPKI DER: outer SEQUENCE length mismatch');
  }

  let cursor = outer.nextOffset;
  if (spkiDer[cursor] !== 0x30) {
    throw new Error('Invalid SPKI DER: expected AlgorithmIdentifier SEQUENCE');
  }
  const algId = readDerLength(spkiDer, cursor + 1);
  cursor = algId.nextOffset + algId.length;

  if (spkiDer[cursor] !== 0x03) {
    throw new Error('Invalid SPKI DER: expected subjectPublicKey BIT STRING (0x03)');
  }
  const bitString = readDerLength(spkiDer, cursor + 1);
  const contentStart = bitString.nextOffset;
  const contentEnd = contentStart + bitString.length;
  if (contentEnd !== spkiDer.length) {
    throw new Error('Invalid SPKI DER: trailing bytes after BIT STRING');
  }

  // Primeiro byte de BIT STRING indica bits não usados (deve ser 0x00)
  if (spkiDer[contentStart] !== 0x00) {
    throw new Error('Invalid SPKI DER: expected 0 unused bits in BIT STRING');
  }

  const publicKey = spkiDer.subarray(contentStart + 1, contentEnd);
  if (publicKey.length !== 65 || publicKey[0] !== 0x04) {
    throw new Error('Invalid SPKI DER: expected 65-byte uncompressed secp256k1 public key');
  }
  return publicKey;
}

/** Deriva o endereço Ethereum EIP-55 a partir do SPKI DER de `kms:GetPublicKey`. */
export function deriveAddressFromSpkiDer(spkiDer: Uint8Array): Address {
  const uncompressed = extractSecp256k1PublicKeyFromSpki(spkiDer);
  const xyBytes = uncompressed.subarray(1);
  const digest = keccak256(xyBytes);
  return getAddress(`0x${digest.slice(-40)}`);
}

/**
 * Decodifica uma assinatura ECDSA ASN.1 DER (`SEQUENCE { INTEGER r, INTEGER s }`)
 * retornada pelo AWS KMS em `(r, s)`.
 */
export function parseDerEcdsaSignature(der: Uint8Array): {
  readonly r: bigint;
  readonly s: bigint;
} {
  if (der[0] !== 0x30) {
    throw new Error('Invalid DER signature: expected SEQUENCE (0x30)');
  }
  const seq = readDerLength(der, 1);
  if (seq.nextOffset + seq.length !== der.length) {
    throw new Error('Invalid DER signature: outer SEQUENCE length mismatch');
  }

  let cursor = seq.nextOffset;
  if (der[cursor] !== 0x02) {
    throw new Error('Invalid DER signature: expected INTEGER tag for r');
  }
  const rLen = readDerLength(der, cursor + 1);
  const rEnd = rLen.nextOffset + rLen.length;
  const rBytes = der.subarray(rLen.nextOffset, rEnd);
  if (rBytes.length === 0 || rBytes.length > 33) {
    throw new Error('Invalid DER signature: r byte length out of range');
  }

  cursor = rEnd;
  if (der[cursor] !== 0x02) {
    throw new Error('Invalid DER signature: expected INTEGER tag for s');
  }
  const sLen = readDerLength(der, cursor + 1);
  const sEnd = sLen.nextOffset + sLen.length;
  if (sEnd !== der.length) {
    throw new Error('Invalid DER signature: trailing bytes after s');
  }
  const sBytes = der.subarray(sLen.nextOffset, sEnd);
  if (sBytes.length === 0 || sBytes.length > 33) {
    throw new Error('Invalid DER signature: s byte length out of range');
  }

  const r = bytesToBigInt(rBytes);
  const s = bytesToBigInt(sBytes);
  if (r <= 0n || r >= SECP256K1_N || s <= 0n || s >= SECP256K1_N) {
    throw new Error('Invalid DER signature: r or s out of secp256k1 order bounds');
  }

  return { r, s };
}

/** Normaliza `s` para a metade baixa da curva secp256k1 (EIP-2). */
export function normalizeLowS(s: bigint): bigint {
  if (s <= 0n || s >= SECP256K1_N) {
    throw new RangeError('Signature scalar s out of secp256k1 range');
  }
  return s > SECP256K1_HALF_N ? SECP256K1_N - s : s;
}

/**
 * Converte a assinatura DER do AWS KMS em assinatura EVM 65 bytes (`r || s || v`),
 * normalizando `s` para low-s e descobrindo `yParity` (`v`) contra `expectedAddress`.
 */
export async function derSignatureToEthereumSignature(
  digest: Hex,
  derSignature: Uint8Array,
  expectedAddress: Address,
): Promise<Hex> {
  const { r, s } = parseDerEcdsaSignature(derSignature);
  const lowS = normalizeLowS(s);
  const rHex = toHex(r, { size: 32 });
  const sHex = toHex(lowS, { size: 32 });

  for (const yParity of [0, 1] as const) {
    const candidate = serializeSignature({ r: rHex, s: sHex, yParity });
    const recovered = await recoverAddress({ hash: digest, signature: candidate });
    if (recovered.toLowerCase() === expectedAddress.toLowerCase()) {
      return candidate;
    }
  }

  throw new Error('Unable to recover expected buyer address from KMS DER signature');
}

export interface CreateKmsEvmSignerParams {
  readonly keyId: string;
  readonly kmsClient: KmsSignerClient;
}

/**
 * Cria um `ClientEvmSigner` para `@x402/evm` apoiado exclusivamente no AWS KMS
 * (`kms:GetPublicKey` + `kms:Sign`). Nenhuma chave privada existe em memória ou env.
 */
export async function createKmsEvmSigner(
  params: CreateKmsEvmSignerParams,
): Promise<ClientEvmSigner> {
  const pubKeyResponse = await params.kmsClient.send(
    new GetPublicKeyCommand({ KeyId: params.keyId }),
  );
  if (!pubKeyResponse.PublicKey) {
    throw new Error('AWS KMS GetPublicKey returned empty PublicKey');
  }

  const address = deriveAddressFromSpkiDer(pubKeyResponse.PublicKey);

  return {
    address,
    async signTypedData(typedData): Promise<Hex> {
      const digest = hashTypedData(typedData as Parameters<typeof hashTypedData>[0]);
      const signResponse = await params.kmsClient.send(
        new SignCommand({
          KeyId: params.keyId,
          Message: toBytes(digest),
          MessageType: 'DIGEST',
          SigningAlgorithm: 'ECDSA_SHA_256',
        }),
      );
      if (!signResponse.Signature) {
        throw new Error('AWS KMS Sign returned empty Signature');
      }
      return derSignatureToEthereumSignature(digest, signResponse.Signature, address);
    },
  };
}
