# Memory monitoring

Usage statistics, and alerts when thresholds are exceeded.

```typescript
import { InfiniteContext } from '@ototao/infinite-context';

const context = new InfiniteContext({ embeddingFunction });
context.addMemoryAlertHandler((alert) => console.warn(alert.severity, alert.message));

await context.initialize({
  enableMemoryMonitoring: true,
  memoryMonitoringConfig: { bucketSizeThresholdMB: 200 },
});
```

| Setting | Default | Alert when |
| --- | --- | --- |
| `bucketSizeThresholdMB` | 100 | a root bucket, with its sub-buckets, holds more |
| `providerCapacityThresholdPercent` | 80 | a storage provider is fuller; critical from 95 |
| `domainGrowthThresholdPercent` | 50 | a domain grew by more since the previous check |
| `monitoringIntervalMs` | 60000 | time between checks |

Settings outside their valid range throw a `ConfigurationError`, before the store is opened. Without `enableMemoryMonitoring` they apply to `checkMemory()` only. The timer does not keep the process alive.

## Alerts

There is one alert per condition: a type (`bucket-size`, `provider-capacity`, `domain-growth` or `system`) and the bucket, provider or domain concerned. Handlers are called when it is raised or becomes more severe, not on every check. When the condition clears, the alert stays listed with `resolvedAt` set.

```typescript
for (const alert of context.getMemoryAlerts()) {
  console.log(alert.message);
  context.acknowledgeMemoryAlert(alert.id);
}
```

`checkMemory()` checks at once, whether or not monitoring is on, and resolves to the alerts not yet acknowledged.

## Statistics

`getMemoryStats()` resolves to:

- `bucketStats`: chunks and estimated size per root bucket
- `domainStats`: the same per domain
- `providerStats`: quota and usage per provider. Unlimited ones report `Number.MAX_SAFE_INTEGER`
- `unavailableProviders`: providers that are disconnected or did not answer, with the error
- `totalStats`: totals, and the storage available

Sizes estimate the text, embeddings and metadata held in memory. Deleted memories are not counted.

`MemoryManager` offers the same, with `configureMemoryMonitoring(config)`, `startMemoryMonitoring(config?)`, `stopMemoryMonitoring()`, `addAlertHandler` and `removeAlertHandler`.
