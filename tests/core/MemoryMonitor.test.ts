import { Bucket } from '../../src/core/Bucket.js';
import { MemoryAlert, MemoryMonitor, MemoryMonitorConfig } from '../../src/core/MemoryMonitor.js';
import { Chunk, StorageQuota, StorageTier } from '../../src/core/types.js';
import { StorageProvider } from '../../src/providers/StorageProvider.js';
import { errorHandler } from '../../src/utils/ErrorHandler.js';

const MB = 1024 * 1024;
let nextId = 0;

function chunk(content: string, metadata: Record<string, unknown> = {}): Chunk {
  const id = `chunk-${nextId++}`;
  return {
    id,
    content,
    embedding: [1, 0, 0],
    metadata: { id, domain: 'd', timestamp: '2024-01-01T00:00:00.000Z', source: 'test', tags: [], ...metadata },
    summaries: [],
  };
}

const bucket = (name: string, domain = 'work') => new Bucket({ id: name, name, domain });
const quota = (used: number, total = 100): StorageQuota => ({ used, total, available: total - used });

function provider(id: string, getQuota: () => Promise<StorageQuota>, connected = true): StorageProvider {
  return {
    getId: () => id,
    getName: () => id,
    getTier: () => StorageTier.LOCAL,
    isConnected: async () => connected,
    getQuota,
  } as unknown as StorageProvider;
}

describe('MemoryMonitor', () => {
  let buckets: Map<string, Bucket>;
  let providers: Map<string, StorageProvider>;
  let raised: MemoryAlert[];
  let monitor: MemoryMonitor;

  const create = (config: Partial<MemoryMonitorConfig> = {}) =>
    new MemoryMonitor(
      { alertCallback: alert => void raised.push(alert), ...config },
      { buckets: () => buckets, providers: () => providers }
    );

  beforeEach(() => {
    errorHandler.configure({ level: 'silent' });
    buckets = new Map();
    providers = new Map();
    raised = [];
    monitor = create();
  });

  afterEach(() => {
    monitor.stopMonitoring();
    errorHandler.configure({ level: 'warn' });
  });

  it('keeps explicit zeros, ignores undefined and rejects invalid settings', async () => {
    buckets.set('b', bucket('b'));
    buckets.get('b')!.addChunk(chunk('x'));
    monitor = create({ bucketSizeThresholdMB: 0, monitoringIntervalMs: undefined });
    await monitor.checkNow();
    expect(monitor.getAlerts().map(alert => alert.type)).toEqual(['bucket-size']);

    for (const config of [
      { bucketSizeThresholdMB: NaN },
      { providerCapacityThresholdPercent: 101 },
      { domainGrowthThresholdPercent: -1 },
      { monitoringIntervalMs: 0 },
      { monitoringIntervalMs: 2 ** 31 },
    ]) {
      expect(() => new MemoryMonitor(config)).toThrow(/must be a number/);
      expect(() => monitor.configure(config)).toThrow(/must be a number/);
    }
  });

  it('measures real content and sees buckets and providers added later', async () => {
    expect((await monitor.getMemoryStats()).totalStats).toEqual({ chunkCount: 0, estimatedSizeMB: 0, availableStorageMB: 0 });

    const parent = bucket('parent');
    parent.addChunk(chunk('x'.repeat(2 * MB)));
    parent.addSubBucket({ name: 'child', domain: 'home' }).addChunk(chunk('y', { prompt: 'z'.repeat(MB) }));
    buckets.set('parent', parent);
    providers.set('p', provider('p', async () => quota(0, 10 * MB)));

    const stats = await monitor.getMemoryStats();
    expect(stats.bucketStats).toHaveLength(1);
    expect(stats.bucketStats[0].chunkCount).toBe(2);
    expect(stats.bucketStats[0].estimatedSizeMB).toBeCloseTo(3, 1);
    const byDomain = Object.fromEntries(stats.domainStats.map(entry => [entry.domain, entry.estimatedSizeMB]));
    expect(byDomain.work).toBeCloseTo(2, 1);
    expect(byDomain.home).toBeCloseTo(1, 1);
    expect(stats.totalStats.chunkCount).toBe(2);
    expect(stats.totalStats.availableStorageMB).toBeCloseTo(10);
  });

  it('reports a failing or disconnected provider without losing the others', async () => {
    providers.set('bad', provider('bad', async () => { throw new Error('quota service down'); }));
    providers.set('off', provider('off', async () => quota(1), false));
    providers.set('good', provider('good', async () => quota(90)));

    const stats = await monitor.getMemoryStats();
    expect(stats.providerStats.map(({ id, usagePercent }) => [id, usagePercent])).toEqual([['good', 90]]);
    expect(stats.unavailableProviders).toEqual([
      { id: 'bad', name: 'bad', error: 'quota service down' },
      { id: 'off', name: 'off', error: 'Not connected' },
    ]);

    await monitor.checkNow();
    expect(monitor.getAlerts().map(({ type, details }) => [type, details.providerId])).toEqual([
      ['system', 'bad'],
      ['provider-capacity', 'good'],
    ]);
  });

  it('never yields NaN or a false alarm for a provider without a usable total', async () => {
    providers.set('zero', provider('zero', async () => ({ used: 5, total: 0, available: 0 })));
    providers.set('unlimited', provider('unlimited', async () => quota(5, Number.MAX_SAFE_INTEGER)));
    const stats = await monitor.getMemoryStats();
    expect(stats.providerStats.map(entry => entry.usagePercent)).toEqual([0, expect.closeTo(0)]);
    await monitor.checkNow();
    expect(monitor.getAlerts()).toEqual([]);
  });

  it('keeps one alert while a condition persists, updated and still acknowledged', async () => {
    let used = 85;
    providers.set('p', provider('p', async () => quota(used)));
    await monitor.checkNow();
    const [alert] = monitor.getAlerts();
    expect(monitor.acknowledgeAlert(alert.id)).toBe(true);
    used = 88;
    await monitor.checkNow();
    await monitor.checkNow();

    expect(raised).toHaveLength(1);
    expect(monitor.getAlerts()).toEqual([]);
    expect(monitor.getAlerts(true)).toEqual([
      expect.objectContaining({ id: alert.id, acknowledged: true, details: expect.objectContaining({ usagePercent: 88 }) }),
    ]);
    expect(monitor.acknowledgeAlert('missing')).toBe(false);
  });

  it('raises again on escalation, but not when flapping around it', async () => {
    let used = 85;
    providers.set('p', provider('p', async () => quota(used)));
    await monitor.checkNow();
    monitor.acknowledgeAlert(monitor.getAlerts()[0].id);
    for (used of [97, 94, 97]) await monitor.checkNow();
    expect(raised.map(alert => alert.severity)).toEqual(['warning', 'critical']);
    expect(monitor.getAlerts()).toHaveLength(1);
    expect(monitor.getAlerts()[0].severity).toBe('critical');
  });

  it('raises again once a cleared condition returns', async () => {
    let used = 85;
    providers.set('p', provider('p', async () => quota(used)));
    await monitor.checkNow();
    monitor.acknowledgeAlert(raised[0].id);
    used = 10;
    await monitor.checkNow();
    expect(monitor.getAlerts(true)[0].resolvedAt).toBeDefined();
    used = 85;
    await monitor.checkNow();
    expect(raised).toHaveLength(2);
    expect(raised[1].id).not.toBe(raised[0].id);
    expect(monitor.getAlerts(true)).toHaveLength(1);
  });

  it('does not treat a provider outage as the end of its capacity problem', async () => {
    let failing = false;
    providers.set('p', provider('p', async () => {
      if (failing) throw new Error('down');
      return quota(85);
    }));
    await monitor.checkNow();
    monitor.acknowledgeAlert(raised[0].id);
    failing = true;
    await monitor.checkNow();
    failing = false;
    await monitor.checkNow();
    expect(raised.map(alert => alert.type)).toEqual(['provider-capacity', 'system']);
  });

  it('compares domain growth with the previous check only while the domain exists', async () => {
    const add = (size: number) => buckets.get('b')!.addChunk(chunk('x'.repeat(size)));
    buckets.set('b', bucket('b'));
    add(10_000);
    await monitor.checkNow();
    add(50_000);
    await monitor.checkNow();
    expect(raised.map(alert => alert.type)).toEqual(['domain-growth']);

    buckets.delete('b');
    await monitor.checkNow();
    buckets.set('b', bucket('b'));
    add(500_000);
    await monitor.checkNow();
    expect(raised).toHaveLength(1);
  });

  it('bounds resolved alerts', async () => {
    monitor = create({ bucketSizeThresholdMB: 0 });
    for (let i = 0; i < 150; i++) {
      buckets.set(`b${i}`, bucket(`b${i}`));
      buckets.get(`b${i}`)!.addChunk(chunk('x'));
    }
    await monitor.checkNow();
    expect(monitor.getAlerts()).toHaveLength(150);
    buckets.clear();
    await monitor.checkNow();
    expect(monitor.getAlerts()).toHaveLength(100);
  });

  it('contains callback failures and hands out copies', async () => {
    providers.set('a', provider('a', async () => quota(90)));
    providers.set('b', provider('b', async () => quota(90)));
    let calls = 0;
    monitor = create({
      alertCallback: alert => {
        alert.details = {};
        if (calls++ === 0) throw new Error('sync');
        return Promise.reject(new Error('async')) as unknown as void;
      },
    });
    await monitor.checkNow();
    await new Promise(resolve => setImmediate(resolve));
    expect(calls).toBe(2);
    expect(monitor.getAlerts().map(alert => alert.type)).toEqual(['provider-capacity', 'provider-capacity']);
    monitor.getAlerts()[0].acknowledged = true;
    expect(monitor.getAlerts()).toHaveLength(2);
    expect(monitor.getAlerts()[0].details.providerId).toBe('a');
  });

  describe('timer', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it('does not overlap slow checks and raises nothing after being stopped', async () => {
      let pending = 0;
      let release: (() => void) | undefined;
      providers.set('slow', provider('slow', () => {
        pending++;
        return new Promise(resolve => { release = () => resolve(quota(90)); });
      }));
      monitor = create({ monitoringIntervalMs: 10 });
      monitor.startMonitoring();
      await jest.advanceTimersByTimeAsync(100);
      expect(pending).toBe(1);
      monitor.stopMonitoring();
      release!();
      await jest.advanceTimersByTimeAsync(100);
      expect(raised).toEqual([]);
      expect(pending).toBe(1);
    });

    it('gives up on a provider that never answers', async () => {
      providers.set('hung', provider('hung', () => new Promise(() => {})));
      const stats = monitor.getMemoryStats();
      await jest.advanceTimersByTimeAsync(30_000);
      expect((await stats).unavailableProviders[0].error).toMatch(/No answer/);
    });

    it('applies a new interval to a running timer', async () => {
      let checks = 0;
      providers.set('p', provider('p', async () => { checks++; return quota(1); }));
      monitor.startMonitoring();
      await jest.advanceTimersByTimeAsync(1_000);
      expect(checks).toBe(1);
      monitor.configure({ monitoringIntervalMs: 100 });
      await jest.advanceTimersByTimeAsync(1_000);
      expect(checks).toBe(11);
    });
  });

  it('reports a failing source as a system alert and recovers', async () => {
    let fail = true;
    monitor = new MemoryMonitor({}, {
      buckets: () => { if (fail) throw new Error('not ready'); return buckets; },
      providers: () => providers,
    });
    await monitor.checkNow();
    await monitor.checkNow();
    expect(monitor.getAlerts()).toEqual([expect.objectContaining({ type: 'system', details: { error: 'not ready' } })]);
    fail = false;
    await monitor.checkNow();
    expect(monitor.getAlerts()[0].resolvedAt).toBeDefined();
  });
});
