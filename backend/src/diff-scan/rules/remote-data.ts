import { ruleDataStore } from './rule-data-store';

const RULE_DATA_TIMEOUT_MS = 15_000;
const REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000;
/**
 * Outdated data is served this long before the next download attempt, so an outage does not slow down every scan.
 */
const STALE_RETRY_INTERVAL_MS = 10 * 60 * 1000;

export interface RuleDataLoader<T> {
  url: string;
  transform: (raw: string) => T;
  /** Stable key under which the last successfully downloaded payload is persisted for outage fallback. */
  cacheKey?: string;
}

export interface RuleLoadStatus {
  downloaded: boolean;
  /** Set when the feed is down and the data is the last good payload. */
  stale?: boolean;
}

export interface RuleLoadResult<T> extends RuleLoadStatus {
  data: T;
}

/**
 * Builds a loader for a remote rule-data source that downloads again after
 * `REFRESH_INTERVAL_MS`. When a download fails, the last good payload from
 * memory or from the store under `cacheKey` is used. Without one, the call
 * fails and the next call tries again.
 */
export function remoteDataLoader<T>(source: RuleDataLoader<T>): () => Promise<RuleLoadResult<T>> {
  let current: { data: T; expiresAt: number; stale?: boolean } | null = null;
  let pending: Promise<RuleLoadResult<T>> | null = null;

  const refresh = async (): Promise<RuleLoadResult<T>> => {
    try {
      const data = source.transform(await download(source));
      current = { data, expiresAt: Date.now() + REFRESH_INTERVAL_MS };

      return { data, downloaded: true };
    } catch (err) {
      const data = current?.data ?? (await persistedData(source));
      if (data === undefined) throw err;

      current = { data, expiresAt: Date.now() + STALE_RETRY_INTERVAL_MS, stale: true };

      return { data, downloaded: false, stale: true };
    }
  };

  return async () => {
    if (current && Date.now() < current.expiresAt) {
      return { data: current.data, downloaded: false, stale: current.stale };
    }
    if (pending) return { ...(await pending), downloaded: false };

    pending = refresh().finally(() => {
      pending = null;
    });

    return pending;
  };
}

async function download(source: RuleDataLoader<unknown>): Promise<string> {
  const response = await fetch(source.url, {
    headers: { 'user-agent': 'chaotic-next/diff-scan' },
    signal: AbortSignal.timeout(RULE_DATA_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Rule data download failed (${response.status}) for ${source.url}`);

  const raw = await response.text();
  if (source.cacheKey !== undefined) {
    void ruleDataStore()
      ?.save(source.cacheKey, raw)
      .catch(() => undefined);
  }

  return raw;
}

async function persistedData<T>(source: RuleDataLoader<T>): Promise<T | undefined> {
  if (source.cacheKey === undefined) return undefined;

  const raw = await ruleDataStore()
    ?.load(source.cacheKey)
    .catch(() => null);
  return raw === null || raw === undefined ? undefined : source.transform(raw);
}
