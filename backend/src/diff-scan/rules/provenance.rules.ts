import {
  extractArray,
  isReputable,
  type ParsedPkgbuild,
  type SourceEntry,
  unquote,
  VARIABLE_REFERENCE,
} from '../pkgbuild';
import { entryHit, entryHits, type Rule, type RuleHit } from './rule';

const GENERIC_FILE_HOST_SUFFIXES = [
  'anonfiles.com',
  'file.io',
  'mediafire.com',
  'mega.nz',
  'netlify.app',
  'pages.dev',
  'pixeldrain.com',
  'r2.dev',
  'vercel.app',
  'wetransfer.com',
  'workers.dev',
];
const SECOND_LEVEL_SUFFIXES = new Set([
  'co.uk',
  'org.uk',
  'ac.uk',
  'com.au',
  'com.br',
  'com.cn',
  'com.mx',
  'com.sg',
  'com.tr',
  'com.tw',
  'co.in',
  'co.jp',
  'co.kr',
  'co.nz',
  'co.za',
]);

function hostNote(entry: SourceEntry): string {
  return `Host: ${entry.host}`;
}

function isGenericFileHost(host: string): boolean {
  const onS3 = host.includes('.s3.') && host.endsWith('.amazonaws.com');
  return onS3 || GENERIC_FILE_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

/** Approximation of the registrable domain (last label pair, three for co.uk-style TLDs). */
function registrableDomain(host: string): string {
  const labels = host.split('.');
  const lastTwo = labels.slice(-2).join('.');
  const labelCount = SECOND_LEVEL_SUFFIXES.has(lastTwo) ? 3 : 2;
  return labels.slice(-labelCount).join('.');
}

/**
 * Reserved top-level metadata that makepkg resolves from the package's own
 * declarations before expanding `source=`. When one stays unresolved after
 * scanning, the defining line merely fell outside the diff context window;
 * makepkg still resolves it, so the download location is not unknown. The
 * scanner normally folds in the sibling `.SRCINFO` scalars to resolve these;
 * the membership set is the fallback for when no `.SRCINFO` is in the diff.
 */
const MAKEPKG_METADATA_VARS = new Set(['pkgname', 'pkgbase', 'pkgver', 'pkgrel', 'epoch', 'pkgdesc', 'arch', 'url']);

/** True when every unresolved `$` in a source entry references a reserved metadata variable. */
function onlyReservedMetadataRemain(raw: string): boolean {
  return !raw
    .replace(VARIABLE_REFERENCE, (whole, bracedName: string, unused, bareName: string) =>
      MAKEPKG_METADATA_VARS.has(bracedName ?? bareName) ? '' : whole,
    )
    .includes('$');
}

/** Ordered strongest-first, so the first array present decides the verdict. */
const STRONG_CHECKSUM_ARRAYS = ['b2sums', 'sha512sums', 'sha384sums', 'sha256sums', 'sha224sums'];
const WEAK_CHECKSUM_ARRAYS = ['sha1sums', 'cksums', 'md5sums'];
const CHECKSUM_ARRAYS = [...STRONG_CHECKSUM_ARRAYS, ...WEAK_CHECKSUM_ARRAYS];
const SKIP_CHECKSUM = 'SKIP';

/** A full git SHA embedded in the URL pins the content, making SKIP checksums safe. */
const COMMIT_SHA_IN_URL = /(?:^|[^0-9a-f])[0-9a-f]{40}(?:[^0-9a-f]|$)/i;
/** Detached signatures are verified via GPG, not source checksums. */
const SIGNATURE_FILE = /\.(?:asc|sig)$/i;

const CHECKSUM_RULE: Rule = {
  id: 'SRC-004',
  name: 'Weak or skipped source checksums',
  severity: 'info',
  description:
    'Downloaded sources are not fully verified by a strong checksum. Unverified sources let upstream changes or hijacked downloads reach the build silently.',
  informational: true,

  runsOn: ['full-file'],
  check(file) {
    const finding = file.pkgbuild && checksumFinding(file.pkgbuild);
    return finding ? [finding] : [];
  },
};

function isVerifiable(entry: SourceEntry): boolean {
  return !entry.isVcs && !COMMIT_SHA_IN_URL.test(entry.url) && !SIGNATURE_FILE.test(entry.url);
}

function checksumFinding(parsed: ParsedPkgbuild): RuleHit | null {
  const firstVerifiable = parsed.entries.find(isVerifiable);
  if (!firstVerifiable) return null;

  const name = CHECKSUM_ARRAYS.find((candidate) => (extractArray(parsed.text, candidate) ?? []).length > 0);
  if (name === undefined) {
    return { ...entryHit(firstVerifiable), note: 'no checksum array covers the downloaded sources' };
  }
  if (!STRONG_CHECKSUM_ARRAYS.includes(name)) {
    return { ...entryHit(firstVerifiable), note: `sources are only covered by weak checksums (${name})` };
  }

  const skipped = skippedEntry(parsed.entries, extractArray(parsed.text, name) ?? []);
  return skipped ? { ...entryHit(skipped), note: `checksum for "${sourceFileName(skipped)}" is SKIP` } : null;
}

function skippedEntry(entries: SourceEntry[], sums: string[]): SourceEntry | undefined {
  if (sums.length !== entries.length) return undefined;

  return entries.find((entry, index) => isVerifiable(entry) && unquote(sums[index]).toUpperCase() === SKIP_CHECKSUM);
}

function sourceFileName(entry: SourceEntry): string {
  return entry.fileName ?? entry.url.split(/[?#]/)[0].split('/').filter(Boolean).pop() ?? entry.raw;
}

/**
 * Hosts that legitimately differ from url=: distro and language-registry
 * infrastructure plus official vendor mirrors. Deliberately excludes
 * attacker-choosable object storage (buckets stay in SRC-002).
 */
const TRUSTED_MIRROR_SUFFIXES = [
  'apt.insync.io',
  'bcr.bazel.build',
  'code.sf.net',
  'dl.google.com',
  'downloads.slack-edge.com',
  'lkml.org',
  'packages.linuxmint.com',
  'pypi.io',
  'src.fedoraproject.org',
  'web.archive.org',
  'wrapdb.mesonbuild.com',
];

function isTrustedMirror(host: string): boolean {
  return TRUSTED_MIRROR_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

export const PROVENANCE_RULES: Rule[] = [
  {
    id: 'SRC-001',
    name: 'VCS source outside reputable forges',
    severity: 'warning',
    description:
      'Clones a git repository from a host outside the well-known forges and upstreams. Verify the repository actually belongs to the package.',
    informational: true,

    check: (file) =>
      entryHits(file, (entry) => entry.isVcs && entry.host !== null && !isReputable(entry.host), hostNote),
  },
  {
    id: 'SRC-002',
    name: 'Source on generic file host',
    severity: 'warning',
    description:
      'Downloads from object storage or a file-drop host whose names are attacker-choosable, so the URL proves nothing about provenance.',
    informational: true,

    check: (file) => entryHits(file, (entry) => entry.host !== null && isGenericFileHost(entry.host), hostNote),
  },
  {
    id: 'SRC-003',
    name: 'Source host unrelated to upstream',
    severity: 'warning',
    description:
      'Downloads from a host that matches neither the package url= domain nor a reputable forge. The CHAOS-RAT campaign smuggled payloads this way, disguised as patches.',
    informational: true,

    check(file) {
      const urlHost = file.pkgbuild?.urlHost;
      if (!urlHost) return [];

      const upstreamDomain = registrableDomain(urlHost);
      return entryHits(
        file,
        ({ host }) =>
          host !== null && !isReputable(host) && !isTrustedMirror(host) && registrableDomain(host) !== upstreamDomain,
        ({ host }) => `Host ${host} vs upstream ${urlHost}`,
      );
    },
  },
  {
    id: 'CAUR-UNRESOLVED-SOURCE',
    name: 'Unresolvable source location',
    severity: 'warning',
    description:
      'A source entry still contains unresolved variables after PKGBUILD parsing, so its final download host can be neither determined nor reviewed. Verify where the download actually comes from.',
    informational: true,

    check: (file) =>
      entryHits(
        file,
        (entry) => entry.raw.includes('$') && !onlyReservedMetadataRemain(entry.raw),
        () => 'Source contains unresolved variables',
      ),
  },
  CHECKSUM_RULE,
];
