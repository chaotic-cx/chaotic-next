import {
  type AurMaintainerChange,
  type AurMaintainerInfo,
  type AurPackageMeta,
  type AurPackageScan,
  type AurRpcInfoResponse,
  type AurRpcPackage,
  type AurRpcSearchResponse,
  type AurScanStreamChunk,
  type DiffScanFinding,
} from '@chaotic-next/shared-lib';
import { type MergeRequestDiffSchema } from '@gitbeaker/core';
import { Injectable, NotFoundException, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { filter, Observable, Subject } from 'rxjs';
import { Repository } from 'typeorm';
import { classifyPkgbuild } from '../repo-manager/pkgbuild-classifier';
import { MAX_AMOUNT, MAX_DAYS_WINDOW } from '../utils/constants';
import { clampInt, mapWithConcurrency, nDaysInPast } from '../utils/functions';
import { type SseMessage, withSseKeepalive } from '../utils/sse';
import { AurAuthService } from './aur-auth.service';
import { commentThreatFinding, evaluateCommentThreats, parseAurComments } from './aur-comments';
import { AurMaintainerSnapshot } from './aur-maintainer-snapshot.entity';
import { AurMirrorService } from './aur-mirror.service';
import { AurScanMetric, type AurScanSource } from './aur-scan-metric.entity';
import { AurResponseCache } from './aur-response-cache';
import { DiffScanService } from './diff-scan.service';
import { extractIndicators, type ScanIndicator } from './indicators';
import { parsePkgbuild } from './pkgbuild';
import { capScanPaths, type RepoFiles, splitTextFiles, toRepoFile } from './repo-files';
import { maskEchoHeredocs } from './rules/diff-utils';
import { readTarGz, type TarEntry } from './tar-archive';
import { VirustotalService } from './virustotal.service';

const AUR_INFO_URL = 'https://aur.archlinux.org/rpc/v5/info';
const AUR_SEARCH_URL = 'https://aur.archlinux.org/rpc/v5/search';
const AUR_PACKAGE_URL = 'https://aur.archlinux.org/packages';
const AUR_SNAPSHOT_URL = 'https://aur.archlinux.org/cgit/aur.git/snapshot';
const MAX_SNAPSHOT_BYTES = 32 * 1024 * 1024;
const AUR_FETCH_TIMEOUT_MS = 15_000;
const MAINTAINER_NOVICE_TENURE_MS = 180 * 24 * 60 * 60 * 1000;
const INFO_BATCH_WINDOW_MS = 50;
const INFO_BATCH_SIZE = 50;
const MAINTAINER_PROFILE_TTL_MS = 60 * 60 * 1000;
const MAINTAINER_LOOKUP_CONCURRENCY = 3;
const MAX_RECENT_SCANS = 10;
const SECONDS_TO_MS = 1000;
const HTTP_SERVER_ERROR_MIN = 500;

interface PackageFiles extends RepoFiles {
  pkgbuild: string;
}

export interface AurScanOptions {
  /**
   * VirusTotal enrichment runs by default (internal/MR scans). The controller
   * derives this server-side from the request's auth session — anonymous
   * frontend scans get no VirusTotal lookups.
   */
  withVirusTotal?: boolean;
  withLlm?: boolean;
  source?: AurScanSource;
}

@Injectable()
export class AurScanService {
  private readonly scans = new Map<string, AurPackageScan>();
  private readonly scanUpdates = new Subject<AurPackageScan>();
  private readonly maintainerProfiles = new Map<string, { profile: AurMaintainerInfo; fetchedAt: number }>();
  private readonly aurResponses = new AurResponseCache();
  private infoBatch: { name: string; resolve: (info: AurRpcPackage | undefined) => void }[] = [];
  private infoBatchTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly diffScanService: DiffScanService,
    private readonly virustotalService: VirustotalService,
    private readonly aurAuthService: AurAuthService,
    @InjectPinoLogger(AurScanService.name) private readonly pino: PinoLogger,
    @Optional()
    @InjectRepository(AurMaintainerSnapshot)
    private readonly snapshotRepository?: Repository<AurMaintainerSnapshot>,
    @Optional()
    @InjectRepository(AurScanMetric)
    private readonly metricRepository?: Repository<AurScanMetric>,
    @Optional() private readonly aurMirror?: AurMirrorService,
  ) {}

  getScan(packageName: string): AurPackageScan | null {
    return this.scans.get(packageName.toLowerCase()) ?? null;
  }

  streamScan(packageName: string): Observable<SseMessage<AurScanStreamChunk>> {
    const current = this.getScan(packageName);
    if (!current) throw new NotFoundException(`No scan recorded for "${packageName}"`);

    /**
     * Scans can stay quiet for a long time (e.g. VirusTotal lookups), so the
     * stream needs keepalives to survive proxy idle timeouts.
     */
    return withSseKeepalive(
      new Observable<SseMessage<AurScanStreamChunk>>((subscriber) => {
        const emit = (scan: AurPackageScan): void => {
          const settled = scan.status === 'done' || scan.status === 'failed';
          subscriber.next({ data: { scan: { ...scan }, complete: settled } });
          if (settled) {
            subscriber.complete();
          }
        };

        emit(current);
        const updates = this.scanUpdates
          .pipe(filter((scan) => scan.packageName === current.packageName))
          .subscribe(emit);
        return () => updates.unsubscribe();
      }),
    );
  }

  async getMetrics(): Promise<Record<AurScanSource, number> & { total: number }> {
    if (!this.metricRepository) return { anonymous: 0, authorized: 0, automated: 0, total: 0 };

    const rows = await this.metricRepository
      .createQueryBuilder('m')
      .select('m.source', 'source')
      .addSelect('COUNT(*)', 'count')
      .groupBy('m.source')
      .getRawMany<{ source: AurScanSource; count: string }>();
    const map = { anonymous: 0, authorized: 0, automated: 0 } as Record<AurScanSource, number>;
    for (const row of rows) map[row.source] = Number(row.count);

    return { ...map, total: map.anonymous + map.authorized + map.automated };
  }

  async getTopScannedPackages(options: {
    amount: number;
    days?: number;
  }): Promise<{ packageName: string; count: string }[]> {
    const amount = clampInt(options.amount, 1, MAX_AMOUNT);
    if (!this.metricRepository) return [];

    const query = this.metricRepository
      .createQueryBuilder('m')
      .select('m.packageName', 'packageName')
      .addSelect('COUNT(*)', 'count')
      .groupBy('m.packageName')
      .orderBy('count', 'DESC')
      .limit(amount);
    if (options.days !== undefined) {
      query.where('m.createdAt > :date', { date: nDaysInPast(clampInt(options.days, 1, MAX_DAYS_WINDOW)) });
    }

    return query.getRawMany();
  }

  async startScan(packageName: string, options?: AurScanOptions): Promise<AurPackageScan> {
    const scan: AurPackageScan = {
      packageName,
      packageBase: '',
      status: 'scanning',
      sources: [],
      scannedFiles: [],
      findings: [],
      vtReports: [],
      vtPending: 0,
      maintainers: [],
      packageMeta: {
        votes: 0,
        popularity: 0,
        firstSubmitted: '',
        outOfDate: false,
        orphaned: false,
      },
      startedAt: new Date().toISOString(),
    };
    this.rememberScan(scan);
    this.pino.info({ packageName }, 'AUR scan started');

    const phaseMs: Record<string, number> = {};
    try {
      const info = await timed(phaseMs, 'info', () => this.fetchInfo(packageName));
      if (!info?.PackageBase) throw new NotFoundException(`No AUR package named "${packageName}"`);

      const packageBase = info.PackageBase;
      scan.packageBase = packageBase;

      const [status, packageFiles, commentPage] = await Promise.all([
        timed(phaseMs, 'maintainers', () => this.maintainerStatus(info)),
        timed(phaseMs, 'files', () => this.collectPackageFiles(packageBase)),
        timed(phaseMs, 'comments', () => this.fetchCommentPage(packageBase)),
      ]);
      scan.packageMeta = status.meta;
      scan.maintainers = status.maintainers;
      scan.maintainerChange = status.change ?? undefined;

      const changes = [fullFileDiff('PKGBUILD', packageFiles.pkgbuild)];
      const parsed = parsePkgbuild(changes[0]);

      // parsePkgbuild already resolves PKGBUILD variables, so sources are actual URLs.
      scan.sources = parsed?.entries.map((entry) => entry.raw) ?? [];

      // The PKGBUILD is part of the tree; ship exactly one copy (first) and scan it exactly once.
      const otherFiles = packageFiles.files.filter((file) => file.name !== 'PKGBUILD');
      scan.sourceFiles = [{ name: 'PKGBUILD', content: packageFiles.pkgbuild }, ...otherFiles];
      scan.skippedBinaryFiles = packageFiles.skippedBinaryFiles;
      changes.push(...otherFiles.map((file) => fullFileDiff(file.name, file.content)));
      scan.scannedFiles = changes.map((change) => change.new_path);

      const withLlm = options?.withLlm ?? options?.withVirusTotal ?? true;
      scan.findings = this.dedupeFindings(
        await timed(phaseMs, 'rules', () =>
          this.diffScanService.scanDiffs(changes, undefined, 'full-file', this.packageDependencies.bind(this), withLlm),
        ),
      );

      if (isBeforeCutoff(scan.packageMeta.firstSubmitted)) {
        scan.findings = scan.findings.filter((finding) => !isPromptingFinding(finding));
      }

      scan.pkgTypes = classifyPkgbuild(packageFiles.pkgbuild);

      this.appendCommentThreat(scan, commentPage);

      const indicators = extractIndicators(
        changes.map((change) => ({ ...change, diff: maskEchoHeredocs(change.diff) })),
      );
      scan.vtPending = indicators.length;
      const withVirusTotal = options?.withVirusTotal ?? true;
      if (withVirusTotal && this.virustotalService.enabled && indicators.length > 0) {
        scan.status = 'awaiting-vt';
        void this.enrichVirusTotal(scan, indicators);
      } else {
        scan.vtPending = 0;
        scan.status = 'done';
      }
    } catch (err) {
      scan.status = 'failed';
      scan.error = err instanceof Error ? err.message : String(err);
      this.pino.warn({ err, packageName }, 'AUR scan failed');
    }

    this.pino.info(
      {
        packageName,
        durationMs: Date.now() - Date.parse(scan.startedAt),
        phaseMs,
        findingCount: scan.findings.length,
      },
      'AUR scan finished',
    );
    if (options?.source && this.metricRepository) {
      await this.metricRepository.save({ packageName, source: options.source }).catch((err) => {
        this.pino.warn({ err, packageName }, 'Failed to save aur scan metric');
      });
    }

    this.scanUpdates.next({ ...scan });

    return { ...scan };
  }

  private async enrichVirusTotal(scan: AurPackageScan, indicators: ScanIndicator[]): Promise<void> {
    try {
      scan.vtReports = await this.virustotalService.reportOn(indicators);
    } catch (err) {
      this.pino.warn({ err, packageName: scan.packageName }, 'VirusTotal enrichment failed');
    } finally {
      scan.vtPending = 0;
      scan.status = 'done';
      this.scanUpdates.next({ ...scan });
    }
  }

  /** Best-effort community signal. An unavailable comment section never fails the scan. */
  private async fetchCommentPage(packageBase: string): Promise<string | null> {
    try {
      const page = await this.fetchAur(`${AUR_PACKAGE_URL}/${encodeURIComponent(packageBase)}`);
      if (page.ok) return await page.text();

      this.pino.warn({ packageBase, status: page.status }, 'Comment page request failed');
    } catch (err) {
      this.pino.debug({ err, packageBase }, 'Comment check unavailable');
    }

    return null;
  }

  private appendCommentThreat(scan: AurPackageScan, commentPage: string | null): void {
    if (commentPage === null) return;

    const verdict = evaluateCommentThreats(parseAurComments(commentPage), scan.packageMeta);
    if (!verdict) return;

    scan.findings.push(commentThreatFinding(verdict, scan.packageBase));
  }

  /** Packages missing from the AUR response are absent so callers retry them. */
  async maintainerStatusFor(
    packageNames: string[],
  ): Promise<
    Map<string, { maintainers: AurMaintainerInfo[]; meta: AurPackageMeta; change: AurMaintainerChange | null }>
  > {
    const infos = await this.fetchInfos(packageNames);
    const validInfos = infos.filter((info) => info.Name !== undefined && info.PackageBase !== undefined);
    const entries = await mapWithConcurrency(
      validInfos,
      async (info) => [info.Name as string, await this.maintainerStatus(info)] as const,
      MAINTAINER_LOOKUP_CONCURRENCY,
    );
    return new Map(entries);
  }

  async packageDependencies(packageName: string): Promise<string[] | null> {
    const info = await this.fetchInfo(packageName);
    if (!info?.PackageBase) return null;

    return info.Depends ?? [];
  }

  private async fetchInfos(packageNames: string[]): Promise<AurRpcPackage[]> {
    if (packageNames.length === 0) return [];

    try {
      const query = packageNames.map((name) => `arg[]=${encodeURIComponent(name)}`).join('&');
      const response = await this.fetchAur(`${AUR_INFO_URL}?${query}`);
      if (!response.ok) {
        this.pino.warn({ count: packageNames.length, status: response.status }, 'AUR multiinfo request failed');
        return [];
      }

      return ((await response.json()) as AurRpcInfoResponse).results ?? [];
    } catch (err) {
      this.pino.warn({ err, count: packageNames.length }, 'AUR multiinfo request failed');
      return [];
    }
  }

  private async maintainerStatus(info: AurRpcPackage): Promise<{
    maintainers: AurMaintainerInfo[];
    meta: AurPackageMeta;
    change: AurMaintainerChange | null;
  }> {
    const maintainers = await this.collectMaintainers(info);
    const usernames = maintainers.map((maintainer) => maintainer.username);
    const change = await this.diffAgainstSnapshot(info.Name ?? '', usernames);
    return { maintainers, meta: packageMetaOf(info), change };
  }

  private async diffAgainstSnapshot(packageName: string, usernames: string[]): Promise<AurMaintainerChange | null> {
    if (!this.snapshotRepository || packageName === '') return null;

    try {
      const snapshot = await this.snapshotRepository.findOne({ where: { packageName } });
      const previous = snapshot?.maintainers;
      await this.snapshotRepository.upsert({ packageName, maintainers: usernames }, ['packageName']);
      if (previous === undefined) return null;

      const added = usernames.filter((username) => !previous.includes(username));
      const removed = previous.filter((username) => !usernames.includes(username));
      if (added.length === 0 && removed.length === 0) return null;

      return { previous, added, removed, detectedAt: new Date().toISOString() };
    } catch (err) {
      this.pino.warn({ err, packageName }, 'Maintainer snapshot failed');
      return null;
    }
  }

  private fetchInfo(packageName: string): Promise<AurRpcPackage | undefined> {
    return new Promise((resolve) => {
      this.infoBatch.push({ name: packageName, resolve });
      if (this.infoBatch.length >= INFO_BATCH_SIZE) {
        void this.flushInfoBatch();
      } else if (this.infoBatchTimer === null) {
        this.infoBatchTimer = setTimeout(() => void this.flushInfoBatch(), INFO_BATCH_WINDOW_MS);
      }
    });
  }

  private async flushInfoBatch(): Promise<void> {
    const batch = this.infoBatch;
    this.infoBatch = [];
    if (this.infoBatchTimer !== null) {
      clearTimeout(this.infoBatchTimer);
      this.infoBatchTimer = null;
    }
    if (batch.length === 0) return;

    try {
      const query = batch.map((entry) => `arg[]=${encodeURIComponent(entry.name)}`).join('&');
      const response = await this.fetchAur(`${AUR_INFO_URL}?${query}`);
      if (!response.ok) {
        // An AUR outage must not masquerade as "packages do not exist".
        this.pino.warn({ count: batch.length, status: response.status }, 'AUR multiinfo request failed');
      }

      const results = response.ok ? (((await response.json()) as AurRpcInfoResponse).results ?? []) : [];
      const byName = new Map(results.map((info) => [info.Name, info]));
      for (const entry of batch) entry.resolve(byName.get(entry.name));
    } catch (err) {
      this.pino.warn({ err, count: batch.length }, 'AUR multiinfo request failed');
      for (const entry of batch) entry.resolve(undefined);
    }
  }

  private async collectMaintainers(info: AurRpcPackage): Promise<AurMaintainerInfo[]> {
    const usernames = [...new Set([info.Maintainer ?? '', ...(info.CoMaintainers ?? [])])].filter(
      (username) => username !== '',
    );
    const fallbackDate = new Date(unixSecondsToMs(info.FirstSubmitted ?? 0));
    return Promise.all(usernames.map((username) => this.maintainerProfile(username, fallbackDate)));
  }

  private async maintainerProfile(username: string, fallbackDate: Date): Promise<AurMaintainerInfo> {
    const cached = this.maintainerProfiles.get(username);
    if (cached && Date.now() - cached.fetchedAt < MAINTAINER_PROFILE_TTL_MS) return cached.profile;

    const profile = await this.fetchMaintainerProfile(username, fallbackDate);
    this.maintainerProfiles.set(username, { profile, fetchedAt: Date.now() });

    return profile;
  }

  private async fetchMaintainerProfile(username: string, fallbackDate: Date): Promise<AurMaintainerInfo> {
    try {
      const response = await this.fetchAur(`${AUR_SEARCH_URL}?by=maintainer&arg=${encodeURIComponent(username)}`);
      if (!response.ok) {
        this.pino.warn({ username, status: response.status }, 'Maintainer search failed');
      }

      const results = response.ok ? (((await response.json()) as AurRpcSearchResponse).results ?? []) : [];

      /**
       * Real account age comes from the scraped AUR profile; until it is
       * available, the maintainer's oldest package submission approximates it.
       */
      const registeredDate =
        (await this.aurAuthService.getMaintainerRegistrationDate(username)) ??
        new Date(
          results.reduce(
            (oldest, pkg) => Math.min(oldest, unixSecondsToMs(pkg.FirstSubmitted ?? 0)),
            fallbackDate.getTime(),
          ),
        );
      const novice = Date.now() - registeredDate.getTime() < MAINTAINER_NOVICE_TENURE_MS;
      return {
        username,
        packagesMaintained: results.length,
        totalVotes: results.reduce((sum, pkg) => sum + (pkg.NumVotes ?? 0), 0),
        registeredDate: registeredDate.toISOString(),
        novice,
      };
    } catch (err) {
      this.pino.debug({ err, username }, 'Maintainer profile unavailable');
      return {
        username,
        packagesMaintained: 0,
        totalVotes: 0,
        registeredDate: fallbackDate.toISOString(),
        novice: Date.now() - fallbackDate.getTime() < MAINTAINER_NOVICE_TENURE_MS,
      };
    }
  }

  /**
   * Ships every textual file of the AUR repo. Binary or oversized paths are reported instead.
   * The AUR snapshot comes first because a mirror branch fetch takes 10-40 s.
   */
  private async collectPackageFiles(packageBase: string): Promise<PackageFiles> {
    const snapshot = await this.fetchSnapshotEntries(packageBase);
    if (snapshot) return packageFilesFromSnapshot(packageBase, snapshot);

    this.pino.warn({ packageBase }, 'AUR snapshot unavailable, reading package files from mirror');
    const mirrored = await this.readMirrorPackageFiles(packageBase);
    if (mirrored) return mirrored;

    throw new Error(`AUR web interface and mirror are unavailable for the PKGBUILD of ${packageBase}`);
  }

  private async readMirrorPackageFiles(packageBase: string): Promise<PackageFiles | undefined> {
    const repoFiles = await this.aurMirror?.readPackageFiles(packageBase);
    if (!repoFiles) return undefined;

    const pkgbuild =
      repoFiles.files.find((file) => file.name === 'PKGBUILD') ??
      (await this.aurMirror?.readTextFile(packageBase, 'PKGBUILD'));
    if (!pkgbuild || !('content' in pkgbuild)) return undefined;

    return { pkgbuild: pkgbuild.content, ...repoFiles };
  }

  /**
   * One snapshot request replaces per-file cgit requests, which AUR throttles to about one per second.
   * Resolves to undefined when the snapshot is unavailable or unreadable.
   */
  private async fetchSnapshotEntries(packageBase: string): Promise<TarEntry[] | undefined> {
    const response = await this.fetchAur(`${AUR_SNAPSHOT_URL}/${encodeURIComponent(packageBase)}.tar.gz`).catch(
      (err: unknown) => {
        this.pino.debug({ err, packageBase }, 'AUR snapshot request failed');
        return undefined;
      },
    );
    if (!response || response.status >= HTTP_SERVER_ERROR_MIN) return undefined;
    if (!response.ok) throw new NotFoundException(`No PKGBUILD found for ${packageBase}`);

    try {
      return readTarGz(new Uint8Array(await response.arrayBuffer()), MAX_SNAPSHOT_BYTES);
    } catch (err) {
      this.pino.warn({ err, packageBase }, 'AUR snapshot unreadable');
      return undefined;
    }
  }

  private async fetchAur(url: string): Promise<Response> {
    return this.aurResponses.run(url, () =>
      fetch(url, {
        headers: { 'user-agent': 'chaotic-next/aur-scan' },
        signal: AbortSignal.timeout(AUR_FETCH_TIMEOUT_MS),
      }),
    );
  }

  clearAurCache(): void {
    this.aurResponses.clear();
  }

  async searchAur(query: string): Promise<string[]> {
    if (query.length < 3) return [];

    try {
      const response = await this.fetchAur(`${AUR_SEARCH_URL}?arg=${encodeURIComponent(query)}`);
      if (!response.ok) {
        this.pino.warn({ query, status: response.status }, 'AUR search failed');
        return [];
      }

      const data = (await response.json()) as AurRpcSearchResponse;
      return data.results?.map((pkg) => pkg.Name ?? '') ?? [];
    } catch (err) {
      this.pino.warn({ err, query }, 'AUR search failed');
      return [];
    }
  }

  /** Keeps the first finding per rule and file, so repeated matches collapse to one. */
  private dedupeFindings(findings: DiffScanFinding[]): DiffScanFinding[] {
    const seen = new Set<string>();
    return findings.filter((finding) => {
      const key = `${finding.ruleId}:${finding.file}`;
      if (seen.has(key)) return false;

      seen.add(key);

      return true;
    });
  }

  private rememberScan(scan: AurPackageScan): void {
    this.scans.set(scan.packageName.toLowerCase(), scan);
    const recent = [...this.scans.values()].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    while (recent.length > MAX_RECENT_SCANS) {
      const evicted = recent.shift();
      if (evicted) {
        this.scans.delete(evicted.packageName.toLowerCase());
      }
    }
  }
}

function unixSecondsToMs(seconds: number): number {
  return seconds * SECONDS_TO_MS;
}

async function timed<T>(phaseMs: Record<string, number>, phase: string, run: () => Promise<T>): Promise<T> {
  const startedAt = Date.now();
  try {
    return await run();
  } finally {
    phaseMs[phase] = Date.now() - startedAt;
  }
}

function packageFilesFromSnapshot(packageBase: string, entries: TarEntry[]): PackageFiles {
  const root = `${packageBase}/`;
  const files = entries
    .filter((entry) => entry.path.startsWith(root))
    .map((entry) => ({ name: entry.path.slice(root.length), file: toRepoFile(entry.bytes) }));
  const pkgbuild = files.find(({ name }) => name === 'PKGBUILD')?.file;
  if (!pkgbuild || !('content' in pkgbuild)) throw new NotFoundException(`No PKGBUILD found for ${packageBase}`);

  const kept = new Set(capScanPaths(files.map(({ name }) => name)));
  const selected = files.filter(({ name }) => kept.has(name));
  return {
    pkgbuild: pkgbuild.content,
    ...splitTextFiles(
      selected.map(({ name }) => name),
      selected.map(({ file }) => file),
    ),
  };
}

function packageMetaOf(info: AurRpcPackage): AurPackageMeta {
  return {
    votes: info.NumVotes ?? 0,
    popularity: info.Popularity ?? 0,
    firstSubmitted: new Date(unixSecondsToMs(info.FirstSubmitted ?? 0)).toISOString(),
    outOfDate: info.OutOfDate !== null && info.OutOfDate !== undefined,
    orphaned: info.Maintainer === null || info.Maintainer === undefined || info.Maintainer === '',
  };
}

const CUTOFF_MS = Date.parse('2026-06-03T00:00:00.000Z');

function isBeforeCutoff(firstSubmitted: string | undefined): boolean {
  if (!firstSubmitted) return false;

  const ts = Date.parse(firstSubmitted);
  if (Number.isNaN(ts) || ts === 0) return false;

  return ts < CUTOFF_MS;
}

function isPromptingFinding(finding: DiffScanFinding): boolean {
  return (
    (finding as { informational?: boolean }).informational === true ||
    (finding as { countsTowardMalwareScan?: boolean }).countsTowardMalwareScan === false
  );
}

/** The whole file framed as an all-added diff so the rule catalog can scan it. */
function fullFileDiff(path: string, content: string): MergeRequestDiffSchema {
  const lines = content.split('\n');
  return {
    diff: [`@@ -0,0 +1,${lines.length} @@`, ...lines.map((line) => `+${line}`)].join('\n'),
    new_path: path,
    old_path: path,
    new_file: true,
  } as MergeRequestDiffSchema;
}
