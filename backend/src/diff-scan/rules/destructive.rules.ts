import { lineHits, type Rule } from './rule';

const RM_RECURSIVE = /\brm\s[^;&|]*?(?:-[a-z]*r[a-z]*\b|--recursive\b)/i;
const RM_FORCED = /(?:^|\s)(?:-[a-z]*f[a-z]*\b|--force\b)/i;
const SENSITIVE_TARGET =
  /\s["']?(?:\/\*?|~|\$HOME|\$\{HOME\})["']?(?:\/|\s|$)|\s\/(?:home|etc|usr|var|boot|opt|srv|root|lib|bin|sbin)(?:\/|\s|$)/;
/** Disk tools count only when invoked against a device, not when a package merely ships them. */
const COMMAND_POSITION = '(?:^|[;&|]\\s*|\\b(?:sudo|doas)\\s+)';
const DISK_WIPE = new RegExp(
  `${COMMAND_POSITION}\\bmkfs(?:\\.\\w+)?\\s[^;&|]*\\/dev\\/` +
    `|${COMMAND_POSITION}\\bwipefs\\b` +
    '|\\bdd\\b[^;&|]*\\bof=\\/dev\\/',
  'i',
);

export const DESTRUCTIVE_RULES: Rule[] = [
  {
    id: 'CAUR-DESTRUCTIVE',
    name: 'Destructive filesystem command',
    severity: 'warning',
    description:
      'Runs a destructive command: recursive-force rm against system or home paths, recursive rm inside an install scriptlet, or a disk-wiping tool.',
    informational: true,

    check(file) {
      const isScriptlet = file.isInScope(['install']);
      return lineHits(
        file,
        ['code'],
        ({ text }) =>
          DISK_WIPE.test(text) ||
          (RM_RECURSIVE.test(text) && (isScriptlet || (RM_FORCED.test(text) && SENSITIVE_TARGET.test(text)))),
      );
    },
  },
];
