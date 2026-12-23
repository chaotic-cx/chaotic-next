import { Package, Repo } from '../../builder/builder.entity';
import { EntityLookupService } from '../../builder/entity-lookup.service';
import {
  BumpType,
  type PackageBumpEntry,
  type PackageConfig,
  type RepoUpdateRunParams,
  TriggerType,
} from '../../interfaces/repo-manager';
import { isSourceCompiledPackage } from '../pkgbuild-classifier';
import { ArchlinuxPackage, PackageBump, PackageElfAnalysis } from '../repo-manager.entity';
import { type BumpCommitAction, REPO_WRITER, type RepoReader, type RepoWriter } from '../repo-rw';
import { CHAOTIC_PKG_TYPE } from '../signal';
import { applyPackageBump, parseCiConfig } from './bump-config';
import { Inject, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { In, MoreThanOrEqual, Repository } from 'typeorm';

// A `.CI/config` flag is on when its value is "1".
const CI_FLAG_SIGNAL_SCAN_IGNORE = 'CI_SIGNAL_SCAN_IGNORE';

// Prebuilt binaries cannot be rebuilt from source.
const NON_SOURCE_PKGNAME_FRAGMENTS = ['-bin', '-appimage', '-snap', '-support', '-meta'] as const;

interface PreparedBump {
  param: RepoUpdateRunParams;
  entry: PackageBumpEntry;
}

function archChangeTime(entry: RepoUpdateRunParams): Date | null {
  if (entry.isMissedBreak) return null;

  if (entry.triggerFrom !== TriggerType.ARCH || !(entry.archPkg instanceof ArchlinuxPackage)) return null;

  return entry.archPkg.lastUpdated;
}

interface PackageEvent {
  pkgId: number;
  at: Date;
}

function happenedAfterChange(entry: RepoUpdateRunParams, events: PackageEvent[]): boolean {
  const changedAt = archChangeTime(entry);
  if (changedAt === null) return false;

  return events.some((event) => event.pkgId === entry.pkg.id && event.at >= changedAt);
}

function isPrebuiltBinary(entry: RepoUpdateRunParams): boolean {
  return NON_SOURCE_PKGNAME_FRAGMENTS.some((fragment) => entry.pkg.pkgname.includes(fragment));
}

export function isCiFlagEnabled(configs: Record<string, string | undefined>, key: string): boolean {
  return configs[key] === '1';
}

/**
 * Executes the bump pipeline: rewrites each flagged package's `.CI/config`
 * (bumpSinglePackage), records a PackageBump row as the audit trail, and
 * commits all rewritten configs back to the repo in one atomic commit.
 */
@Injectable()
export class BumpService {
  constructor(
    @InjectRepository(Package)
    private readonly packagesRepository: Repository<Package>,
    @Inject(REPO_WRITER)
    private readonly repoWriter: RepoWriter,
    private readonly lookup: EntityLookupService,
    @InjectPinoLogger(BumpService.name) private readonly pino: PinoLogger,
  ) {}

  async bumpAndPush(needsRebuild: RepoUpdateRunParams[], reader: RepoReader, repo: Repo): Promise<PackageBumpEntry[]> {
    const prepared = await this.prepareBumps(needsRebuild, reader);
    await this.pushChanges(
      prepared.map(({ param }) => param),
      repo,
    );
    await this.recordBumps(prepared);

    return prepared.map(({ entry }) => entry);
  }

  /**
   * A package built after the Arch change already links against the new release.
   * A new package has no bump, so its scan time shows that it was built after the change.
   * Broken dependencies come from the current scan itself, so a late scan does not disprove them.
   */
  async dropAlreadyBumpedForArch(needsRebuild: RepoUpdateRunParams[]): Promise<RepoUpdateRunParams[]> {
    const archTriggered = needsRebuild.filter((entry) => archChangeTime(entry) !== null);
    if (archTriggered.length === 0) return needsRebuild;

    const changeTimes = archTriggered.map((entry) => archChangeTime(entry)?.getTime() ?? Number.POSITIVE_INFINITY);
    const earliestChange = new Date(Math.min(...changeTimes));
    const pkgIds = archTriggered.map((entry) => entry.pkg.id);
    const [earlierBumps, laterScans] = await Promise.all([
      this.findBumpsSince(pkgIds, earliestChange),
      this.findChaoticScansSince(pkgIds, earliestChange),
    ]);
    const notYetBumped = needsRebuild.filter((entry) => !happenedAfterChange(entry, earlierBumps));
    this.logSkipped(needsRebuild, notYetBumped, 'Skipped packages with a bump after the Arch change');

    const notYetBuilt = notYetBumped.filter(
      (entry) => entry.bumpType === BumpType.BROKEN_DEPS || !happenedAfterChange(entry, laterScans),
    );
    this.logSkipped(notYetBumped, notYetBuilt, 'Skipped packages built after the Arch change');

    return notYetBuilt;
  }

  private async findBumpsSince(pkgIds: number[], since: Date): Promise<PackageEvent[]> {
    const bumps = await this.packagesRepository.manager.find(PackageBump, {
      where: { pkg: { id: In(pkgIds) }, timestamp: MoreThanOrEqual(since) },
      relations: { pkg: true },
      select: { id: true, timestamp: true, pkg: { id: true } },
    });
    return bumps.map((bump) => ({ pkgId: bump.pkg.id, at: bump.timestamp }));
  }

  private async findChaoticScansSince(pkgIds: number[], since: Date): Promise<PackageEvent[]> {
    const scans = await this.packagesRepository.manager.find(PackageElfAnalysis, {
      where: { pkgType: CHAOTIC_PKG_TYPE, pkgId: In(pkgIds), scannedAt: MoreThanOrEqual(since) },
      select: { id: true, pkgId: true, scannedAt: true },
    });
    return scans.map((scan) => ({ pkgId: scan.pkgId, at: scan.scannedAt }));
  }

  private logSkipped(before: RepoUpdateRunParams[], after: RepoUpdateRunParams[], message: string): void {
    const skipped = before.filter((entry) => !after.includes(entry)).map((entry) => entry.pkg.pkgname);
    if (skipped.length === 0) return;

    this.pino.info({ count: skipped.length, pkgnames: skipped }, message);
  }

  private async prepareBumps(needsRebuild: RepoUpdateRunParams[], reader: RepoReader): Promise<PreparedBump[]> {
    const sourceBuilt = needsRebuild.filter((param) => !isPrebuiltBinary(param));
    this.logSkipped(needsRebuild, sourceBuilt, 'Skipped prebuilt binary packages');

    const prepared: PreparedBump[] = [];
    for (const param of sourceBuilt) {
      const existing = prepared.find(({ entry }) => entry.pkg.pkgname === param.pkg.pkgname);
      if (existing) {
        this.pino.warn({ trigger: existing.entry.triggerName, pkgname: param.pkg.pkgname }, 'Already bumped, skipping');
        continue;
      }

      param.bumpedConfigContent = await this.bumpSinglePackage(reader, param.pkg.pkgname, param.pkg.repo);

      if (param.bumpType === BumpType.MANUAL) {
        this.pino.info({ pkgname: param.pkg.pkgname }, 'Rebuilding manually');
      } else {
        this.pino.info(
          { pkgname: param.pkg.pkgname, trigger: param.archPkg.pkgname },
          'Rebuilding because of changed package',
        );
      }

      // A manual bump has no triggering package, so omit the self-referential name.
      const triggerName = param.bumpType === BumpType.MANUAL ? undefined : param.archPkg.pkgname;
      const entry: PackageBumpEntry = {
        pkg: param.pkg,
        bumpType: param.bumpType,
        trigger: param.archPkg.id,
        triggerFrom: param.triggerFrom,
        triggerName,
        details: param.details,
      };
      prepared.push({ param, entry });
      param.gotBumped = true;
    }

    return prepared;
  }

  private async recordBumps(prepared: PreparedBump[]): Promise<void> {
    for (const { param, entry } of prepared) {
      this.recordBumpTrigger(param);
      await this.packagesRepository.manager.transaction(async (manager) => {
        await manager.save(Package, param.pkg);
        await manager.save(PackageBump, entry);
      });
    }
  }

  private recordBumpTrigger(param: RepoUpdateRunParams): void {
    if (param.bumpType === BumpType.MANUAL) return;

    const triggers = param.pkg.bumpTriggers ?? [];
    const existing = triggers.find((trigger) => trigger.pkgname === param.archPkg.pkgname);
    if (existing) {
      existing.archVersion = param.archPkg.version ?? '';
    } else {
      triggers.push({ pkgname: param.archPkg.pkgname, archVersion: param.archPkg.version ?? '' });
    }

    param.pkg.bumpTriggers = triggers;
  }

  /**
   * Forwards prepareBumps' rewritten `.CI/config`s to the writer as one atomic commit per repo.
   */
  async pushChanges(needsRebuild: RepoUpdateRunParams[], repo: Repo): Promise<void> {
    const actions: BumpCommitAction[] = [];
    for (const param of needsRebuild) {
      if (!param.bumpedConfigContent) continue;

      actions.push({
        pkgname: param.pkg.pkgname,
        content: param.bumpedConfigContent,
        bumpType: param.bumpType,
        // A manual bump has no triggering package, so omit the "triggered by" clause.
        triggerName: param.bumpType === BumpType.MANUAL ? undefined : param.archPkg.pkgname,
        details: param.details,
      });
    }

    if (actions.length === 0) return;

    this.pino.info({ count: actions.length, repo: repo.name }, 'Committing bumps via GitLab API');
    await this.repoWriter.commitBumps(repo, actions);
  }

  async readPackageConfig(
    reader: RepoReader,
    opts: { pkgbaseDir: string; repo?: Repo; pkgInDb?: Package },
  ): Promise<PackageConfig> {
    /**
     * When the caller already has the package row (e.g. a batch loop over
     * allPackages), pass it in to skip a getOrCreatePackage() round-trip per call —
     * otherwise this is a mutex-guarded find+relations on every iteration.
     */
    const { pkgbaseDir, repo, pkgInDb } = opts;
    let pkg = pkgInDb;
    if (!pkg) {
      if (!repo) throw new Error(`readPackageConfig for ${pkgbaseDir} needs either pkgInDb or repo`);

      pkg = await this.lookup.getOrCreatePackage(pkgbaseDir, repo);
    }

    const currentTriggersInDb: { pkgname: string; archVersion: string }[] = pkg.bumpTriggers ?? [];

    const configText = await reader.readFile(`${pkgbaseDir}/.CI/config`).catch(() => '');
    const configs = parseCiConfig(configText);
    if (!configs['CI_REBUILD_TRIGGERS'] && currentTriggersInDb.length > 0) {
      this.pino.debug({ pkgbaseDir }, 'Removing rebuild triggers from database');
      pkg.bumpTriggers = null;
      this.savePackageInBackground(pkg);
    }

    const pkgbuildText = await reader.readFile(`${pkgbaseDir}/PKGBUILD`).catch(() => '');
    const skipSignalScan = isCiFlagEnabled(configs, CI_FLAG_SIGNAL_SCAN_IGNORE);
    const isSourceCompiled = isSourceCompiledPackage(pkgbuildText);
    if (pkg.skipSignalScan !== skipSignalScan || pkg.isSourceCompiled !== isSourceCompiled) {
      pkg.skipSignalScan = skipSignalScan;
      pkg.isSourceCompiled = isSourceCompiled;

      // syncSplitPackageFlags copies these flags after the loop, so the save must finish first.
      await this.packagesRepository.save(pkg);
    }

    return { configs, pkgInDb: pkg };
  }

  /**
   * Only the pkgbase row gets the flags from the PKGBUILD and `.CI/config`. The
   * ELF analyses belong to the binary rows, so a split package (`freeipa-client`
   * of `freeipa`) copies the flags from its pkgbase row.
   */
  async syncSplitPackageFlags(repo: Repo): Promise<void> {
    const result = await this.packagesRepository.query(
      `UPDATE "package" AS split
       SET "isSourceCompiled" = base."isSourceCompiled",
           "skipSignalScan" = base."skipSignalScan"
       FROM "package" AS base
       WHERE base."repoId" = $1
         AND split."repoId" = base."repoId"
         AND split."pkgbaseName" = base.pkgname
         AND split.id <> base.id
         AND (split."isSourceCompiled" <> base."isSourceCompiled"
           OR split."skipSignalScan" <> base."skipSignalScan")`,
      [repo.id],
    );
    this.pino.debug({ repo: repo.name, result }, 'Synced pkgbase flags to split packages');
  }

  private savePackageInBackground(pkg: Package): void {
    this.packagesRepository.save(pkg).catch((err: unknown) => {
      this.pino.warn({ err, pkgname: pkg.pkgname }, 'Failed to persist package');
    });
  }

  async bumpSinglePackage(reader: RepoReader, pkgname: string, repo: Repo): Promise<string> {
    const pkg = await this.lookup.getOrCreatePackage(pkgname, repo);
    const configText = await reader.readFile(`${pkgname}/.CI/config`);
    return applyPackageBump(configText, pkg.version, pkg.pkgrel);
  }
}
