import { randomUUID } from 'crypto';
import { StorageProvider } from '../providers/StorageProvider.js';
import { ConfigurationError, ErrorCodes, errorHandler } from '../utils/ErrorHandler.js';
import { Bucket } from './Bucket.js';
import { clonePlain, definedProps } from './ChunkUtils.js';
import { Chunk, StorageQuota, StorageTier } from './types.js';

export type MemoryAlertSeverity = 'info' | 'warning' | 'critical';

export interface MemoryAlert {
  id: string;
  type: 'bucket-size' | 'provider-capacity' | 'domain-growth' | 'system';
  severity: MemoryAlertSeverity;
  message: string;
  details: Record<string, unknown>;
  /** When the alert was raised, or last escalated. */
  timestamp: string;
  acknowledged: boolean;
  /** When the condition was first seen to have cleared; unset while it persists. */
  resolvedAt?: string;
}

export interface MemoryMonitorConfig {
  bucketSizeThresholdMB: number;
  providerCapacityThresholdPercent: number;
  domainGrowthThresholdPercent: number;
  monitoringIntervalMs: number;
  /** Called when an alert is raised or escalates, not while it merely persists. */
  alertCallback?: (alert: MemoryAlert) => void;
}

/** Where the monitor reads from. Called on every check, so results are live. */
export interface MemoryMonitorSources {
  buckets: () => Map<string, Bucket>;
  providers: () => Map<string, StorageProvider>;
}

export interface MemoryStats {
  /** One entry per root bucket, sub-buckets included. */
  bucketStats: Array<{ id: string; name: string; domain: string; chunkCount: number; estimatedSizeMB: number }>;
  providerStats: Array<{ id: string; name: string; tier: StorageTier; quota: StorageQuota; usagePercent: number }>;
  /** Providers that are disconnected or failed to report their quota. */
  unavailableProviders: Array<{ id: string; name: string; error: string }>;
  domainStats: Array<{ domain: string; chunkCount: number; estimatedSizeMB: number }>;
  totalStats: { chunkCount: number; estimatedSizeMB: number; availableStorageMB: number };
}

interface Usage {
  chunkCount: number;
  bytes: number;
}

type ProviderReport = { id: string; provider: StorageProvider } & (
  | { status: 'ok'; quota: StorageQuota; usagePercent: number }
  | { status: 'disconnected' }
  | { status: 'failed'; error: string }
);

interface Condition extends Pick<MemoryAlert, 'type' | 'severity' | 'message' | 'details'> {
  subject: string;
}

interface AlertRecord {
  alert: MemoryAlert;
  /** Highest severity reported for this condition since it began. */
  peakRank: number;
}

const DEFAULT_CONFIG: MemoryMonitorConfig = {
  bucketSizeThresholdMB: 100,
  providerCapacityThresholdPercent: 80,
  domainGrowthThresholdPercent: 50,
  monitoringIntervalMs: 60_000,
};
const BYTES_PER_MB = 1024 * 1024;
const CRITICAL_CAPACITY_PERCENT = 95;
/** setInterval treats a longer delay as 1 ms. */
const MAX_INTERVAL_MS = 2 ** 31 - 1;
/** A provider that takes longer than this counts as failed, so it cannot stall checks. */
const PROVIDER_TIMEOUT_MS = 30_000;
const MAX_RESOLVED_ALERTS = 100;
const SEVERITY_RANK: Record<MemoryAlertSeverity, number> = { info: 0, warning: 1, critical: 2 };

const alertKey = ({ type, subject }: Pick<Condition, 'type' | 'subject'>) => `${type}:${subject}`;
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Approximate size of plain data, without serialising or copying it. */
function approximateBytes(value: unknown): number {
  if (typeof value === 'string') return Buffer.byteLength(value);
  if (typeof value === 'number') return 8;
  if (Array.isArray(value)) {
    // Embeddings: every entry has the size of the first.
    if (typeof value[0] === 'number') return value.length * 8;
    return value.reduce<number>((total, entry) => total + approximateBytes(entry), 0);
  }
  if (value && typeof value === 'object') {
    return Object.entries(value).reduce((total, [key, entry]) => total + key.length + approximateBytes(entry), 0);
  }
  return value === undefined ? 0 : 4;
}

function measureChunks(chunks: Chunk[]): Usage {
  return { chunkCount: chunks.length, bytes: approximateBytes(chunks) };
}

function addUsage(target: Usage, usage: Usage): void {
  target.chunkCount += usage.chunkCount;
  target.bytes += usage.bytes;
}

function usagePercentOf({ used, total }: StorageQuota): number {
  const percent = (used / total) * 100;
  return total > 0 && Number.isFinite(percent) ? Math.max(0, percent) : 0;
}

async function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`No answer within ${timeoutMs} ms`)), timeoutMs);
    timer.unref();
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function validateConfig(config: MemoryMonitorConfig): MemoryMonitorConfig {
  const limits: Array<[keyof MemoryMonitorConfig, number, number]> = [
    ['bucketSizeThresholdMB', 0, Number.MAX_VALUE],
    ['providerCapacityThresholdPercent', 0, 100],
    ['domainGrowthThresholdPercent', 0, Number.MAX_VALUE],
    ['monitoringIntervalMs', 1, MAX_INTERVAL_MS],
  ];
  for (const [name, min, max] of limits) {
    const value = config[name];
    if (typeof value !== 'number' || !(value >= min && value <= max)) {
      throw new ConfigurationError(`${name} must be a number between ${min} and ${max}, received ${String(value)}`, {
        code: ErrorCodes.CONFIGURATION_INVALID,
      });
    }
  }
  return config;
}

/**
 * Tracks memory usage across buckets and storage providers and raises alerts
 * when thresholds are exceeded.
 *
 * There is one alert per condition (type + bucket, provider or domain). While
 * the condition persists its alert is updated in place and stays acknowledged;
 * it is raised again only when it gets more severe, or returns after clearing.
 */
export class MemoryMonitor {
  private config: MemoryMonitorConfig;
  private readonly alerts = new Map<string, AlertRecord>();
  private previousDomainBytes = new Map<string, number>();
  private timer?: NodeJS.Timeout;
  private currentCheck?: Promise<void>;

  /**
   * @param config - Thresholds and callback; omitted values use the defaults
   * @param sources - Live accessors for the buckets and providers to watch
   */
  constructor(
    config: Partial<MemoryMonitorConfig> = {},
    private readonly sources: MemoryMonitorSources = { buckets: () => new Map(), providers: () => new Map() }
  ) {
    this.config = validateConfig({ ...DEFAULT_CONFIG, ...definedProps(config) });
  }

  /** Change settings. A running timer is restarted with the new interval. */
  public configure(config: Partial<MemoryMonitorConfig>): void {
    this.config = validateConfig({ ...this.config, ...definedProps(config) });
    if (this.timer) {
      clearInterval(this.timer);
      this.startTimer();
    }
  }

  /** Check now, then on every interval until stopped. */
  public startMonitoring(): void {
    if (this.timer) return;
    this.startTimer();
    this.tick();
  }

  /** Stop checking. A timed check still waiting for a provider raises nothing. */
  public stopMonitoring(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  private startTimer(): void {
    this.timer = setInterval(() => this.tick(), this.config.monitoringIntervalMs);
    // Monitoring must not keep the process alive.
    this.timer.unref();
  }

  /** A timed check; skipped while the previous one is still running. */
  private tick(): void {
    if (!this.currentCheck) {
      void this.enqueueCheck(() => this.timer === undefined);
    }
  }

  /**
   * Check usage now and update the alerts. Works without monitoring started.
   * Waits for a running check first, so the result reflects the current state.
   */
  public checkNow(): Promise<void> {
    return this.enqueueCheck(() => false);
  }

  private enqueueCheck(isCancelled: () => boolean): Promise<void> {
    const check: Promise<void> = (this.currentCheck ?? Promise.resolve())
      .then(() => this.runCheck(isCancelled))
      .finally(() => {
        if (this.currentCheck === check) this.currentCheck = undefined;
      });
    this.currentCheck = check;
    return check;
  }

  /**
   * Get current alerts, oldest first. An alert whose condition has cleared
   * stays listed, with `resolvedAt` set, until it is raised again or evicted.
   */
  public getAlerts(includeAcknowledged: boolean = false): MemoryAlert[] {
    return [...this.alerts.values()]
      .filter(({ alert }) => includeAcknowledged || !alert.acknowledged)
      .map(({ alert }) => clonePlain(alert));
  }

  /** @returns Whether an alert with this ID exists */
  public acknowledgeAlert(alertId: string): boolean {
    for (const { alert } of this.alerts.values()) {
      if (alert.id === alertId) {
        alert.acknowledged = true;
        return true;
      }
    }
    return false;
  }

  /**
   * Measure usage now. Deleted chunks are not counted; sizes approximate the
   * in-memory data (text, embeddings and metadata). Works without monitoring
   * started.
   */
  public async getMemoryStats(): Promise<MemoryStats> {
    const { bucketStats, domains } = this.measureBuckets();
    const totals: Usage = { chunkCount: 0, bytes: 0 };
    for (const usage of domains.values()) addUsage(totals, usage);

    const stats: MemoryStats = {
      bucketStats,
      providerStats: [],
      unavailableProviders: [],
      domainStats: [...domains].map(([domain, { chunkCount, bytes }]) => ({
        domain,
        chunkCount,
        estimatedSizeMB: bytes / BYTES_PER_MB,
      })),
      totalStats: {
        chunkCount: totals.chunkCount,
        estimatedSizeMB: totals.bytes / BYTES_PER_MB,
        availableStorageMB: 0,
      },
    };

    for (const report of await this.queryProviders()) {
      const { id, provider } = report;
      const name = provider.getName();
      if (report.status === 'ok') {
        const { quota, usagePercent } = report;
        stats.providerStats.push({ id, name, tier: provider.getTier(), quota, usagePercent });
        stats.totalStats.availableStorageMB += quota.available / BYTES_PER_MB;
      } else {
        const error = report.status === 'failed' ? report.error : 'Not connected';
        stats.unavailableProviders.push({ id, name, error });
      }
    }
    return stats;
  }

  private measureBuckets(): { bucketStats: MemoryStats['bucketStats']; domains: Map<string, Usage> } {
    const domains = new Map<string, Usage>();

    const measure = (bucket: Bucket): Usage => {
      const usage = measureChunks(bucket.liveChunks(false, false));
      const domain = domains.get(bucket.getDomain()) ?? { chunkCount: 0, bytes: 0 };
      addUsage(domain, usage);
      domains.set(bucket.getDomain(), domain);
      for (const subBucket of bucket.getSubBuckets().values()) {
        addUsage(usage, measure(subBucket));
      }
      return usage;
    };

    const bucketStats = [...this.sources.buckets()].map(([id, bucket]) => {
      const { chunkCount, bytes } = measure(bucket);
      return {
        id,
        name: bucket.getName(),
        domain: bucket.getDomain(),
        chunkCount,
        estimatedSizeMB: bytes / BYTES_PER_MB,
      };
    });
    return { bucketStats, domains };
  }

  /** Ask every provider for its quota; a failing one only affects its own report. */
  private queryProviders(): Promise<ProviderReport[]> {
    const readQuota = async (provider: StorageProvider): Promise<StorageQuota | undefined> =>
      (await provider.isConnected()) ? provider.getQuota() : undefined;

    return Promise.all(
      [...this.sources.providers()].map(async ([id, provider]): Promise<ProviderReport> => {
        try {
          const quota = await withTimeout(readQuota(provider), PROVIDER_TIMEOUT_MS);
          return quota
            ? { id, provider, status: 'ok', quota, usagePercent: usagePercentOf(quota) }
            : { id, provider, status: 'disconnected' };
        } catch (error) {
          return { id, provider, status: 'failed', error: errorText(error) };
        }
      })
    );
  }

  private async runCheck(isCancelled: () => boolean): Promise<void> {
    const conditions: Condition[] = [];
    // Alerts whose condition could not be evaluated are left as they are.
    const unknown = new Set<string>();
    try {
      const reports = await this.queryProviders();
      if (isCancelled()) return;
      // Synchronous from here on: alerts always describe one consistent moment.
      this.checkProviders(reports, conditions, unknown);
      const { bucketStats, domains } = this.measureBuckets();
      this.checkBuckets(bucketStats, conditions);
      this.checkDomainGrowth(domains, conditions);
    } catch (error) {
      conditions.push({
        type: 'system',
        subject: 'monitor',
        severity: 'warning',
        message: 'Error monitoring memory usage',
        details: { error: errorText(error) },
      });
      for (const key of this.alerts.keys()) unknown.add(key);
    }
    this.applyConditions(conditions, unknown);
  }

  private checkProviders(reports: ProviderReport[], conditions: Condition[], unknown: Set<string>): void {
    const threshold = this.config.providerCapacityThresholdPercent;
    for (const report of reports) {
      const { id, provider } = report;
      const details = { providerId: id, providerName: provider.getName(), providerTier: provider.getTier() };
      if (report.status !== 'ok') {
        unknown.add(alertKey({ type: 'provider-capacity', subject: id }));
        if (report.status === 'failed') {
          conditions.push({
            type: 'system',
            subject: `provider:${id}`,
            severity: 'warning',
            message: `Storage provider "${details.providerName}" is unavailable`,
            details: { ...details, error: report.error },
          });
        }
        continue;
      }
      const { quota, usagePercent } = report;
      if (usagePercent > threshold) {
        conditions.push({
          type: 'provider-capacity',
          subject: id,
          severity: usagePercent > CRITICAL_CAPACITY_PERCENT ? 'critical' : 'warning',
          message: `Storage provider "${details.providerName}" exceeds capacity threshold`,
          details: {
            ...details,
            usagePercent,
            usedBytes: quota.used,
            totalBytes: quota.total,
            availableBytes: quota.available,
            threshold,
          },
        });
      }
    }
  }

  private checkBuckets(bucketStats: MemoryStats['bucketStats'], conditions: Condition[]): void {
    const threshold = this.config.bucketSizeThresholdMB;
    for (const { id, name, domain, chunkCount, estimatedSizeMB } of bucketStats) {
      if (estimatedSizeMB > threshold) {
        conditions.push({
          type: 'bucket-size',
          subject: id,
          severity: estimatedSizeMB > threshold * 2 ? 'critical' : 'warning',
          message: `Bucket "${name}" (${domain}) exceeds size threshold`,
          details: { bucketId: id, bucketName: name, bucketDomain: domain, chunkCount, estimatedSizeMB, threshold },
        });
      }
    }
  }

  /** Compare each domain with its size at the previous check. */
  private checkDomainGrowth(domains: Map<string, Usage>, conditions: Condition[]): void {
    const threshold = this.config.domainGrowthThresholdPercent;
    for (const [domain, { bytes }] of domains) {
      const previous = this.previousDomainBytes.get(domain) ?? 0;
      const growthPercent = previous > 0 ? ((bytes - previous) / previous) * 100 : 0;
      if (growthPercent > threshold) {
        conditions.push({
          type: 'domain-growth',
          subject: domain,
          severity: growthPercent > threshold * 2 ? 'warning' : 'info',
          message: `Domain "${domain}" is growing rapidly`,
          details: {
            domain,
            currentSizeMB: bytes / BYTES_PER_MB,
            previousSizeMB: previous / BYTES_PER_MB,
            growthPercent,
            threshold,
          },
        });
      }
    }
    // Replaced as a whole, so removed domains are forgotten.
    this.previousDomainBytes = new Map([...domains].map(([domain, { bytes }]) => [domain, bytes]));
  }

  private applyConditions(conditions: Condition[], unknown: Set<string>): void {
    const now = new Date().toISOString();
    const present = new Set(conditions.map(alertKey));
    for (const [key, { alert }] of this.alerts) {
      if (!alert.resolvedAt && !present.has(key) && !unknown.has(key)) {
        alert.resolvedAt = now;
      }
    }

    const raised: MemoryAlert[] = [];
    for (const { subject, type, ...fields } of conditions) {
      const key = alertKey({ type, subject });
      const rank = SEVERITY_RANK[fields.severity];
      const existing = this.alerts.get(key);
      if (existing && !existing.alert.resolvedAt) {
        Object.assign(existing.alert, fields);
        if (rank > existing.peakRank) {
          existing.peakRank = rank;
          Object.assign(existing.alert, { acknowledged: false, timestamp: now });
          raised.push(existing.alert);
        }
      } else {
        const alert: MemoryAlert = { id: `alert-${randomUUID()}`, type, ...fields, timestamp: now, acknowledged: false };
        // Re-insert, so the map stays ordered by when alerts were raised.
        this.alerts.delete(key);
        this.alerts.set(key, { alert, peakRank: rank });
        raised.push(alert);
      }
    }
    this.evictResolvedAlerts();
    raised.forEach(alert => this.notify(alert));
  }

  /** Active alerts are bounded by what is monitored; only resolved ones can pile up. */
  private evictResolvedAlerts(): void {
    const resolved = [...this.alerts].filter(([, { alert }]) => alert.resolvedAt);
    for (const [key] of resolved.slice(0, Math.max(0, resolved.length - MAX_RESOLVED_ALERTS))) {
      this.alerts.delete(key);
    }
  }

  /** Run the callback; its failures (sync or async) must not affect monitoring. */
  private notify(alert: MemoryAlert): void {
    const { alertCallback } = this.config;
    if (!alertCallback) return;
    void (async () => alertCallback(clonePlain(alert)))().catch(error =>
      errorHandler.handleError(error, { source: 'memory alert callback' })
    );
  }
}
