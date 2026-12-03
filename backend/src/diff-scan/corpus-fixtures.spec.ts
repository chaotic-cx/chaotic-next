import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MergeRequestDiffSchema } from '@gitbeaker/core';
import type { PinoLogger } from 'nestjs-pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DiffScanService } from './diff-scan.service';
import { addedOnlyDiff, makeChange } from './rules/test-support';

/**
 * Policy tests over incident-derived and real packages. The traur subset
 * comes from https://github.com/Sohimaster/traur (see __fixtures__/traur/README.md),
 * the bypass cases are our own variants of the same attack shapes.
 */
const FIXTURE_ROOT = join(import.meta.dirname, '__fixtures__');
const TRAUR_ROOT = join(FIXTURE_ROOT, 'traur');
const BYPASS_ROOT = join(FIXTURE_ROOT, 'bypass');
const CASE_FILE = 'CASE';

const pinoStub = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  debug: () => undefined,
} as unknown as PinoLogger;

const service = new DiffScanService(pinoStub);
const dependencyPresent = async () => true;

function caseNames(root: string): string[] {
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
}

/** Mirrors the full-file diffs the aur-scan service builds from repo files. */
function scannedCase(root: string, name: string): MergeRequestDiffSchema[] {
  const directory = join(root, name);
  return readdirSync(directory)
    .filter((file) => file !== CASE_FILE)
    .map((file) =>
      makeChange(addedOnlyDiff(readFileSync(join(directory, file), 'utf-8').trimEnd().split('\n')), {
        new_path: `${name}/${file}`,
        new_file: true,
      }),
    );
}

async function scanCase(root: string, name: string) {
  const findings = await service.scanDiffs(scannedCase(root, name), {
    isDepPresent: dependencyPresent,
    surface: 'full-file',
    withLlm: false,
  });
  return { findings, ruleIds: findings.map((finding) => finding.ruleId), verdict: service.autoFlagVerdict(findings) };
}

describe('attack corpus', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network disabled in tests')));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('traur benign packages', () => {
    it.each(caseNames(join(TRAUR_ROOT, 'benign')))('%s gets no verdict', async (name) => {
      const { verdict } = await scanCase(join(TRAUR_ROOT, 'benign'), name);

      expect(verdict).toBeNull();
    });

    it('reports the vortex package.json edit through node -e as a warning only', async () => {
      const { findings } = await scanCase(join(TRAUR_ROOT, 'benign'), 'vortex');
      const nodeEval = findings.find((finding) => finding.ruleId === 'CAUR-NODE-EVAL');

      expect(nodeEval?.severity).toBe('warning');
    });
  });

  describe('traur malicious packages', () => {
    const root = join(TRAUR_ROOT, 'malicious');

    it.each([
      ['atomic_arch_npm', 'NPM-002'],
      ['cursor_fix_install_exfil', 'CAUR-EXFIL-FUNCTION'],
      ['cursor_fix_install_exfil', 'EXFIL-004'],
      ['decode_pipe_exec', 'CAUR-PIPE-EXEC'],
      ['eval_remote_exec', 'DLE-004'],
      ['sourced_config_payload', 'CAUR-PIPE-EXEC'],
    ])('%s is malware via %s', async (name, ruleId) => {
      const { ruleIds, verdict } = await scanCase(root, name);

      expect(ruleIds).toContain(ruleId);
      expect(verdict?.label).toBe('malware');
    });

    it('reports the unresolved install= of missing_install_script', async () => {
      const { ruleIds } = await scanCase(root, 'missing_install_script');

      expect(ruleIds).toContain('CAUR-INSTALL-MISSING');
    });

    it('keeps the eval of a version variable below a verdict', async () => {
      const { verdict } = await scanCase(root, 'benign_eval_pkgver');

      expect(verdict).toBeNull();
    });
  });

  describe('bypass variants', () => {
    it.each([
      ['python_exec', 'CAUR-INLINE-FETCH-EXEC'],
      ['split_exfil', 'CAUR-EXFIL-FUNCTION'],
      ['split_pipe', 'CAUR-PIPE-EXEC'],
      ['var_eval', 'CAUR-EVAL-DOWNLOAD'],
      ['wget_stdin_python', 'CAUR-PIPE-EXEC'],
    ])('%s is malware via %s', async (name, ruleId) => {
      const { ruleIds, verdict } = await scanCase(BYPASS_ROOT, name);

      expect(ruleIds).toContain(ruleId);
      expect(verdict?.label).toBe('malware');
    });
  });
});
