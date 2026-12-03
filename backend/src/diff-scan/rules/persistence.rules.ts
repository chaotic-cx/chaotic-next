import { posix } from 'node:path';
import { extractScalarVars, substituteVars } from '../pkgbuild';
import {
  DATA_BINARY_EXTENSIONS,
  fileExtension,
  hasBinaryContent,
  hasBinaryExtension,
  INSTALL_SCRIPT_PATTERN,
  SYSTEMD_UNIT_PATTERN,
} from './diff-utils';
import { type GroupRule, type GroupRuleHit, lineHit, regexRule, type Rule } from './rule';
import { type ScannedFile } from './scanned-file';
import { functionRegions, stripInlineComment } from './shell-text';

/** Rules that reason about old-vs-new context, which full-file scans cannot provide. */
const MR_DIFF_ONLY = ['mr-diff'] as const;
/** Rules that need every file of the package, which MR diffs do not contain. */
const FULL_FILE_ONLY = ['full-file'] as const;

const PKGBUILD_FILE = 'PKGBUILD';
const SRCINFO_FILE = '.SRCINFO';
const INSTALL_ASSIGNMENT = /^\s*install\s*=\s*(\S.*)$/;
/** Bash joins adjacent quoted and unquoted parts into one word, as in `"$pkgname".install`. */
const SHELL_QUOTES = /["']/g;
const PACKAGE_FUNCTION = /^package_([A-Za-z0-9_.+@-]+)\s*\(/;

/**
 * Reports `install=` values that name a file the package does not contain.
 * The check needs proof that the file list is complete: a package without its
 * .SRCINFO in the scan (failed tree listing) is skipped.
 */
function missingInstallScriptHits(files: readonly ScannedFile[]): GroupRuleHit[] {
  return files
    .filter((file) => file.name === PKGBUILD_FILE)
    .flatMap((pkgbuild) => {
      const siblings = files.filter((file) => file.directory === pkgbuild.directory);
      const present = new Set(siblings.map((file) => file.name));
      return present.has(SRCINFO_FILE) ? unresolvedInstallLines(pkgbuild, present) : [];
    });
}

function unresolvedInstallLines(pkgbuild: ScannedFile, present: ReadonlySet<string>): GroupRuleHit[] {
  const vars = extractScalarVars(pkgbuild.addedLines.map((line) => line.text).join('\n'));
  return functionRegions(pkgbuild.addedLines).flatMap((region) => {
    const packageName = region[0]?.text.match(PACKAGE_FUNCTION)?.[1] ?? null;
    return region.flatMap((line) => {
      const scriptName = installScriptName(stripInlineComment(line.text), vars, packageName);
      if (scriptName === null || present.has(posix.basename(scriptName))) return [];

      return [
        {
          ...lineHit(line),
          file: pkgbuild.path,
          note: `Install script "${scriptName}" is not part of the package`,
        },
      ];
    });
  });
}

/**
 * The resolved file name of an `install=` assignment, or null when the line is
 * no assignment or the value cannot be resolved. Inside `package_<name>()`,
 * `$pkgname` is that split package name.
 */
function installScriptName(text: string, vars: ReadonlyMap<string, string>, packageName: string | null): string | null {
  const value = text.match(INSTALL_ASSIGNMENT)?.[1];
  if (value === undefined) return null;

  const scope = packageName === null ? vars : new Map([...vars, ['pkgname', packageName]]);
  const scriptName = substituteVars(value.trim().replace(SHELL_QUOTES, ''), scope);
  return scriptName === '' ? null : scriptName;
}

const RESTART_ALWAYS_PATTERN = /Restart\s*=\s*always/;
const RESTART_DELAY_PATTERN = /RestartSec\s*=\s*(?:[3-9]\d|\d{3,})/;
/** Keywords that only ever appear inside a [Timer] section of a systemd unit file. */
const TIMER_KEYWORD_PATTERN = /\[Timer]|OnBootSec|OnCalendar|OnUnitActiveSec|AccuracySec/;

const REAL_SYSTEMD_DAEMONS = [
  'homed',
  'hostnamed',
  'importd',
  'journald',
  'localed',
  'logind',
  'machined',
  'networkd',
  'oomd',
  'portabled',
  'resolved',
  'sysupdated',
  'timesyncd',
  'timedated',
  'udevd',
  'userdbd',
];
const SYSTEMD_MASQUERADE_PATTERN = new RegExp(
  `\\bsystemd-(?!${REAL_SYSTEMD_DAEMONS.map((daemon) => `${daemon}\\b`).join('|')})[a-z]+d\\b`,
);

export const PERSISTENCE_RULES: Rule[] = [
  {
    id: 'CAUR-INSTALL-NEW',
    name: 'New install scriptlet added',
    severity: 'warning',
    description:
      'Adds or ships a new .install or .hook file. These scriptlets run as root on every user machine during package install/upgrade and were the injection point of the 2026 AUR malware campaign.',
    informational: true,

    check(file) {
      if (!INSTALL_SCRIPT_PATTERN.test(file.path)) return [];
      /**
       * Modifications of an existing scriptlet are CAUR-INSTALL-CHANGED's job.
       * Full-file scans have no removed lines and flag the shipped scriptlet.
       */
      if (file.removedTexts.length > 0 || file.addedLines.length === 0) return [];

      return [
        {
          line: 1,
          match: file.path,
          note: file.isNew ? 'New install scriptlet' : 'Install scriptlet present',
        },
      ];
    },
  },
  {
    id: 'CAUR-INSTALL-CHANGED',
    name: 'Install scriptlet modified',
    severity: 'info',
    informational: true,
    runsOn: MR_DIFF_ONLY,
    description:
      'Modifies an existing .install or .hook file. These scriptlets run as root on user machines. Examine each line.',
    check(file) {
      if (file.isNew || !INSTALL_SCRIPT_PATTERN.test(file.path)) return [];

      return file.addedLines.slice(0, 1).map((line) => ({ line: line.line, match: file.path }));
    },
  },
  {
    id: 'CAUR-BINARY-ADDED',
    name: 'Binary file added',
    severity: 'critical',
    runsOn: MR_DIFF_ONLY,
    description:
      'Adds a binary blob to the repository. Binaries cannot be reviewed as text and can hide arbitrary payloads. Build packages from source, or download sources with source=() and checksums. Committed archives and images are reported as a warning.',
    check(file) {
      const binary = hasBinaryContent(file.diff) || (file.isNew && hasBinaryExtension(file.path));
      if (!binary) return [];

      /**
       * Unknown or executable binary content stays critical; data blobs like committed
       * patch archives are merely unreviewable and drop to a warning.
       */
      const severity = DATA_BINARY_EXTENSIONS.has(fileExtension(file.path)) ? 'warning' : undefined;
      return [{ line: 1, match: file.path, note: 'Binary content', severity }];
    },
  },
  {
    id: 'CAUR-SYSTEMD-UNIT-ADDED',
    name: 'New systemd unit added',
    severity: 'warning',
    runsOn: MR_DIFF_ONLY,
    description:
      'Adds a systemd .service or .timer unit. Units grant persistence on user machines and their ExecStart must be reviewed carefully; the unit contents themselves are scanned by the persistence content rules.',
    check: (file) =>
      file.isNew && SYSTEMD_UNIT_PATTERN.test(file.path)
        ? [{ line: 1, match: file.path, note: 'New systemd unit' }]
        : [],
  },
  regexRule({
    id: 'PERSIST-001',
    name: 'Systemctl service activation',
    severity: 'warning',
    description:
      'Enables or starts systemd services from a script. Attackers use services for persistence. A daemon-reload alone is reported separately as info.',
    pattern: /\bsystemctl\b[^\n]*\b(?:enable|start)\b/,
    scopes: ['code'],
    skipQuoted: true,
    informational: true,
  }),
  regexRule({
    id: 'CAUR-DAEMON-RELOAD',
    name: 'systemctl daemon-reload',
    severity: 'info',
    description:
      'Runs systemctl daemon-reload. Legacy scriptlet idiom that pacman hooks have made unnecessary, but harmless on its own.',
    pattern: /\bsystemctl\b[^\n]*\bdaemon-reload\b/,
    scopes: ['code'],
    skipQuoted: true,
    informational: true,
  }),
  regexRule({
    id: 'PERSIST-002',
    name: 'Systemd timer scheduling from a scriptlet',
    severity: 'critical',
    description:
      'Creates or schedules systemd timers from an install scriptlet, granting recurring execution on user machines. Timer units shipped as files are reported separately as info.',
    pattern: TIMER_KEYWORD_PATTERN,
    scopes: ['install'],
  }),
  {
    id: 'CAUR-TIMER-UNIT',
    name: 'Systemd timer unit shipped',
    severity: 'info',
    informational: true,
    description:
      'Ships a systemd timer unit file. Timers grant recurring execution on user machines; check what the paired service runs.',
    check: (file) =>
      SYSTEMD_UNIT_PATTERN.test(file.path)
        ? file.addedLines.filter((line) => TIMER_KEYWORD_PATTERN.test(line.text)).map(lineHit)
        : [],
  },
  regexRule({
    id: 'CAUR-CRON-MODIFY',
    name: 'Crontab manipulation',
    severity: 'critical',
    description:
      'Installs, edits or removes crontab entries. Crontab entries run commands again and again without the package manager.',
    // Listing (crontab -l) is reconnaissance at most and stays unflagged.
    pattern: /\bcrontab\b(?![^|;&\n]*\s-l\b)/,
    scopes: ['code'],
    skipQuoted: true,
  }),
  regexRule({
    id: 'CAUR-CRON-FILE',
    name: 'Cron directory write',
    severity: 'warning',
    description:
      'References live cron spool directories outside $pkgdir; packages must ship cron entries inside the package payload instead.',
    pattern: /(?<!pkgdir[^\n]*)\/etc\/cron\.(?:d|daily|hourly|weekly|monthly)\b\/?|(?<!pkgdir[^\n]*)\/var\/spool\/cron/,
    scopes: ['code'],
    skipQuoted: true,
  }),
  regexRule({
    id: 'CAUR-LDSO-PRELOAD',
    name: 'ld.so.preload modification',
    severity: 'critical',
    description:
      'Writes to /etc/ld.so.preload, force-loading a shared object into every newly started process — rootkit-grade persistence.',
    pattern: /\/etc\/ld\.so\.preload\b/,
    scopes: ['code'],
  }),
  {
    id: 'CAUR-RESTART-ALWAYS',
    name: 'Systemd restart persistence',
    severity: 'critical',
    description:
      'Combines Restart=always with an unusually long restart delay, the restart-persistence signature of the 2026 AUR malware campaign. Restart=always alone is normal service hardening.',
    check: ({ addedLines }) =>
      addedLines.some((line) => RESTART_ALWAYS_PATTERN.test(line.text))
        ? addedLines.filter((line) => RESTART_DELAY_PATTERN.test(line.text)).map(lineHit)
        : [],
  },
  regexRule({
    id: 'PERSIST-004',
    name: 'Boot script modification',
    severity: 'critical',
    buildStepSeverity: 'warning',
    description: 'Modifies boot-time or login-time scripts, which run with user or root privileges automatically.',
    // Paths below $pkgdir end up inside the package; only writes to the live /etc count.
    pattern: /(?<!pkgdir[^\n]*)\/etc\/(?:rc\.local|profile\.d\/|profile\b)/,
    skipQuoted: true,
  }),
  regexRule({
    id: 'PERSIST-005',
    name: 'Systemd unit dropped outside the package payload',
    severity: 'critical',
    description:
      'Writes a systemd unit into the live /etc/systemd/system directory instead of shipping it under $pkgdir. Units installed this way bypass pacman and survive package removal.',
    // Redirects like "cat <<EOF >/etc/systemd/system/x.service" land on the same line.
    pattern: /(?<!pkgdir[^\n]*)\/etc\/systemd\/system\/\S*\.(?:service|timer|path|socket|target)\b(?!\.wants\b)/,
    scopes: ['code'],
    skipQuoted: true,
  }),
  regexRule({
    id: 'CAUR-AUR-REPLICATE',
    name: 'AUR repository manipulation',
    severity: 'critical',
    description:
      'Clones or queries AUR package repositories via the maintainer SSH endpoint. Package builds never talk to the AUR. The xsnow install-scriptlet worm replicated itself this way.',
    pattern: /ssh:\/\/aur@(?:aur\.)?archlinux\.org/,
    // No skipQuoted: the worm passes the URL as a quoted git argument.
    scopes: ['code'],
  }),
  regexRule({
    id: 'PERSIST-006',
    name: 'Systemd daemon masquerading',
    severity: 'critical',
    description:
      'References a systemd-*d-named binary that is not a real systemd component, a trick to hide malicious daemons from casual review.',
    pattern: SYSTEMD_MASQUERADE_PATTERN,
  }),
];

export const PERSISTENCE_GROUP_RULES: GroupRule[] = [
  {
    id: 'CAUR-INSTALL-MISSING',
    name: 'Install script missing',
    severity: 'warning',
    description:
      'The PKGBUILD names an install script with install= that the package does not contain. pacman runs whatever file ends up under that name as root.',
    runsOn: FULL_FILE_ONLY,
    checkGroup: missingInstallScriptHits,
  },
];
