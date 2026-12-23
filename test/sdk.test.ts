import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { KeyManager } = require('navio-sdk') as typeof import('navio-sdk');

// BIP39 all-zero-entropy 24-word test vector. Not a production wallet.
const TEST_MNEMONIC_24 = `${Array(23).fill('abandon').join(' ')} art`;
const TEST_MNEMONIC_12 = `${Array(11).fill('abandon').join(' ')} about`;
const NETWORK = 'mainnet' as const;

// Values for TEST_MNEMONIC_24 under navio-sdk 0.4.0's old default derivation
// and 0.6.0's navio-core-compatible 'core' derivation.
const LEGACY_ADDRESS0 =
  'nav1ksz2hvtc48fqaapqw2m7g0tj7569p6276rjuxy5fllh5lvv2fgj3wmfzawcccql4lhc6xyjxt4hre9f5n2xlsj373mwzgpr59ljxwxhzjgvmsgu2wwvf87jk49ztm5dqq0pla5mwdn5uau4fefhyahywpqvtp8x8fr';
const LEGACY_AUDIT_KEY =
  '2bc6bf5180c0d50d27c4d4b6c4440cbe4a4d470c7124013f620f6971123490c6a6f8c21a939eb9cfd0e91cfb674f4c5986c44ec263713d881fec59117f1ccec3430b63cd49404f61900b402977ea634e';
const CORE_ADDRESS0 =
  'nav15rdqdskrq6rf2egkge50h8r9pfeaayu8d6acuq4e22tuwqcfgs8u8f49w5lwy0pgu7nj9vmrezd54qx28p77utxfwyj6h8spn2fnk8t7gjjyzxtrvm802zlzc734jtqdjexj0g7835n8xa6an39s43aqggjf8rujkm';
const CORE_AUDIT_KEY =
  '6969b039d4130aae5ca4441af77ae4b9ad322b429e8b362f1714c28dd3ea76daa699a896018b68d077aa1e970905965f2940ecb0bd35583bfa97a16184d96bc064b593bfd7f36c909c151e27ace68910';

function derive(
  mnemonic: string,
  options?: { derivation: 'core' | 'legacy' },
): { address0: string; auditKey: string } {
  const manager = new KeyManager();
  manager.setHDSeedFromMnemonic(mnemonic, options);
  return {
    address0: manager.getSubAddressBech32m(
      { account: 0, address: 0 },
      NETWORK,
    ),
    auditKey: manager.getAuditKeyHex(),
  };
}

test('navio-sdk core derivation matches the expected vector', () => {
  assert.equal(KeyManager.validateMnemonic(TEST_MNEMONIC_24), true);
  const derived = derive(TEST_MNEMONIC_24);
  assert.equal(derived.address0, CORE_ADDRESS0);
  assert.equal(derived.auditKey, CORE_AUDIT_KEY);
});

test('legacy derivation keeps navio-sdk 0.4.0 wallets restorable', () => {
  const derived = derive(TEST_MNEMONIC_24, { derivation: 'legacy' });
  assert.equal(derived.address0, LEGACY_ADDRESS0);
  assert.equal(derived.auditKey, LEGACY_AUDIT_KEY);
  assert.notEqual(derived.address0, CORE_ADDRESS0);
  assert.notEqual(derived.auditKey, CORE_AUDIT_KEY);
});

test('core derivation requires 24 words while legacy accepts 12', () => {
  assert.equal(KeyManager.validateMnemonic(TEST_MNEMONIC_12), true);
  assert.throws(
    () => derive(TEST_MNEMONIC_12),
    /24-word mnemonic/,
  );
  const legacy = derive(TEST_MNEMONIC_12, { derivation: 'legacy' });
  assert.match(legacy.address0, /^nav1/);
  assert.match(legacy.auditKey, /^[0-9a-f]{160}$/);
});
