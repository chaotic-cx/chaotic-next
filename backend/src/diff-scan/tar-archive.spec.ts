import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readTarGz } from './tar-archive';

const FIXTURE_ROOT = join(import.meta.dirname, '__fixtures__', 'tar');
const MAX_BYTES = 1024 * 1024;
const LONG_NAME = `${'a'.repeat(120)}.txt`;

function fixture(name: string): Uint8Array {
  return readFileSync(join(FIXTURE_ROOT, name));
}

function text(bytes: Uint8Array | undefined): string {
  return new TextDecoder().decode(bytes);
}

describe('readTarGz', () => {
  it('reads the regular files of a cgit snapshot and skips its pax global header', () => {
    const entries = readTarGz(fixture('yay-snapshot.tar.gz'), MAX_BYTES);

    expect(entries.map((entry) => entry.path)).toEqual(['yay/.SRCINFO', 'yay/.gitignore', 'yay/PKGBUILD']);
    expect(text(entries[2]?.bytes)).toContain('pkgname=yay');
    expect(entries[2]?.bytes.length).toBe(1035);
  });

  it('resolves paths longer than the ustar name field', () => {
    const entries = readTarGz(fixture('long-path.tar.gz'), MAX_BYTES);

    expect(entries.map((entry) => entry.path)).toEqual(['demo/PKGBUILD', 'demo/blob.bin', `demo/sub/${LONG_NAME}`]);
    expect(text(entries[2]?.bytes)).toBe('long\n');
  });

  it('keeps binary content byte for byte', () => {
    const blob = readTarGz(fixture('long-path.tar.gz'), MAX_BYTES).find((entry) => entry.path === 'demo/blob.bin');

    expect([...(blob?.bytes ?? [])]).toEqual([0x00, 0x01, 0x62, 0x69, 0x6e]);
  });

  it('refuses archives that unpack beyond the size limit', () => {
    expect(() => readTarGz(fixture('yay-snapshot.tar.gz'), 1024)).toThrow();
  });

  it('refuses truncated archives', () => {
    const archive = fixture('yay-snapshot.tar.gz');

    expect(() => readTarGz(archive.subarray(0, archive.length / 2), MAX_BYTES)).toThrow();
  });
});
