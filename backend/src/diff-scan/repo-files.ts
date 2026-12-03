import { INSTALL_SCRIPT_PATTERN } from './rules/diff-utils';
import { isSrcinfoFile } from './srcinfo-dependency';

export const MAX_REPO_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_REPO_FILES = 10;

const TEXT_SNIFF_BYTES = 8192;
const CONTROL_BYTE_RATIO_LIMIT = 0.1;

export type RepoFile = { content: string } | { binary: true };

export interface RepoFiles {
  files: { name: string; content: string }[];
  skippedBinaryFiles: string[];
}

function looksTextual(bytes: Uint8Array): boolean {
  const sample = bytes.subarray(0, TEXT_SNIFF_BYTES);
  let controlBytes = 0;
  for (const byte of sample) {
    if (byte === 0) return false;
    if (byte < 7 || (byte > 13 && byte < 32)) {
      controlBytes++;
    }
  }

  return sample.length === 0 || controlBytes / sample.length < CONTROL_BYTE_RATIO_LIMIT;
}

function isCapExempt(path: string): boolean {
  return isSrcinfoFile(path) || INSTALL_SCRIPT_PATTERN.test(path);
}

/**
 * Caps the paths to scan at MAX_REPO_FILES. .SRCINFO and install scriptlets never count toward the cap.
 */
export function capScanPaths(paths: string[]): string[] {
  const kept = new Set(paths.filter((path) => !isCapExempt(path)).slice(0, MAX_REPO_FILES));
  return paths.filter((path) => isCapExempt(path) || kept.has(path));
}

export function toRepoFile(bytes: Uint8Array): RepoFile {
  if (bytes.length > MAX_REPO_FILE_BYTES || !looksTextual(bytes)) return { binary: true };

  return { content: new TextDecoder().decode(bytes) };
}

/**
 * Pairs each path with its read result. Unreadable paths are dropped.
 */
export function splitTextFiles(paths: string[], results: (RepoFile | undefined)[]): RepoFiles {
  const files: { name: string; content: string }[] = [];
  const skippedBinaryFiles: string[] = [];
  for (const [index, file] of results.entries()) {
    const path = paths[index];
    if (file === undefined) continue;
    if ('binary' in file) {
      skippedBinaryFiles.push(path);
      continue;
    }

    files.push({ name: path, content: file.content });
  }

  return { files, skippedBinaryFiles };
}
