// Fixture para `semgrep --test .semgrep/`: cada linha `ruleid:` deve casar, cada `ok:` não.
import { privateKeyToAccount } from 'viem/accounts';

// ruleid: no-local-private-key
privateKeyToAccount('0x00');

// ruleid: no-local-private-key
new Wallet('0x00');

// ok: no-local-private-key
createKmsSigner({ keyId: 'alias/buyer' });

// ruleid: no-secret-in-env
const key = process.env.BUYER_PRIVATE_KEY;

// ok: no-secret-in-env
const region = process.env.AWS_REGION;
