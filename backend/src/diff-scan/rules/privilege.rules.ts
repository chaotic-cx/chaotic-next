import { lineHit, lineHits, matchesUnquoted, matchingLines, regexRule, type Rule } from './rule';
import { type ScannedFile } from './scanned-file';
import { type ScannedLine } from './scanned-line';

/** Octal special-bit prefix that carries setgid but no setuid. */
const SETGID_ONLY_PREFIX = '2';
/** Helpers that upstream ships requiring the setuid bit to function at all. */
const UPSTREAM_SETUID_HELPERS = /(?:chrome|msedge)-sandbox|nvidia-modprobe|qemu-bridge-helper/;

/**
 * Package lists such as `groups=(sudo)` open with a bare bracket, a command substitution runs its content.
 */
const ESCALATION = /(?<![-\w=\\/.]|(?<!\$)\()\b(?:sudo|doas|pkexec)\b(?=\s)/;
const DEPENDENCY_ARRAY = /^\s*(?:depends|makedepends|optdepends|checkdepends)\s*=/;
/** Packaging with `sudo make install` and DESTDIR or PREFIX is bad practice but not malware. */
const STAGED_MAKE_INSTALL = /\bsudo\b.*\bmake\b.*(?:DESTDIR|PREFIX)/;
/** Printed instructions such as `Run sudo pacman -R ...`. */
const PRINTED_INSTRUCTION = /^\s*Run sudo\b/;

const SUDOERS = /\/etc\/sudoers|NOPASSWD/;
/**
 * Sudoers paths inside the package payload.
 */
const PACKAGED_SUDOERS = /\$(?:pkgdir|\{pkgdir\})["']?\/etc\/sudoers/g;
const SUDOERS_DIRECTORY_CREATION = /install\s+(?:.*-d\b|-d).*\/etc\/sudoers\.d/;

const SETUID_MODE = /\bchmod\b[^#\n]*\b(?:u\+s|g\+s|[246][0-7]{3})\b|\binstall\b[^#\n]*-[A-Za-z]*m\s*[246][0-7]{3}\b/;
const OCTAL_MODE = /[246][0-7]{3}/;
const EXECUTE_BITS = 0o111;

/** False for setgid-only modes and for modes without execute bits, such as 6444 for icons. */
function setsUidOnExecutable(text: string): boolean {
  const mode = text.match(OCTAL_MODE)?.[0];
  if (mode === undefined) return /\bu\+s\b/.test(text);

  return !mode.startsWith(SETGID_ONLY_PREFIX) && (Number.parseInt(mode, 8) & EXECUTE_BITS) !== 0;
}

/**
 * True for package functions that only touch sudoers files below `$pkgdir`. The variable is empty in scriptlets and at global scope.
 */
function shipsSudoersFile(file: ScannedFile, { line, text }: ScannedLine): boolean {
  return (
    file.isInScope(['pkgbuild']) && file.isBuildStepLine(line) && !SUDOERS.test(text.replace(PACKAGED_SUDOERS, ''))
  );
}

export const PRIVILEGE_RULES: Rule[] = [
  {
    id: 'PRIV-001',
    name: 'Privilege escalation in build/install script',
    severity: 'critical',
    buildStepSeverity: 'warning',
    description:
      'PKGBUILDs run as the building user and install scriptlets already run as root, so invoking sudo/doas/pkexec there is a red flag.',
    check: (file) =>
      lineHits(
        file,
        ['pkgbuild', 'install'],
        ({ text }) =>
          !DEPENDENCY_ARRAY.test(text) &&
          !STAGED_MAKE_INSTALL.test(text) &&
          !PRINTED_INSTRUCTION.test(text) &&
          matchesUnquoted(text, ESCALATION),
      ),
  },
  {
    id: 'PRIV-003',
    name: 'Sudoers modification',
    severity: 'critical',
    description:
      'Modifies sudo configuration or passwordless sudo rules, a persistence mechanism for attackers. Sudoers files that package() ships are reported as a warning.',
    check: (file) =>
      matchingLines(file, ['code'], ({ text }) => SUDOERS.test(text) && !SUDOERS_DIRECTORY_CREATION.test(text)).map(
        (line) => ({ ...lineHit(line), severity: shipsSudoersFile(file, line) ? 'warning' : undefined }),
      ),
  },
  {
    id: 'CAUR-SETUID',
    name: 'Setuid binary creation',
    severity: 'critical',
    buildStepSeverity: 'warning',
    description:
      'Installs or marks a binary with setuid/setgid bits, letting any user execute it with elevated privileges.',
    check: (file) =>
      lineHits(
        file,
        ['code'],
        ({ text }) =>
          setsUidOnExecutable(text) && !UPSTREAM_SETUID_HELPERS.test(text) && matchesUnquoted(text, SETUID_MODE),
      ),
  },
  regexRule({
    id: 'CAUR-ADMIN-GROUP',
    name: 'Admin group membership change',
    severity: 'critical',
    description: 'Adds accounts to wheel/sudo/root groups, a classic privilege-granting backdoor.',
    pattern: /\busermod\b[^#\n]*\b(?:wheel|sudo|root)\b|\bgpasswd\b[^#\n]*\s-a\b/,
    scopes: ['code'],
    skipQuoted: true,
  }),
  regexRule({
    id: 'CAUR-UID0-USER',
    name: 'UID-0 account creation',
    severity: 'critical',
    description: 'Creates a user with UID 0 or duplicate-UID (-o). The result is an untracked root-equivalent account.',
    pattern: /\buseradd\b[^#\n]*(?:\s-o\b|\s-u\s*=?\s*0\b|\s--uid\s*=?\s*0\b)/,
    scopes: ['code'],
    skipQuoted: true,
  }),
  regexRule({
    id: 'CAUR-PASSWORD-DELETE',
    name: 'Password deletion',
    severity: 'critical',
    description: 'Deletes an account password. The account then allows login without a password.',
    pattern: /\bpasswd\s+(?:-[a-z]*d[a-z]*|--delete)\b/,
    scopes: ['code'],
    skipQuoted: true,
  }),
];
