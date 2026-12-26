import { promises as fs } from 'fs';
import path from 'path';
import type { JsonWebKey } from 'crypto';
import {
  GovernanceReceipt,
  ReceiptPayload,
  ReceiptSigner,
  receiptHash,
  verifyReceipt,
  verifyReceiptChainWith,
} from './GovernanceReceipts.js';
import { clonePlain } from '../core/ChunkUtils.js';
import { ensurePrivateDir, isNotFound, writeFileAtomic } from '../utils/FileUtils.js';

interface Keyring {
  activeKid?: string;
  kids?: string[];
}

/**
 * The append-only chain of signed governance receipts and the Ed25519 keyring
 * that signs them. Retired keys are retained so receipts signed before a
 * rotation still verify. Keys live in `<basePath>/governance`; the receipts are
 * persisted by the caller, alongside the memory they describe.
 */
export class GovernanceLedger {
  private readonly signers = new Map<string, ReceiptSigner>();
  /** Every key id ever recorded, including keys that failed to load this time. */
  private readonly knownKids = new Set<string>();
  private activeKid?: string;
  private receipts: GovernanceReceipt[] = [];

  constructor(private readonly directory: string) {}

  /** Load the keyring, migrating older layouts and creating a first key if needed. */
  public async initialize(): Promise<void> {
    const keyring = await this.readKeyring();
    const loadedByAge = await this.loadKeys();
    keyring?.kids?.forEach(kid => this.knownKids.add(kid));

    const recorded = keyring?.activeKid;
    this.activeKid = recorded && this.signers.has(recorded) ? recorded : loadedByAge[loadedByAge.length - 1];
    if (!this.activeKid) {
      await this.adopt((await this.readLegacyKey()) ?? ReceiptSigner.generate());
    } else if (recorded !== this.activeKid || this.knownKids.size !== keyring?.kids?.length) {
      await this.writeKeyring();
    }
  }

  /** Generate a new signing key and make it active. Returns its key id. */
  public async rotate(): Promise<string> {
    const signer = ReceiptSigner.generate();
    await this.adopt(signer);
    return signer.kid;
  }

  public restore(receipts: GovernanceReceipt[]): void {
    this.receipts = receipts;
  }

  /** Whether receipts can be signed. */
  public get active(): boolean {
    return this.activeSigner !== undefined;
  }

  /** Keyed digest for erased content (see ReceiptSigner.fingerprint). */
  public fingerprint(content: string): string {
    return this.activeSigner?.fingerprint(content) ?? '';
  }

  /** Whether an erased record's fingerprint in a receipt was made from this content. */
  public matchesFingerprint(receipt: GovernanceReceipt, recordId: string, content: string): boolean {
    const signer = this.signers.get(receipt.kid);
    const record = receipt.payload.affected.find(entry => entry.id === recordId);
    return !!signer && !!record && signer.fingerprint(content) === record.beforeHash;
  }

  /** Sign and append a receipt, chained to the previous one. */
  public append(payload: Omit<ReceiptPayload, 'schema' | 'timestamp' | 'prev'>): void {
    const last = this.receipts[this.receipts.length - 1];
    const receipt = this.activeSigner?.sign({
      schema: 'infinitecontext.governance_receipt.v1',
      timestamp: new Date().toISOString(),
      ...payload,
      prev: last ? receiptHash(last) : null,
    });
    if (receipt) this.receipts.push(receipt);
  }

  /** A copy of the receipt chain, oldest first. */
  public list(): GovernanceReceipt[] {
    return clonePlain(this.receipts);
  }

  /** @internal The stored receipts themselves, for serialization. */
  public raw(): readonly GovernanceReceipt[] {
    return this.receipts;
  }

  public publicJwk(): (JsonWebKey & { kid: string }) | undefined {
    return this.activeSigner?.publicJwk();
  }

  public publicJwks(): Array<JsonWebKey & { kid: string }> {
    return Array.from(this.signers.values(), signer => signer.publicJwk());
  }

  public verify(receipt: GovernanceReceipt): boolean {
    const key = this.signers.get(receipt.kid)?.publicKey;
    return key ? verifyReceipt(receipt, key) : false;
  }

  /** Index of the first broken receipt, or -1 when the chain is intact. */
  public verifyChain(): number {
    return verifyReceiptChainWith(this.receipts, kid => this.signers.get(kid)?.publicKey);
  }

  private get activeSigner(): ReceiptSigner | undefined {
    return this.activeKid ? this.signers.get(this.activeKid) : undefined;
  }

  private get keysDirectory(): string {
    return path.join(this.directory, 'keys');
  }

  /** Persist a key before making it active, so no receipt is signed by a key that could be lost. */
  private async adopt(signer: ReceiptSigner): Promise<void> {
    await ensurePrivateDir(this.directory);
    await ensurePrivateDir(this.keysDirectory);
    await writeFileAtomic(path.join(this.keysDirectory, `${signer.kid}.pem`), signer.exportPrivateKeyPem());
    this.signers.set(signer.kid, signer);
    this.knownKids.add(signer.kid);
    this.activeKid = signer.kid;
    await this.writeKeyring();
  }

  private async writeKeyring(): Promise<void> {
    const keyring: Keyring = { activeKid: this.activeKid, kids: Array.from(this.knownKids) };
    await writeFileAtomic(path.join(this.directory, 'keyring.json'), JSON.stringify(keyring, null, 2));
  }

  private async readKeyring(): Promise<Keyring | undefined> {
    try {
      return JSON.parse(await fs.readFile(path.join(this.directory, 'keyring.json'), 'utf-8')) as Keyring;
    } catch (error) {
      if (error instanceof SyntaxError) {
        console.warn('Governance keyring is damaged; rebuilding it from the stored keys');
        return undefined;
      }
      if (isNotFound(error)) return undefined;
      throw error;
    }
  }

  /** Load every key file. The files, not the keyring index, are the source of truth. */
  private async loadKeys(): Promise<string[]> {
    let names: string[];
    try {
      names = (await fs.readdir(this.keysDirectory)).filter(name => name.endsWith('.pem'));
    } catch (error) {
      if (isNotFound(error)) return [];
      throw error;
    }

    const loaded: Array<{ kid: string; modified: number }> = [];
    for (const name of names) {
      const file = path.join(this.keysDirectory, name);
      try {
        const signer = ReceiptSigner.fromPrivateKeyPem(await fs.readFile(file, 'utf-8'));
        this.signers.set(signer.kid, signer);
        this.knownKids.add(signer.kid);
        loaded.push({ kid: signer.kid, modified: (await fs.stat(file)).mtimeMs });
      } catch {
        this.knownKids.add(path.basename(name, '.pem'));
        console.warn(`Governance key ${name} could not be loaded; receipts it signed cannot be verified`);
      }
    }
    return loaded.sort((a, b) => a.modified - b.modified).map(({ kid }) => kid);
  }

  /** The single key file written before key rotation existed. */
  private async readLegacyKey(): Promise<ReceiptSigner | undefined> {
    try {
      return ReceiptSigner.fromPrivateKeyPem(await fs.readFile(path.join(this.directory, 'signing-key.pem'), 'utf-8'));
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw error;
    }
  }
}
