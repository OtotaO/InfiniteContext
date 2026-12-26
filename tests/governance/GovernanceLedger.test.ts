import { promises as fs } from 'fs';
import path from 'path';
import { GovernanceLedger } from '../../src/governance/GovernanceLedger.js';
import { ReceiptSigner } from '../../src/governance/GovernanceReceipts.js';
import { withTempDir } from '../core/helpers.js';

async function open(dir: string): Promise<GovernanceLedger> {
  const ledger = new GovernanceLedger(path.join(dir, 'governance'));
  await ledger.initialize();
  return ledger;
}

const append = (ledger: GovernanceLedger, content = 'x') => ledger.append({
  operation: 'delete',
  matched: 1,
  changed: 1,
  affected: [{ id: 'c1', type: 'chunk', beforeHash: ledger.fingerprint(content) }],
});

beforeEach(() => { jest.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => { jest.restoreAllMocks(); });

describe('GovernanceLedger', () => {
  it('verifies receipts signed before a rotation, also after reopening', () => withTempDir(async dir => {
    const first = await open(dir);
    append(first);
    await first.rotate();
    append(first);
    const second = await open(dir);
    second.restore(first.list());
    expect(second.publicJwk()!.kid).toBe(first.publicJwk()!.kid);
    expect(second.verifyChain()).toBe(-1);
    expect(new Set(second.list().map(({ kid }) => kid)).size).toBe(2);
  }));

  it('rebuilds a damaged keyring from the key files', () => withTempDir(async dir => {
    const first = await open(dir);
    append(first);
    await first.rotate();
    append(first);
    await fs.writeFile(path.join(dir, 'governance', 'keyring.json'), '{"activeKid":');
    const second = await open(dir);
    second.restore(first.list());
    expect(second.verifyChain()).toBe(-1);
    append(second);
    expect(second.verifyChain()).toBe(-1);
    const keyring = JSON.parse(await fs.readFile(path.join(dir, 'governance', 'keyring.json'), 'utf8'));
    expect(keyring.kids).toHaveLength(2);
  }));

  it('keeps working when a retired key file is damaged, without forgetting it', () => withTempDir(async dir => {
    const first = await open(dir);
    const retired = first.publicJwk()!.kid;
    append(first);
    await first.rotate();
    await fs.writeFile(path.join(dir, 'governance', 'keys', `${retired}.pem`), 'garbage');
    const second = await open(dir);
    second.restore(first.list());
    expect(second.active).toBe(true);
    expect(second.verifyChain()).toBe(0);
    await second.rotate();
    const keyring = JSON.parse(await fs.readFile(path.join(dir, 'governance', 'keyring.json'), 'utf8'));
    expect(keyring.kids).toContain(retired);
  }));

  it('adopts the single key of older versions', () => withTempDir(async dir => {
    const legacy = ReceiptSigner.generate();
    await fs.mkdir(path.join(dir, 'governance'));
    await fs.writeFile(path.join(dir, 'governance', 'signing-key.pem'), legacy.exportPrivateKeyPem());
    expect((await open(dir)).publicJwk()!.kid).toBe(legacy.kid);
  }));

  it('stores keys readable by the owner only', () => withTempDir(async dir => {
    const ledger = await open(dir);
    const file = path.join(dir, 'governance', 'keys', `${ledger.publicJwk()!.kid}.pem`);
    expect((await fs.stat(file)).mode & 0o077).toBe(0);
  }));

  it('fingerprints erased content so that it can be confirmed but not guessed from a plain hash', () => withTempDir(async dir => {
    const ledger = await open(dir);
    append(ledger, 'fictional content');
    const [receipt] = ledger.list();
    expect(receipt.payload.affected[0].beforeHash).toMatch(/^hmac:/);
    expect(ledger.matchesFingerprint(receipt, 'c1', 'fictional content')).toBe(true);
    expect(ledger.matchesFingerprint(receipt, 'c1', 'other content')).toBe(false);
  }));

  it('returns copies of its receipts', () => withTempDir(async dir => {
    const ledger = await open(dir);
    append(ledger);
    ledger.list()[0].payload.matched = 99;
    expect(ledger.verifyChain()).toBe(-1);
  }));
});
