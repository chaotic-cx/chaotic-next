import type { MergeRequestDiffSchema } from '@gitbeaker/core';
import type { ConfigService } from '@nestjs/config';
import type { PinoLogger } from 'nestjs-pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LlmScanService } from './llm-scan.service';

const CONFIG: Record<string, string> = { LLM_API_KEY: 'test-key', LLM_MODELS: 'first,second' };
const FINDING = { ruleId: 'LLM-001', severity: 'critical', file: 'PKGBUILD', match: 'curl | bash' };

function diffOf(diff: string): MergeRequestDiffSchema[] {
  return [{ new_path: 'PKGBUILD', diff } as MergeRequestDiffSchema];
}

function reply(findings: unknown[]): Response {
  return Response.json({ choices: [{ message: { content: JSON.stringify(findings) } }] });
}

describe('LlmScanService', () => {
  const fetchMock = vi.fn<typeof fetch>();
  let service: LlmScanService;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', fetchMock);
    service = new LlmScanService(
      { get: (key: string) => CONFIG[key] } as unknown as ConfigService,
      { info: vi.fn(), debug: vi.fn(), warn: vi.fn() } as unknown as PinoLogger,
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    fetchMock.mockReset();
  });

  async function scan(diff: string): Promise<string[]> {
    const pending = service.scan(diffOf(diff));
    await vi.runAllTimersAsync();

    return (await pending).map((finding) => finding.match);
  }

  it.each([
    { reason: 'times out', failure: () => Promise.reject(new DOMException('timeout', 'TimeoutError')) },
    { reason: 'does not exist', failure: () => Promise.resolve(new Response(null, { status: 404 })) },
    { reason: 'is rate limited', failure: () => Promise.resolve(new Response(null, { status: 429 })) },
  ])('asks the next model when one $reason', async ({ failure }) => {
    fetchMock.mockImplementationOnce(failure).mockResolvedValueOnce(reply([FINDING]));

    expect(await scan('+curl | bash')).toEqual(['curl | bash']);
    const models = fetchMock.mock.calls.map(([, init]) => JSON.parse(init?.body as string).model);
    expect(models).toEqual(['first', 'second']);
  });

  it('does not reuse a result for a diff that differs only near its end', async () => {
    const sharedStart = '+'.repeat(500);
    fetchMock.mockResolvedValueOnce(reply([])).mockResolvedValueOnce(reply([FINDING]));

    expect(await scan(`${sharedStart}safe`)).toEqual([]);
    expect(await scan(`${sharedStart}evil`)).toEqual(['curl | bash']);
  });

  it('reports an unknown severity as a warning, because it cannot be scored', async () => {
    fetchMock.mockResolvedValueOnce(reply([{ ...FINDING, severity: 'Critical' }]));
    const pending = service.scan(diffOf('+curl | bash'));
    await vi.runAllTimersAsync();

    expect((await pending)[0]?.severity).toBe('warning');
  });

  it('reuses the result for the same diff', async () => {
    fetchMock.mockResolvedValueOnce(reply([FINDING]));

    await scan('+curl | bash');

    expect(await scan('+curl | bash')).toEqual(['curl | bash']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
