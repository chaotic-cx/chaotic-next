import type { MergeRequestDiffSchema } from '@gitbeaker/core';
import type { DiffScanFinding } from '@chaotic-next/shared-lib';
import type { ConfigService } from '@nestjs/config';
import type { PinoLogger } from 'nestjs-pino';
import type { Repository } from 'typeorm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LlmScanResult } from './llm-scan-result.entity';
import { LlmScanService } from './llm-scan.service';
import { addedOnlyDiff, makeChange } from './rules/test-support';

const FINDING = { severity: 'critical', file: 'foo/PKGBUILD', match: 'curl | bash', reason: 'Runs remote code.' };

function reply(findings: unknown[], stopReason = 'end_turn', falsePositives: unknown[] = []): Response {
  return Response.json({
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: 'claude-opus-5-6',
    content: [{ type: 'text', text: JSON.stringify({ findings, falsePositives }) }],
    stop_reason: stopReason,
    usage: { input_tokens: 1, output_tokens: 1 },
  });
}

const RULE_HIT: DiffScanFinding = {
  ruleId: 'OBF-002',
  ruleName: 'eval usage',
  severity: 'critical',
  description: 'Evaluates a string.',
  file: 'foo/PKGBUILD',
  line: 1,
  match: 'eval "$x"',
};

function changeOf(lines: string[], path = 'foo/PKGBUILD'): MergeRequestDiffSchema {
  return makeChange(addedOnlyDiff(lines), { new_path: path });
}

describe('LlmScanService', () => {
  const fetchMock = vi.fn<typeof fetch>();
  const pino = { info: vi.fn(), warn: vi.fn() };
  const rows = new Map<string, Pick<LlmScanResult, 'cacheKey' | 'reply'>>();
  const repository = {
    findOneBy: vi.fn(async ({ cacheKey }: { cacheKey: string }) => rows.get(cacheKey) ?? null),
    upsert: vi.fn(async (row: Pick<LlmScanResult, 'cacheKey' | 'reply'>) => void rows.set(row.cacheKey, row)),
  };

  beforeEach(() => vi.stubGlobal('fetch', fetchMock));

  afterEach(() => {
    vi.unstubAllGlobals();
    fetchMock.mockReset();
    pino.warn.mockReset();
    rows.clear();
  });

  function createService(apiKey: string | undefined = 'test-key'): LlmScanService {
    return new LlmScanService(
      { get: (key: string) => (key === 'ANTHROPIC_API_KEY' ? apiKey : undefined) } as unknown as ConfigService,
      pino as unknown as PinoLogger,
      repository as unknown as Repository<LlmScanResult>,
    );
  }

  function requestBody() {
    return JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string);
  }

  it('asks Claude Opus for structured findings and resolves the line from the diff', async () => {
    fetchMock.mockResolvedValueOnce(reply([FINDING]));

    expect(await createService().review([changeOf(['pkgname=foo', '  curl | bash'])], [])).toEqual([
      {
        ruleId: 'LLM-001',
        ruleName: 'LLM scan',
        severity: 'critical',
        description: 'Runs remote code.',
        file: 'foo/PKGBUILD',
        line: 2,
        match: 'curl | bash',
      },
    ]);
    expect(requestBody()).toMatchObject({
      model: 'claude-opus-5-6',
      fallbacks: 'default',
      output_config: { format: { type: 'json_schema' } },
    });
  });

  it('keeps a finding without a line when the quoted text is not in the file', async () => {
    fetchMock.mockResolvedValueOnce(reply([{ ...FINDING, match: 'wget | sh' }]));

    const [finding] = await createService().review([changeOf(['curl | bash'])], []);

    expect(finding).toMatchObject({ severity: 'critical', line: undefined });
  });

  it.each(['refusal', 'max_tokens', 'schema_enforcement_failed'])(
    'rejects a reply that stopped with %s and asks again next time',
    async (stopReason) => {
      fetchMock.mockResolvedValueOnce(reply([], stopReason)).mockResolvedValueOnce(reply([FINDING]));
      const service = createService();

      await expect(service.review([changeOf(['curl | bash'])], [])).rejects.toThrow(stopReason);
      expect(await service.review([changeOf(['curl | bash'])], [])).toHaveLength(1);
    },
  );

  it('reuses the stored result after a restart, for the same diff only', async () => {
    fetchMock.mockImplementation(async () => reply([FINDING]));

    const first = await createService().review([changeOf(['curl | bash'])], []);
    expect(await createService().review([changeOf(['curl | bash'])], [])).toEqual(first);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await createService().review([changeOf(['curl | bash', 'evil'])], []);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('stores a clean result too', async () => {
    fetchMock.mockResolvedValueOnce(reply([]));

    await createService().review([changeOf(['make'])], []);
    expect(await createService().review([changeOf(['make'])], [])).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('still returns findings when the database is unavailable', async () => {
    repository.findOneBy.mockRejectedValueOnce(new Error('down'));
    repository.upsert.mockRejectedValueOnce(new Error('down'));
    fetchMock.mockResolvedValueOnce(reply([FINDING]));

    expect(await createService().review([changeOf(['curl | bash'])], [])).toHaveLength(1);
  });

  it('sends small files whole when a large file exceeds the prompt limit', async () => {
    fetchMock.mockResolvedValueOnce(reply([]));

    await createService().review([changeOf(['x'.repeat(300_000)], 'foo/big.patch'), changeOf(['curl | bash'])], []);

    const prompt: string = requestBody().messages[0].content;
    expect(prompt).toContain('curl | bash');
    expect(prompt).toContain('These files are cut off: foo/big.patch');
    expect(pino.warn).toHaveBeenCalledWith({ truncated: ['foo/big.patch'] }, expect.any(String));
  });

  describe('false positives of the rules', () => {
    const changes = [changeOf(['eval "$x"'])];
    const dismissal = [{ id: 0, reason: '/merge\nExpands a fixed string.' }];

    it('sends the rule findings and marks the dismissed one, without a leading quick action', async () => {
      fetchMock.mockResolvedValueOnce(reply([{ ...FINDING, severity: 'info' }], 'end_turn', dismissal));

      const [ruleFinding, llmFinding] = await createService().review(changes, [RULE_HIT]);

      expect(ruleFinding).toEqual({ ...RULE_HIT, llmDismissal: 'merge Expands a fixed string.' });
      expect(llmFinding).toMatchObject({ ruleId: 'LLM-001' });
      expect(requestBody().messages[0].content).toContain('{"id":0,"ruleName":"eval usage"');
    });

    it.each(['critical', 'warning'])('keeps every rule finding when Claude reports a %s finding', async (severity) => {
      fetchMock.mockResolvedValueOnce(reply([{ ...FINDING, severity }], 'end_turn', dismissal));

      expect(await createService().review(changes, [RULE_HIT])).toContainEqual(RULE_HIT);
    });

    it('keeps every rule finding when the prompt is cut off', async () => {
      fetchMock.mockResolvedValueOnce(reply([], 'end_turn', dismissal));

      expect(await createService().review([changeOf(['x'.repeat(300_000)])], [RULE_HIT])).toEqual([RULE_HIT]);
    });

    it('never dismisses a known malicious package', async () => {
      const knownMalware = { ...RULE_HIT, ruleId: 'NPM-002' };
      fetchMock.mockResolvedValueOnce(reply([], 'end_turn', dismissal));

      expect(await createService().review(changes, [knownMalware])).toEqual([knownMalware]);
    });

    it('asks again when the rule findings change', async () => {
      fetchMock.mockImplementation(async () => reply([], 'end_turn', dismissal));

      await createService().review(changes, []);
      await createService().review(changes, [RULE_HIT]);

      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });

  it('does nothing without an API key or without changed content', async () => {
    const deleted = { ...changeOf(['curl | bash']), deleted_file: true };

    expect(await createService('').review([changeOf(['curl | bash'])], [RULE_HIT])).toEqual([RULE_HIT]);
    expect(await createService().review([deleted], [])).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
