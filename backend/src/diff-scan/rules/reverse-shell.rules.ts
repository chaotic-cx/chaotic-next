import { lineHit, matchingLines, regexRule, type Rule } from './rule';
import { type ScannedFile } from './scanned-file';

const SOCKET_CREATION = /\bsocket\.socket\(/i;
const PTY_SHELL = /\bpty\.spawn\(\s*\[?\s*["'][^"']*sh\b/i;
/**
 * Connects a process to a socket, or runs a shell or a command string.
 */
const SHELL_WIRING =
  /\bdup2\(|\bpty\.(?:spawn|fork)\(|\bos\.(?:system|popen)\(|\bshell\s*=\s*True\b|["'](?:(?:\/usr)?\/bin\/)?(?:ba|da|k|z)?sh\b|(?<![\w.])(?:exec|eval)\(/;

function hasShellWiring(file: ScannedFile): boolean {
  return file.maskedLines.some((line) => !line.isComment && line.matches(SHELL_WIRING));
}

export const REVERSE_SHELL_RULES: Rule[] = [
  regexRule({
    id: 'SHELL-001',
    name: 'Bash reverse shell',
    severity: 'critical',
    description: 'Bash /dev/tcp redirections are the building block of reverse shells.',
    pattern: /\/dev\/tcp\//,
  }),
  regexRule({
    id: 'SHELL-002',
    name: 'Netcat reverse shell',
    severity: 'critical',
    description: 'Netcat executed with a command to run (-e / --exec) is a classic reverse shell pattern.',
    pattern: /\bn(?:c|cat|etcat)\b[^\n]*\s(?:-{1,2}e\b|--exec\b)/,
  }),
  {
    id: 'SHELL-003',
    name: 'Python reverse shell',
    severity: 'critical',
    description:
      'Spawns a shell on a PTY, or opens a raw socket in a file that also runs commands. A raw socket alone is reported as a warning.',
    check: (file) =>
      matchingLines(file, ['any'], (line) => line.matches(SOCKET_CREATION) || line.matches(PTY_SHELL)).map((line) => ({
        ...lineHit(line),
        severity: hasShellWiring(file) ? undefined : 'warning',
      })),
  },
  regexRule({
    id: 'SHELL-004',
    name: 'Socat shell',
    severity: 'critical',
    description: 'Socat executing a command (EXEC/SYSTEM address) is commonly used for encrypted reverse shells.',
    pattern: /\bsocat\b[^\n]*\b(?:exec|system)\b/i,
  }),
  regexRule({
    id: 'CAUR-OPENSSL-SHELL',
    name: 'Encrypted shell via OpenSSL',
    severity: 'critical',
    description:
      'Pipes openssl s_client output into a shell, an encrypted reverse channel that evades plain-text inspection.',
    pattern: /\bopenssl\b[^|#\n]*\bs_client\b[^|]*\|\s*(?:sudo\s+|doas\s+)?(?:ba|z|da|k)?sh\b/i,
  }),
  regexRule({
    id: 'CAUR-NETPIPE-SHELL',
    name: 'Shell over network pipe',
    severity: 'critical',
    description:
      'Pipes a network tool into a shell or shell output into netcat/telnet — interactive remote access (also the mkfifo netcat pattern) without a dedicated payload.',
    pattern:
      /\b(?:nc|ncat|netcat|telnet)\b[^|#\n]*\|\s*(?:sudo\s+|doas\s+)?(?:ba|z|da|k)?sh\b|(?:ba|z|da|k)?sh\b[^|#\n]*\|\s*(?:sudo\s+)?\bn(?:c|cat)\b/i,
  }),
];
