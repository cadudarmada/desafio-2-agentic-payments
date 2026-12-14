import { BASE_SEPOLIA_NETWORK } from '@agentic-shop/shared';
import { describe, expect, it } from 'vitest';
import { DEFAULT_FACILITATOR_URL, DEFAULT_SELLER_PORT, loadSellerConfig } from '../src/config.js';

const TEST_PAY_TO = '0x1111111111111111111111111111111111111111';
const FALLBACK_PAY_TO = '0x2222222222222222222222222222222222222222';

describe('loadSellerConfig', () => {
  it('loads SELLER_PAY_TO with Base Sepolia and public facilitator defaults', () => {
    const config = loadSellerConfig({ SELLER_PAY_TO: TEST_PAY_TO });
    expect(config).toEqual({
      payTo: TEST_PAY_TO,
      network: BASE_SEPOLIA_NETWORK,
      facilitatorUrl: DEFAULT_FACILITATOR_URL,
      port: DEFAULT_SELLER_PORT,
    });
  });

  it('falls back to PAY_TO_ADDRESS when SELLER_PAY_TO is absent and prefers SELLER_PAY_TO when both exist', () => {
    expect(loadSellerConfig({ PAY_TO_ADDRESS: FALLBACK_PAY_TO }).payTo).toBe(FALLBACK_PAY_TO);
    expect(
      loadSellerConfig({ SELLER_PAY_TO: TEST_PAY_TO, PAY_TO_ADDRESS: FALLBACK_PAY_TO }).payTo,
    ).toBe(TEST_PAY_TO);
  });

  it('accepts custom facilitator URL and port', () => {
    const config = loadSellerConfig({
      SELLER_PAY_TO: TEST_PAY_TO,
      X402_NETWORK: BASE_SEPOLIA_NETWORK,
      X402_FACILITATOR_URL: 'https://facilitator.example.test',
      PORT: '4002',
    });
    expect(config.facilitatorUrl).toBe('https://facilitator.example.test');
    expect(config.port).toBe(4002);
  });

  it('rejects Base Mainnet, missing or invalid payTo, invalid facilitator URL and invalid port', () => {
    expect(() => loadSellerConfig({})).toThrow();
    expect(() => loadSellerConfig({ SELLER_PAY_TO: 'invalid-address' })).toThrow();
    expect(() =>
      loadSellerConfig({ SELLER_PAY_TO: TEST_PAY_TO, X402_NETWORK: 'eip155:8453' }),
    ).toThrow();
    expect(() =>
      loadSellerConfig({
        SELLER_PAY_TO: TEST_PAY_TO,
        X402_FACILITATOR_URL: 'ftp://facilitator.example.test',
      }),
    ).toThrow();
    expect(() => loadSellerConfig({ SELLER_PAY_TO: TEST_PAY_TO, PORT: '0' })).toThrow();
  });
});
