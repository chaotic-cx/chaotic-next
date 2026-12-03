import { gunzipSync } from 'node:zlib';

const BLOCK_BYTES = 512;
const NAME_END = 100;
const SIZE_START = 124;
const SIZE_END = 136;
const TYPE_FLAG_OFFSET = 156;
const MAGIC_START = 257;
const MAGIC_END = 262;
const PREFIX_START = 345;
const PREFIX_END = 500;
const OCTAL_RADIX = 8;
const USTAR_MAGIC = 'ustar';
const REGULAR_FILE_TYPES = new Set(['0', '\0']);
const PAX_EXTENDED_TYPE = 'x';
const PAX_RECORD_PATTERN = /^\d+ ([^=]+)=(.*)$/;

export interface TarEntry {
  path: string;
  bytes: Uint8Array;
}

/**
 * Regular files of a gzipped ustar archive, as written by `git archive`.
 * Throws when the archive is corrupt or unpacks to more than maxBytes.
 */
export function readTarGz(archive: Uint8Array, maxBytes: number): TarEntry[] {
  const tar = gunzipSync(archive, { maxOutputLength: maxBytes });
  const entries: TarEntry[] = [];
  let paxPath: string | undefined;
  let offset = 0;
  while (offset + BLOCK_BYTES <= tar.length) {
    const header = tar.subarray(offset, offset + BLOCK_BYTES);
    if (header.every((byte) => byte === 0)) break;

    const size = entrySize(header);
    const bodyStart = offset + BLOCK_BYTES;
    if (bodyStart + size > tar.length) throw new Error('Truncated tar archive');

    const body = tar.subarray(bodyStart, bodyStart + size);
    const type = String.fromCharCode(header[TYPE_FLAG_OFFSET]);
    if (type === PAX_EXTENDED_TYPE) {
      paxPath = paxValue(body, 'path');
    } else {
      if (REGULAR_FILE_TYPES.has(type)) {
        entries.push({ path: paxPath ?? headerPath(header), bytes: body });
      }

      paxPath = undefined;
    }

    offset = bodyStart + Math.ceil(size / BLOCK_BYTES) * BLOCK_BYTES;
  }

  return entries;
}

function entrySize(header: Uint8Array): number {
  const size = Number.parseInt(textField(header, SIZE_START, SIZE_END), OCTAL_RADIX);
  if (Number.isNaN(size)) throw new Error('Corrupt tar header');

  return size;
}

function headerPath(header: Uint8Array): string {
  const name = textField(header, 0, NAME_END);
  if (textField(header, MAGIC_START, MAGIC_END) !== USTAR_MAGIC) return name;

  const prefix = textField(header, PREFIX_START, PREFIX_END);
  return prefix === '' ? name : `${prefix}/${name}`;
}

function textField(header: Uint8Array, start: number, end: number): string {
  const field = header.subarray(start, end);
  const terminator = field.indexOf(0);
  return new TextDecoder().decode(terminator === -1 ? field : field.subarray(0, terminator)).trim();
}

function paxValue(body: Uint8Array, key: string): string | undefined {
  for (const record of new TextDecoder().decode(body).split('\n')) {
    const match = PAX_RECORD_PATTERN.exec(record);
    if (match?.[1] === key) return match[2];
  }

  return undefined;
}
