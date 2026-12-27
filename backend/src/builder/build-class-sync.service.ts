import {
  type AdjustBuildClassResponse,
  BUILD_CLASS_MAX,
  BUILD_CLASS_MIN,
  type BuildClassSuggestion,
  snapBuildClassToEven,
} from '@chaotic-next/shared-lib';
import { Injectable, NotFoundException, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { type Subscription } from 'rxjs';
import { type Repository } from 'typeorm';
import { type CiConfigChange, GitlabPipelineService } from '../gitlab/gitlab-pipeline.service';
import { applyBuilderClass, parseCiConfig } from '../repo-manager/bump';
import { BuildClassSuggesterService } from './build-class-suggester.service';
import { Package } from './builder.entity';

const CI_KEY_BUILDER_CLASS = 'BUILDER_CLASS';
const DEFAULT_BUILD_CLASS = 5;
const MAX_DEFERRED_COMMIT_ATTEMPTS = 5;

interface BuildClassChange extends CiConfigChange {
  previousClass: number;
  buildClass: number;
}

interface BuildClassPlan {
  currentClass: number;
  change: BuildClassChange | null;
}

interface BuildClassOutcome {
  finalClass: number;
  adjusted: boolean;
  deferred: boolean;
}

function buildCommitMessage(changes: BuildClassChange[]): string {
  const [first] = changes;
  if (changes.length === 1 && first) {
    return first.action === 'create'
      ? `chore(build-class): create config for ${first.pkgbase}\n\nCreated automatically so the build class can be managed.`
      : `chore(build-class): ${first.pkgbase}\n\nAutomatic adjustment from ${first.previousClass} to ${first.buildClass}, based on recent build resource usage.`;
  }

  const lines = changes.map(({ action, pkgbase, previousClass, buildClass }) =>
    action === 'create'
      ? `- ${pkgbase}: create config with class ${buildClass}`
      : `- ${pkgbase}: ${previousClass} to ${buildClass}`,
  );
  return `chore(build-class): packages (${changes.length})\n\nAutomatic adjustments, based on recent build resource usage.\n\n${lines.join('\n')}`;
}

export function parseConfiguredBuildClass(configText: string): number | null {
  const value = parseCiConfig(configText)[CI_KEY_BUILDER_CLASS];
  if (!value) return null;

  const parsed = Number.parseInt(value, 10);
  if (Number.isNaN(parsed) || parsed < BUILD_CLASS_MIN || parsed > BUILD_CLASS_MAX) return null;

  return parsed;
}

/**
 * Keeps the persisted build class of packages in sync with the .CI/config of
 * their PKGBUILD pkgbase. The pkgbase relation comes from the pacman database
 * (%BASE%), so split package members resolve to their shared config. Packages
 * without a BUILDER_CLASS entry get the default class. When the resource
 * usage suggests a different class, the config is adjusted automatically
 * (even classes only, see snapBuildClassToEven). While a scheduled pipeline
 * runs, changes are queued per repo and land in one commit afterwards.
 */
@Injectable()
export class BuildClassSyncService implements OnModuleInit, OnModuleDestroy {
  private readonly deferredChanges = new Map<string, Map<string, CiConfigChange['action']>>();
  private readonly deferredCommitFailures = new Map<string, number>();
  private isProcessingDeferredCommits = false;
  private pipelineSubscription?: Subscription;

  constructor(
    @InjectRepository(Package)
    private readonly packageRepository: Repository<Package>,
    private readonly gitlabPipelineService: GitlabPipelineService,
    private readonly buildClassSuggester: BuildClassSuggesterService,
    @InjectPinoLogger(BuildClassSyncService.name) private readonly pino: PinoLogger,
  ) {}

  onModuleInit(): void {
    this.pipelineSubscription = this.gitlabPipelineService.pipelineUpdated$.subscribe(
      () => void this.processDeferredCommits(),
    );
  }

  onModuleDestroy(): void {
    this.pipelineSubscription?.unsubscribe();
  }

  @Cron('*/5 * * * *')
  async processDeferredCommits(): Promise<void> {
    if (this.isProcessingDeferredCommits) return;

    this.isProcessingDeferredCommits = true;
    try {
      for (const repoName of [...this.deferredChanges.keys()]) {
        await this.commitDeferredChanges(repoName).catch((err: unknown) => {
          this.pino.error({ err, repo: repoName }, 'Deferred build class commit failed');
        });
      }
    } finally {
      this.isProcessingDeferredCommits = false;
    }
  }

  async rescanAllPackages(): Promise<void> {
    const packages = await this.packageRepository.find({
      where: { isActive: true },
      relations: { repo: true },
    });
    this.pino.info({ count: packages.length }, 'Full build class rescan started for active packages');

    let synced = 0;
    for (const pkg of packages) {
      const changed = await this.applyConfigToPackage(pkg).catch((err: unknown) => {
        this.pino.warn({ err, pkgname: pkg.pkgname }, 'Build class sync failed');
        return false;
      });
      if (changed) {
        synced += 1;
      }
    }

    this.pino.info({ synced, total: packages.length }, 'Full build class rescan finished');
  }

  async syncFromDeployment(repoName: string, pkgbases: string[]): Promise<void> {
    const uniqueNames = [...new Set(pkgbases.map((name) => name.trim()).filter((name) => name.length > 0))];
    if (uniqueNames.length === 0) return;

    for (const pkgbase of uniqueNames) {
      await this.syncPkgbase(repoName, pkgbase).catch((err: unknown) => {
        this.pino.warn({ err, pkgbase }, 'Build class sync failed');
      });
    }
  }

  async adjustPackageBuildClass(pkgname: string): Promise<AdjustBuildClassResponse> {
    const pkg = await this.packageRepository.findOne({ where: { pkgname }, relations: { repo: true } });
    if (!pkg) throw new NotFoundException(`Package not found: ${pkgname}`);

    const pkgbase = pkg.pkgbaseName ?? pkg.pkgname;
    const outcome = await this.resolveBuildClass(pkg.repo?.name ?? '', pkgbase);
    if (outcome === null) throw new NotFoundException(`Could not read or create .CI/config for ${pkgbase}`);

    await this.saveAlignedMembers([pkg], outcome.finalClass, pkgbase);

    return {
      pkgname: pkg.pkgname,
      pkgbase,
      buildClass: outcome.finalClass,
      adjusted: outcome.adjusted,
      deferred: outcome.deferred,
    };
  }

  /** Plans every queued change again, because configs and suggestions can change while the pipeline runs. */
  private async commitDeferredChanges(repoName: string): Promise<void> {
    if (await this.gitlabPipelineService.isScheduledPipelineRunning(repoName)) {
      this.pino.info({ repo: repoName }, 'Deferred build class commits wait, a scheduled pipeline still runs');
      return;
    }

    const queued = [...(this.deferredChanges.get(repoName) ?? [])];
    const changes: BuildClassChange[] = [];
    for (const [pkgbase, queuedAction] of queued) {
      const { change } = await this.planBuildClass(repoName, pkgbase);
      const wasConfigRemoved = queuedAction === 'update' && change?.action === 'create';
      if (change && !wasConfigRemoved) {
        changes.push(change);
      }
    }

    const committed = changes.length === 0 || (await this.commitChanges(repoName, changes));
    if (!committed && this.shouldRetryDeferredCommit(repoName)) return;

    this.deferredCommitFailures.delete(repoName);
    this.dequeueChanges(
      repoName,
      queued.map(([pkgbase]) => pkgbase),
    );
    if (!committed) return;

    for (const { pkgbase, buildClass } of changes) {
      await this.saveAlignedMembers(await this.findMembers(repoName, pkgbase), buildClass, pkgbase);
    }
  }

  private shouldRetryDeferredCommit(repoName: string): boolean {
    const attempts = (this.deferredCommitFailures.get(repoName) ?? 0) + 1;
    this.deferredCommitFailures.set(repoName, attempts);
    if (attempts < MAX_DEFERRED_COMMIT_ATTEMPTS) return true;

    this.pino.error({ repo: repoName, attempts }, 'Deferred build class commit failed repeatedly, dropping it');

    return false;
  }

  private dequeueChanges(repoName: string, pkgbases: string[]): void {
    const queued = this.deferredChanges.get(repoName);
    for (const pkgbase of pkgbases) {
      queued?.delete(pkgbase);
    }

    if (queued?.size === 0) {
      this.deferredChanges.delete(repoName);
    }
  }

  private deferChange(repoName: string, { pkgbase, action }: BuildClassChange): void {
    const queued = this.deferredChanges.get(repoName) ?? new Map<string, CiConfigChange['action']>();
    queued.set(pkgbase, action);
    this.deferredChanges.set(repoName, queued);
  }

  private async commitChanges(repoName: string, changes: BuildClassChange[]): Promise<boolean> {
    const committed = await this.gitlabPipelineService.commitCiConfigs(
      repoName,
      changes.map(({ action, pkgbase, configText }) => ({ action, pkgbase, configText })),
      buildCommitMessage(changes),
    );
    if (committed) {
      const summary = changes.map(({ action, pkgbase, previousClass, buildClass }) => ({
        action,
        pkgbase,
        previousClass,
        buildClass,
      }));
      this.pino.info({ repo: repoName, changes: summary }, 'Committed build class changes');
    }

    return committed;
  }

  private async syncPkgbase(repoName: string, pkgbase: string): Promise<void> {
    const members = await this.findMembers(repoName, pkgbase);
    if (members.length === 0) {
      this.pino.debug({ pkgbase, repo: repoName }, 'No packages found for deployment');
      return;
    }

    const outcome = await this.resolveBuildClass(repoName, pkgbase);
    if (outcome === null) return;

    await this.saveAlignedMembers(members, outcome.finalClass, pkgbase);
  }

  private findMembers(repoName: string, pkgbase: string): Promise<Package[]> {
    return this.packageRepository.find({
      where: [
        { pkgname: pkgbase, repo: { name: repoName } },
        { pkgbaseName: pkgbase, repo: { name: repoName } },
      ],
      relations: { repo: true },
    });
  }

  private async saveAlignedMembers(members: Package[], buildClass: number, pkgbase: string): Promise<boolean> {
    let changed = false;
    for (const member of members) {
      changed = this.alignRowWithConfig(member, buildClass, pkgbase) || changed;
    }

    if (changed) {
      await this.packageRepository.save(members);
    }

    return changed;
  }

  private async applyConfigToPackage(pkg: Package): Promise<boolean> {
    const configPathBase = pkg.pkgbaseName ?? pkg.pkgname;
    const outcome = await this.resolveBuildClass(pkg.repo?.name ?? '', configPathBase);
    if (outcome === null) return false;

    return this.saveAlignedMembers([pkg], outcome.finalClass, configPathBase);
  }

  /** Returns null when a missing config could not be created. */
  private async resolveBuildClass(repoName: string, pkgbase: string): Promise<BuildClassOutcome | null> {
    const { currentClass, change } = await this.planBuildClass(repoName, pkgbase);
    if (change === null) return { finalClass: currentClass, adjusted: false, deferred: false };

    if (await this.isCommitWindowClosed(repoName)) {
      this.deferChange(repoName, change);
      this.pino.info({ pkgbase, repo: repoName }, 'Build class commit deferred until the scheduled pipeline completes');

      return { finalClass: currentClass, adjusted: false, deferred: true };
    }

    if (await this.commitChanges(repoName, [change])) {
      return { finalClass: change.buildClass, adjusted: change.action === 'update', deferred: false };
    }

    return change.action === 'create' ? null : { finalClass: currentClass, adjusted: false, deferred: false };
  }

  /** A non-empty queue keeps the window closed, so later changes join the same commit. */
  private async isCommitWindowClosed(repoName: string): Promise<boolean> {
    return (
      this.deferredChanges.has(repoName) || (await this.gitlabPipelineService.isScheduledPipelineRunning(repoName))
    );
  }

  private async planBuildClass(repoName: string, pkgbase: string): Promise<BuildClassPlan> {
    const configText = await this.gitlabPipelineService.fetchCiConfig(repoName, pkgbase);
    const currentClass = parseConfiguredBuildClass(configText ?? '') ?? DEFAULT_BUILD_CLASS;
    const buildClass =
      configText === null
        ? ((await this.suggestedEvenClass(pkgbase)) ?? DEFAULT_BUILD_CLASS)
        : await this.adjustedClassFor(pkgbase, configText, currentClass);
    if (buildClass === null) return { currentClass, change: null };

    return {
      currentClass,
      change: {
        action: configText === null ? 'create' : 'update',
        pkgbase,
        configText: applyBuilderClass(configText ?? '', buildClass),
        previousClass: currentClass,
        buildClass,
      },
    };
  }

  /** Returns the even-snapped suggestion, or null when no usable build history exists. */
  private async suggestedEvenClass(pkgbase: string): Promise<number | null> {
    let suggestion: BuildClassSuggestion | undefined;
    try {
      const suggestions = await this.buildClassSuggester.suggestForPackages([pkgbase]);
      suggestion = suggestions[0];
    } catch (err: unknown) {
      this.pino.debug({ err, pkgbase }, 'Could not derive a build class suggestion');
      return null;
    }

    if (suggestion?.suggestedBuildClass === null || suggestion === undefined || suggestion.samples < 1) return null;

    return snapBuildClassToEven(suggestion.suggestedBuildClass);
  }

  private alignRowWithConfig(pkg: Package, effectiveClass: number, pkgbasePath: string): boolean {
    if (pkg.buildClass !== null && typeof pkg.buildClass !== 'number') {
      return pkg.pkgbaseName !== pkgbasePath ? ((pkg.pkgbaseName = pkgbasePath), true) : false;
    }

    const classChanged = pkg.buildClass !== effectiveClass;
    const baseChanged = pkg.pkgbaseName !== pkgbasePath;

    if (classChanged) {
      pkg.buildClass = effectiveClass;
      this.pino.info(
        { pkgname: pkg.pkgname, buildClass: effectiveClass, configSource: `${pkgbasePath}/.CI/config` },
        'Updated stored build class',
      );
    }
    if (baseChanged) {
      pkg.pkgbaseName = pkgbasePath;
    }

    return classChanged || baseChanged;
  }

  /**
   * Odd configured classes are manual and stay untouched. Returns the new
   * class, or null when nothing needs an adjustment.
   */
  private async adjustedClassFor(pkgbase: string, configText: string, currentClass: number): Promise<number | null> {
    const raw = parseCiConfig(configText)[CI_KEY_BUILDER_CLASS];
    if (raw !== undefined && Number.isNaN(Number.parseInt(raw, 10))) {
      this.pino.debug({ pkgbase, raw }, 'Custom build class left untouched');
      return null;
    }

    const suggestedEven = await this.suggestedEvenClass(pkgbase);
    if (suggestedEven === null) return null;

    const configuredClass = parseConfiguredBuildClass(configText);
    if (configuredClass !== null && configuredClass % 2 !== 0) {
      this.pino.debug({ pkgbase, configuredClass, suggested: suggestedEven }, 'Manual build class left untouched');
      return null;
    }

    return suggestedEven === currentClass ? null : suggestedEven;
  }
}
