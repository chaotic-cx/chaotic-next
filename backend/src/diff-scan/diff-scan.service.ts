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
  label: MrAutoFlagLabel;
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

    const files = ScannedFile.fromChanges(diffs);
    const findings = this.engine.run(files, options.surface ?? 'mr-diff');
    for (const file of files.filter((candidate) => !candidate.isDeleted)) {
      findings.push(...(await this.missingDependencies(file, options)), ...(await this.typosquatFindings(file)));
    }

    findings.push(...(await eolFindings(files)));
    if (options.withLlm ?? true) {
      findings.push(...(await this.llmFindings(diffs)));
    }

    return rankFindings(findings);
  }

  autoFlagVerdict(findings: DiffScanFinding[] | undefined): DiffScanVerdict | null {
    if (!findings || findings.length === 0) return null;

    const scorable = findings.filter((finding) => !finding.informational);
    if (scorable.length === 0) return null;

    const score = scorable.reduce((sum, finding) => sum + SEVERITY_WEIGHTS[finding.severity], 0);
    if (score >= MALWARE_SCORE_THRESHOLD) return { label: 'malware', score, findings };
    if (score >= SUSPICIOUS_SCORE_THRESHOLD) return { label: 'suspicious', score, findings };

    return null;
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

  private async llmFindings(diffs: MergeRequestDiffSchema[]): Promise<DiffScanFinding[]> {
    try {
      return (await this.llmScan?.scan(diffs)) ?? [];
    } catch (err) {
      this.pino.warn({ err }, 'LLM scan failed');
      return [];
    }
  }
}

async function eolFindings(files: ScannedFile[]): Promise<DiffScanFinding[]> {
  const text = files.find((file) => !file.isDeleted && file.pkgbuild)?.pkgbuild?.text;
  return text ? checkEolDependencies(text) : [];
}
