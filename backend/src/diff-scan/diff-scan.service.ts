import { type DiffScanFinding, type DiffScanSeverity } from '@chaotic-next/shared-lib';
import { type MergeRequestDiffSchema } from '@gitbeaker/core';
import { Injectable, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { Repository } from 'typeorm';
import { Package } from '../builder/builder.entity';
import { ArchlinuxPackage } from '../repo-manager/repo-manager.entity';
import { checkEolDependencies } from './eol-dependencies';
import { LlmScanService } from './llm-scan.service';
import { rankFindings, RuleEngine } from './rule-engine';
import { type RuleSurface } from './rules/rule';
import { ScannedFile } from './rules/scanned-file';
import { type AurDependencyFetcher, isDependencyPresent, scanSrcinfoDependencies } from './srcinfo-dependency';
import { findTyposquatFinding } from './typosquat';

export type MrAutoFlagLabel = 'suspicious' | 'malware';

export interface DiffScanVerdict {
  /**
   * The label to apply, or null when the LLM scan lowered `suspicious`.
   */
  label: MrAutoFlagLabel | null;
  /**
   * The label by score alone, when the LLM scan lowered it.
   */
  loweredFrom: MrAutoFlagLabel | null;
  score: number;
  findings: DiffScanFinding[];
}

const SEVERITY_WEIGHTS: Record<DiffScanSeverity, number> = { critical: 10, warning: 3, info: 1 };
const MALWARE_SCORE_THRESHOLD = 10;
const SUSPICIOUS_SCORE_THRESHOLD = 4;

export interface ScanOptions {
  isDepPresent?: (depName: string) => Promise<boolean>;
  surface?: RuleSurface;
  fetchAurDependencies?: AurDependencyFetcher;
  withLlm?: boolean;
  /**
   * Loads the new version of a changed file. Called only for a PKGBUILD whose diff clips a source variable.
   */
  fetchFullText?: (path: string) => Promise<string>;
}

@Injectable()
export class DiffScanService {
  private readonly engine: RuleEngine;

  constructor(
    @InjectPinoLogger(DiffScanService.name) private readonly pino: PinoLogger,
    @Optional() private readonly llmScan?: LlmScanService,
    @Optional()
    @InjectRepository(ArchlinuxPackage)
    private readonly archPkgRepository?: Repository<ArchlinuxPackage>,
    @Optional()
    @InjectRepository(Package)
    private readonly packageRepository?: Repository<Package>,
  ) {
    this.engine = new RuleEngine(pino);
  }

  async scanDiffs(diffs: MergeRequestDiffSchema[], options: ScanOptions = {}): Promise<DiffScanFinding[]> {
    await this.engine.loadFeeds();

    const files = await this.scannedFiles(diffs, options.fetchFullText);
    const findings = this.engine.run(files, options.surface ?? 'mr-diff');
    for (const file of files.filter((candidate) => !candidate.isDeleted)) {
      findings.push(...(await this.missingDependencies(file, options)), ...(await this.typosquatFindings(file)));
    }

    findings.push(...(await eolFindings(files)));
    const ranked = rankFindings(findings);
    if (!(options.withLlm ?? true)) return ranked;

    return rankFindings(await this.llmReview(diffs, ranked));
  }

  autoFlagVerdict(findings: DiffScanFinding[] | undefined): DiffScanVerdict | null {
    if (!findings) return null;

    const scorable = findings.filter((finding) => !finding.informational);
    const score = totalScore(scorable);
    const scoreLabel = labelForScore(score);
    if (!scoreLabel) return null;

    const confirmedLabel = labelForScore(totalScore(scorable.filter((finding) => !finding.llmDismissal)));
    if (confirmedLabel === scoreLabel) return { label: scoreLabel, loweredFrom: null, score, findings };

    return { label: scoreLabel === 'malware' ? 'suspicious' : null, loweredFrom: scoreLabel, score, findings };
  }

  private async scannedFiles(
    diffs: MergeRequestDiffSchema[],
    fetchFullText: ScanOptions['fetchFullText'],
  ): Promise<ScannedFile[]> {
    const files = ScannedFile.fromChanges(diffs);
    const clipped = files.filter((file) => !file.isDeleted && file.pkgbuild?.needsFullText);
    if (!fetchFullText || clipped.length === 0) return files;

    const fullTexts = new Map<string, string>();
    for (const { path } of clipped) {
      try {
        fullTexts.set(path, await fetchFullText(path));
      } catch (err) {
        this.pino.warn({ err, file: path }, 'Could not load the full PKGBUILD, the scan uses the diff only');
      }
    }

    return ScannedFile.fromChanges(diffs, fullTexts);
  }

  private async missingDependencies(file: ScannedFile, options: ScanOptions): Promise<DiffScanFinding[]> {
    const isDepPresent =
      options.isDepPresent ??
      ((depName: string) => isDependencyPresent(depName, this.archPkgRepository, this.packageRepository));
    try {
      return await scanSrcinfoDependencies(file, isDepPresent, options.fetchAurDependencies);
    } catch (err) {
      this.pino.warn({ err, file: file.path }, 'SRCINFO dependency scan failed');
      return [];
    }
  }

  private async typosquatFindings(file: ScannedFile): Promise<DiffScanFinding[]> {
    try {
      const finding = await findTyposquatFinding(file, this.archPkgRepository);
      return finding ? [finding] : [];
    } catch (err) {
      this.pino.warn({ err, file: file.path }, 'Typosquat check failed');
      return [];
    }
  }

  private async llmReview(
    diffs: MergeRequestDiffSchema[],
    ruleFindings: DiffScanFinding[],
  ): Promise<DiffScanFinding[]> {
    try {
      return (await this.llmScan?.review(diffs, ruleFindings)) ?? ruleFindings;
    } catch (err) {
      this.pino.warn({ err }, 'LLM scan failed');
      return ruleFindings;
    }
  }
}

function totalScore(findings: DiffScanFinding[]): number {
  return findings.reduce((sum, finding) => sum + SEVERITY_WEIGHTS[finding.severity], 0);
}

function labelForScore(score: number): MrAutoFlagLabel | null {
  if (score >= MALWARE_SCORE_THRESHOLD) return 'malware';
  if (score >= SUSPICIOUS_SCORE_THRESHOLD) return 'suspicious';

  return null;
}

async function eolFindings(files: ScannedFile[]): Promise<DiffScanFinding[]> {
  const text = files.find((file) => !file.isDeleted && file.pkgbuild)?.pkgbuild?.text;
  return text ? checkEolDependencies(text) : [];
}
