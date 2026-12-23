import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { DoublePublicKey, PublicKey } from '@nav-io/navio-blsct';
import type {
  NavioClient as NavioClientType,
  WalletOutput,
} from 'navio-sdk';
import type { Config } from '../config.js';
import type { Logger } from '../logger.js';
import type { InvoiceRow } from '../types.js';
import { randomHex, randomId } from '../lib/ids.js';

// navio-sdk's ESM bundle bundles better-sqlite3 in a way that calls a dynamic
// `require("fs")`, which Node's ESM loader rejects at runtime. The package's
// CommonJS build works, so load that explicitly instead of its ESM entry.
const require = createRequire(import.meta.url);
const { NavioClient } = require('navio-sdk') as typeof import('navio-sdk');

export interface DerivedAddress {
  account: number;
  index: number;
  address: string;
}

export interface NavioPayment {
  txHash: string;
  outputHash: string;
  amountSats: number;
  blockHeight: number | null;
  /** Block header time: Unix seconds or milliseconds; null when unknown. */
  blockTime?: number | null;
  account: number;
  index: number;
}

export interface NavioOutputRef {
  outputHash: string;
  blockHeight: number | null;
  /** Block header time: Unix seconds or milliseconds; null when unknown. */
  blockTime?: number | null;
}

export interface NavioHealth {
  ready: boolean;
  height: number;
  lastBlockAt: number | null;
  backend: string;
  lastError: string | null;
}

export type PaymentHandler = (payment: NavioPayment) => void | Promise<void>;
export type BlockHandler = (height: number) => void | Promise<void>;
export type OutputsHandler = (
  outputs: NavioOutputRef[],
  height: number,
) => void | Promise<void>;

export interface SubaddressRef {
  account: number;
  index: number;
}

export interface NavioWallet {
  init(): Promise<void>;
  /** Derive the address at a caller-allocated index and start watching it. */
  deriveAddress(index: number): Promise<DerivedAddress>;
  /** Re-register addresses for invoices that were open before a restart. */
  watchSubaddresses(entries: SubaddressRef[]): Promise<void>;
  start(
    onPayment: PaymentHandler,
    onBlock: BlockHandler,
    onOutputs?: OutputsHandler,
  ): Promise<void>;
  stop(): Promise<void>;
  health(): NavioHealth;
}

export class MockNavioWallet implements NavioWallet {
  private tip = 1000;
  private lastBlockAt: number | null = Date.now();
  private onPayment: PaymentHandler | null = null;
  private onBlock: BlockHandler | null = null;
  private onOutputs: OutputsHandler | null = null;
  private readonly activeOutputs = new Map<
    string,
    { blockHeight: number | null; blockTime: number | null }
  >();

  async init(): Promise<void> {}

  async deriveAddress(index: number): Promise<DerivedAddress> {
    return {
      account: 0,
      index,
      address: `nav1mock${randomId(20)}`,
    };
  }

  async watchSubaddresses(_entries: SubaddressRef[]): Promise<void> {}

  async start(
    onPayment: PaymentHandler,
    onBlock: BlockHandler,
    onOutputs?: OutputsHandler,
  ): Promise<void> {
    this.onPayment = onPayment;
    this.onBlock = onBlock;
    this.onOutputs = onOutputs ?? null;
  }

  async stop(): Promise<void> {}

  health(): NavioHealth {
    return {
      ready: true,
      height: this.tip,
      lastBlockAt: this.lastBlockAt,
      backend: 'mock',
      lastError: null,
    };
  }

  simulatePayment(
    invoice: InvoiceRow,
    amountSats: number,
    confirmations: number,
  ): string {
    const blockHeight =
      confirmations > 0
        ? Math.max(1, this.tip - Math.min(confirmations, this.tip) + 1)
        : null;
    const outputHash = randomHex(32);
    const blockTime = Date.now();
    const payment: NavioPayment = {
      txHash: randomHex(32),
      outputHash,
      amountSats,
      blockHeight,
      blockTime,
      account: invoice.subaddress_account,
      index: invoice.subaddress_index,
    };
    this.activeOutputs.set(outputHash, { blockHeight, blockTime });
    this.onPayment?.(payment);
    void this.onOutputs?.(
      [...this.activeOutputs.entries()].map(([hash, info]) => ({
        outputHash: hash,
        ...info,
      })),
      this.tip,
    );
    this.lastBlockAt = Date.now();
    this.onBlock?.(this.tip);
    return outputHash;
  }

  /** Simulate a reorg removing an output the wallet previously saw. */
  orphanPayment(outputHash: string): boolean {
    if (!this.activeOutputs.delete(outputHash)) return false;
    void this.onOutputs?.(
      [...this.activeOutputs.entries()].map(([hash, info]) => ({
        outputHash: hash,
        ...info,
      })),
      this.tip,
    );
    this.lastBlockAt = Date.now();
    this.onBlock?.(this.tip);
    return true;
  }

  advanceTip(blocks = 1): number {
    this.tip += blocks;
    this.lastBlockAt = Date.now();
    this.onBlock?.(this.tip);
    return this.tip;
  }
}

interface RealPayment {
  txHash: string;
  outputHash: string;
  amountSats: number;
  blockHeight: number | null;
  blockTime: number | null;
  account: number;
  index: number;
}

export class RealNavioWallet implements NavioWallet {
  private client: NavioClientType | null = null;
  private keyManager: ReturnType<NavioClientType['getKeyManager']> | null = null;
  private tipHeight = 0;
  private lastBlockAt: number | null = null;
  private lastError: string | null = null;
  private ready = false;
  private onPayment: PaymentHandler | null = null;
  private onBlock: BlockHandler | null = null;
  private onOutputs: OutputsHandler | null = null;
  private scanPromise: Promise<void> | null = null;
  private scanAgain = false;
  private readonly seenOutputs = new Set<string>();

  constructor(
    private readonly config: Config,
    private readonly logger: Logger,
  ) {}

  async init(): Promise<void> {
    if (!this.config.navioAuditKey || !this.config.navioElectrum) {
      throw new Error('Navio audit key and Electrum URL are required');
    }
    this.client = new NavioClient({
      walletDbPath: this.config.navioWalletDbPath,
      backend: 'electrum',
      electrum: {
        host: this.config.navioElectrum.host,
        port: this.config.navioElectrum.port,
        ssl: this.config.navioElectrum.ssl,
      },
      network: this.config.navioNetwork,
      restoreFromAuditKey: this.config.navioAuditKey,
      restoreFromHeight: this.config.navioCreationHeight,
      createWalletIfNotExists: true,
    });
    this.logger.info(
      {
        electrum: `${this.config.navioElectrum.host}:${this.config.navioElectrum.port}`,
        ssl: this.config.navioElectrum.ssl,
        network: this.config.navioNetwork,
      },
      'initializing Navio audit wallet',
    );
    await this.client.initialize();
    this.keyManager = this.client.getKeyManager();
    const tip = await this.client.getChainTip();
    this.tipHeight = tip.height;
    this.lastBlockAt = Date.now();
    this.ready = true;
    if (this.config.navioCreationHeight <= 0) {
      this.logger.warn(
        'NAVIO_CREATION_HEIGHT is 0: the audit wallet will scan from genesis. Set it to the wallet creation height.',
      );
    }
    this.logger.info({ height: tip.height }, 'Navio wallet ready');
  }

  async deriveAddress(index: number): Promise<DerivedAddress> {
    if (!this.keyManager) throw new Error('Navio wallet is not initialized');
    if (!Number.isSafeInteger(index) || index < 0) {
      throw new Error(`Invalid subaddress index: ${index}`);
    }
    const account = 0;
    const address = this.keyManager.getSubAddressBech32m(
      { account, address: index },
      this.config.navioNetwork,
    );
    this.registerSubaddress(account, index);
    return { account, index, address };
  }

  async watchSubaddresses(entries: SubaddressRef[]): Promise<void> {
    if (!this.keyManager) throw new Error('Navio wallet is not initialized');
    for (const entry of entries) {
      this.registerSubaddress(entry.account, entry.index);
    }
    this.logger.info(
      { count: entries.length },
      'registered invoice subaddresses',
    );
  }

  async start(
    onPayment: PaymentHandler,
    onBlock: BlockHandler,
    onOutputs?: OutputsHandler,
  ): Promise<void> {
    if (!this.client) throw new Error('Navio wallet is not initialized');
    this.onPayment = onPayment;
    this.onBlock = onBlock;
    this.onOutputs = onOutputs ?? null;

    await this.client.startBackgroundSync({
      pollInterval: 15_000,
      onNewBlock: (height) => {
        this.tipHeight = height;
        this.lastBlockAt = Date.now();
        this.lastError = null;
        void this.requestScan(height).then(() => this.onBlock?.(height));
      },
      onNewTransaction: (txHash, outputHash) => {
        void this.handleOutput(txHash, outputHash);
      },
      onError: (error) => {
        this.lastError = error.message;
        this.logger.error({ err: error.message }, 'Navio background sync error');
      },
    });

    // Catch payments that arrived while the process was down.
    void this.requestScan(this.tipHeight).then(() =>
      this.onBlock?.(this.tipHeight),
    );
  }

  async stop(): Promise<void> {
    this.ready = false;
    if (!this.client) return;
    this.client.stopBackgroundSync();
    await this.client.disconnect();
    this.client = null;
    this.keyManager = null;
  }

  health(): NavioHealth {
    const stale =
      this.lastBlockAt === null ||
      Date.now() - this.lastBlockAt > 15 * 60_000;
    return {
      ready: this.ready && !stale,
      height: this.tipHeight,
      lastBlockAt: this.lastBlockAt,
      backend: 'electrum',
      lastError: this.lastError,
    };
  }

  private registerSubaddress(account: number, index: number): void {
    if (!this.keyManager) throw new Error('Navio wallet is not initialized');
    // The SDK's subaddress counter is not durable across watch-only restores,
    // so allocate indices in our own database and register them explicitly.
    const viewKey = this.keyManager.getPrivateViewKey();
    const spendingKey = this.keyManager.getPublicSpendingKey();
    const doubleKey = DoublePublicKey.fromKeysAcctAddr(
      viewKey,
      spendingKey,
      account,
      index,
    );
    const serialized = doubleKey.serialize();
    const spendingKeyHex = serialized.slice(96);
    if (spendingKeyHex.length !== 96) {
      throw new Error('Unexpected BLSCT subaddress serialization');
    }
    const sha = createHash('sha256')
      .update(Buffer.from(spendingKeyHex, 'hex'))
      .digest();
    const hashId = createHash('ripemd160').update(sha).digest();
    if (!this.keyManager.addSubAddress(hashId, { account, address: index })) {
      throw new Error(`Could not register subaddress ${account}:${index}`);
    }
  }

  private async handleOutput(txHash: string, outputHash: string): Promise<void> {
    if (!this.client) return;
    try {
      const outputs = await this.client.getAllOutputs();
      const output = outputs.find((item) => item.outputHash === outputHash);
      if (!output) return;
      const subAddress = this.resolveSubAddress(output);
      if (!subAddress) return;
      const payment: RealPayment = {
        txHash,
        outputHash,
        amountSats: Number(output.amount),
        blockHeight: output.blockHeight > 0 ? output.blockHeight : null,
        blockTime: output.timestamp > 0 ? output.timestamp : null,
        account: subAddress.account,
        index: subAddress.address,
      };
      await this.onPayment?.(payment);
      this.seenOutputs.add(outputHash);
    } catch (error) {
      this.logger.error(
        { err: error instanceof Error ? error.message : String(error) },
        'failed to process Navio output',
      );
    }
  }

  private async requestScan(height: number): Promise<void> {
    if (this.scanPromise) {
      this.scanAgain = true;
      return this.scanPromise;
    }
    this.scanPromise = this.scanOutputs(height)
      .catch((error) => {
        this.logger.error(
          { err: error instanceof Error ? error.message : String(error) },
          'Navio output scan failed',
        );
      })
      .finally(() => {
        this.scanPromise = null;
        if (this.scanAgain) {
          this.scanAgain = false;
          void this.requestScan(this.tipHeight);
        }
      });
    return this.scanPromise;
  }

  private async scanOutputs(height: number): Promise<void> {
    if (!this.client) return;
    const outputs = await this.client.getAllOutputs();
    const active: NavioOutputRef[] = [];
    for (const output of outputs) {
      const subAddress = this.resolveSubAddress(output);
      if (!subAddress) continue;
      active.push({
        outputHash: output.outputHash,
        blockHeight: output.blockHeight > 0 ? output.blockHeight : null,
        blockTime: output.timestamp > 0 ? output.timestamp : null,
      });
    }
    // Reconcile before reporting new outputs: a reorg can remove an output
    // that we previously counted, and the SDK has already dropped it from
    // its wallet database by the time this scan runs.
    await this.onOutputs?.(active, height);
    for (const output of outputs) {
      if (this.seenOutputs.has(output.outputHash)) continue;
      const subAddress = this.resolveSubAddress(output);
      if (!subAddress) {
        this.seenOutputs.add(output.outputHash);
        continue;
      }
      await this.onPayment?.({
        txHash: output.txHash,
        outputHash: output.outputHash,
        amountSats: Number(output.amount),
        blockHeight: output.blockHeight > 0 ? output.blockHeight : null,
        blockTime: output.timestamp > 0 ? output.timestamp : null,
        account: subAddress.account,
        index: subAddress.address,
      });
      this.seenOutputs.add(output.outputHash);
    }
  }

  private resolveSubAddress(
    output: WalletOutput,
  ): { account: number; address: number } | null {
    if (!this.keyManager) return null;
    try {
      const blindingKey = PublicKey.deserialize(output.blindingKey);
      const spendingKey = PublicKey.deserialize(output.spendingKey);
      const hashId = this.keyManager.calculateHashId(blindingKey, spendingKey);
      const id = { account: 0, address: 0 };
      if (this.keyManager.getSubAddressId(hashId, id)) {
        return { account: id.account, address: id.address };
      }
      const recovered = this.keyManager.findSubAddressIdByHashId(hashId);
      return recovered
        ? { account: recovered.account, address: recovered.address }
        : null;
    } catch (error) {
      this.logger.debug(
        {
          outputHash: output.outputHash.slice(0, 16),
          err: error instanceof Error ? error.message : String(error),
        },
        'output does not map to a known subaddress',
      );
      return null;
    }
  }
}

export function createNavioWallet(
  config: Config,
  logger: Logger,
): NavioWallet {
  return config.dryRun
    ? new MockNavioWallet()
    : new RealNavioWallet(config, logger);
}
