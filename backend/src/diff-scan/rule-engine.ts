import { type DiffScanFinding, type DiffScanSeverity } from '@chaotic-next/shared-lib';
import { type PinoLogger } from 'nestjs-pino';
import { GROUP_RULES, RULES } from './rules';
import {
  type GroupRule,
  type GroupRuleHit,
  type Rule,
  type RuleHit,
  type RuleInfo,
  type RuleSurface,
} from './rules/rule';
import { type ScannedFile } from './rules/scanned-file';

const MAX_FINDINGS_PER_SCAN = 100;
const MAX_MATCH_LENGTH = 300;
const SEVERITY_ORDER: Record<DiffScanSeverity, number> = { critical: 0, warning: 1, info: 2 };

/**
 * Runs the rule catalog over the files of one package or merge request.
 */
export class RuleEngine {
  constructor(private readonly pino: PinoLogger) {}

  async loadFeeds(): Promise<void> {
    await Promise.all(RULES.map((rule) => this.loadFeed(rule)));
  }

  /**
   * Reports the worst hit per rule and file, plus every hit of the cross-file rules.
   */
  run(files: readonly ScannedFile[], surface: RuleSurface): DiffScanFinding[] {
    const rules = RULES.filter((rule) => runsOn(rule, surface));
    const live = files.filter((file) => !file.isDeleted);
    return [
      ...live.flatMap((file) => rules.flatMap((rule) => this.checkFile(rule, file))),
      ...GROUP_RULES.filter((rule) => runsOn(rule, surface)).flatMap((rule) => this.checkGroup(rule, live)),
    ];
  }

  private async loadFeed(rule: Rule): Promise<void> {
    if (!rule.load) return;

    try {
      const { downloaded, stale } = await rule.load();
      if (downloaded) this.pino.info({ rule: rule.id }, 'Rule data loaded');
      else if (stale) this.pino.warn({ rule: rule.id }, 'Rule feed unavailable, matching against persisted data');
    } catch (err) {
      this.pino.warn({ err, rule: rule.id }, 'Rule data load failed');
    }
  }

  private checkFile(rule: Rule, file: ScannedFile): DiffScanFinding[] {
    try {
      const hit = worstHit(rule, file);
      return hit ? [toFinding(rule, { ...hit, file: file.path })] : [];
    } catch (err) {
      this.pino.warn({ err, rule: rule.id, file: file.path }, 'Rule check failed');
      return [];
    }
  }

  private checkGroup(rule: GroupRule, files: readonly ScannedFile[]): DiffScanFinding[] {
    try {
      return rule.checkGroup(files).map((hit) => toFinding(rule, hit));
    } catch (err) {
      this.pino.warn({ err, rule: rule.id }, 'Rule failed on multi-file scan');
      return [];
    }
  }
}

/**
 * Sorts by severity and caps the list. Informational findings are dropped first, so they cannot push out a scoring one.
 */
export function rankFindings(findings: DiffScanFinding[]): DiffScanFinding[] {
  return findings
    .toSorted((a, b) => Number(a.informational ?? false) - Number(b.informational ?? false) || compareFindings(a, b))
    .slice(0, MAX_FINDINGS_PER_SCAN)
    .toSorted(compareFindings);
}

function compareFindings(a: DiffScanFinding, b: DiffScanFinding): number {
  return (
    SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
    a.file.localeCompare(b.file) ||
    (a.line ?? 0) - (b.line ?? 0)
  );
}

function runsOn(rule: RuleInfo, surface: RuleSurface): boolean {
  return rule.runsOn?.includes(surface) ?? true;
}

function worstHit(rule: Rule, file: ScannedFile): (RuleHit & { severity: DiffScanSeverity }) | undefined {
  return rule
    .check(file)
    .map((hit) => ({ ...hit, severity: hitSeverity(rule, file, hit) }))
    .toSorted((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity])[0];
}

function hitSeverity(rule: Rule, file: ScannedFile, hit: RuleHit): DiffScanSeverity {
  const isBuildStep = rule.buildStepSeverity !== undefined && hit.line !== undefined && file.isBuildStepLine(hit.line);
  return (isBuildStep ? rule.buildStepSeverity : hit.severity) ?? rule.severity;
}

function toFinding(rule: RuleInfo, hit: GroupRuleHit): DiffScanFinding {
  return {
    ruleId: rule.id,
    ruleName: rule.name,
    severity: hit.severity ?? rule.severity,
    description: [rule.description, hit.note].filter(Boolean).join(' '),
    file: hit.file,
    line: hit.line,
    match: hit.match.slice(0, MAX_MATCH_LENGTH),
    ...(rule.informational ? { informational: true } : {}),
  };
}
