import { describe, expect, it } from 'vitest';
import { PROVENANCE_RULES } from './provenance.rules';
import { addedOnlyDiff, firstHit, makeChange, ruleById } from './test-support';

describe('provenance rules', () => {
  it('flags VCS sources outside reputable forges', () => {
    const change = makeChange(
      [
        '@@ -10,7 +10,8 @@ pkgver=1.0',
        ' url="https://example.org/project/"',
        ' source=(',
        '+  "git+https://git.somewhere-odd.example/payload.git"',
        '   "https://example.org/release.tar.gz"',
        ' )',
      ].join('\n'),
    );
    expect(firstHit(ruleById(PROVENANCE_RULES, 'SRC-001'), change)?.note).toContain('git.somewhere-odd.example');
  });

  it('accepts reputable git sources with an unrelated url=', () => {
    const change = makeChange(
      [
        '@@ -10,7 +10,8 @@ pkgver=1.0',
        ' url="https://example.org/project/"',
        ' source=(',
        '+  "git+https://github.com/upstream/project.git"',
        ' )',
      ].join('\n'),
    );
    expect(PROVENANCE_RULES.flatMap((rule) => firstHit(rule, change) ?? [])).toHaveLength(0);
  });

  it('flags sources on generic file hosts', () => {
    const change = makeChange(
      ['@@ -10,7 +10,8 @@', ' source=(', '+  "https://cdn.example.netlify.app/payload"', ' )'].join('\n'),
    );
    expect(firstHit(ruleById(PROVENANCE_RULES, 'SRC-002'), change)).not.toBeNull();
  });

  it('flags source hosts unrelated to the url= upstream (CHAOS-RAT pattern)', () => {
    const change = makeChange(
      [
        '@@ -12,6 +12,7 @@',
        ' url="https://kde.org/applications/"',
        ' source=(',
        '+  "https://some-personal-site.example/fix.patch"',
        '   "https://download.kde.org/stable/app/1.0.tar.xz"',
        ' )',
      ].join('\n'),
    );
    const hit = firstHit(ruleById(PROVENANCE_RULES, 'SRC-003'), change);
    expect(hit).not.toBeNull();
    expect(hit?.line).toBe(14);
  });

  it('accepts distro, registry and vendor mirror hosts unrelated to the url= upstream', () => {
    const change = makeChange(
      [
        '@@ -12,6 +12,8 @@',
        ' url="https://example.org/myfont/"',
        ' source=(',
        '+  "$pkgname.tar.gz::https://web.archive.org/web/2024/pkg.tar.gz"',
        '+  "git+https://git.code.sf.net/p/$pkgname/code"',
        ' )',
      ].join('\n'),
    );
    expect(firstHit(ruleById(PROVENANCE_RULES, 'SRC-003'), change)).toBeNull();
  });

  it('reports the line of a variable-resolved source entry', () => {
    const change = makeChange(
      [
        '@@ -0,0 +1,5 @@',
        '+pkgver=1.0',
        '+_gentoo=firefox-154-patches-01.tar.xz',
        '+url="https://gitlab.com/upstream/pkg"',
        '+source=("https://dev.gentoo.org/~someone/mozilla/patchsets/$_gentoo")',
      ].join('\n'),
    );
    const hit = firstHit(ruleById(PROVENANCE_RULES, 'SRC-003'), change);
    expect(hit?.line).toBe(4);
  });

  it('does not compare against url= when the diff does not show it', () => {
    const change = makeChange(
      ['@@ -50,3 +50,4 @@', ' source=(', '+  "https://some-personal-site.example/fix.patch"', ' )'].join('\n'),
    );
    expect(firstHit(ruleById(PROVENANCE_RULES, 'SRC-003'), change)).toBeNull();
  });

  it('ignores source-like arrays outside PKGBUILDs', () => {
    const change = makeChange(
      ['@@ -1,2 +1,3 @@', ' url="https://example.org/"', '+source=("https://cdn.example.netlify.app/payload")'].join(
        '\n',
      ),
      { new_path: 'foo/build.sh' },
    );
    expect(PROVENANCE_RULES.flatMap((rule) => firstHit(rule, change) ?? [])).toHaveLength(0);
  });

  it('flags sources whose host stays hidden behind unresolvable variables', () => {
    const change = makeChange(
      [
        '@@ -1,4 +1,5 @@',
        '+url="https://example.org/project/"',
        '+source=("https://mirror.example/${_tag}/pkg.tar.gz" "$_patch_url")',
        '+_tag=$(git describe --tags)',
      ].join('\n'),
    );
    const hit = firstHit(ruleById(PROVENANCE_RULES, 'CAUR-UNRESOLVED-SOURCE'), change);
    expect(hit).not.toBeNull();
    expect(hit?.note).toContain('unresolved');
  });

  it('does not flag sources whose variables resolve', () => {
    const change = makeChange(
      [
        '@@ -0,0 +1,4 @@',
        '+_gentoo=firefox-154-patches-01.tar.xz',
        '+url="https://gitlab.com/upstream/pkg"',
        '+source=("https://dev.gentoo.org/~someone/mozilla/patchsets/$_gentoo")',
      ].join('\n'),
    );
    expect(firstHit(ruleById(PROVENANCE_RULES, 'CAUR-UNRESOLVED-SOURCE'), change)).toBeNull();
  });

  it('does not flag a release tarball whose url= declaration sits outside the diff window', () => {
    const change = makeChange(
      [
        '@@ -1,6 +1,6 @@',
        ' # Maintainer: dev <dev at example dot org>',
        '',
        ' pkgname=example-pkg',
        '-pkgver=1.2.41',
        '+pkgver=1.2.43',
        ' pkgrel=1',
        " pkgdesc='An example package'",
        " arch=('x86_64')",
        '@@ -47,7 +47,7 @@ makedepends=(',
        " conflicts=('other')",
        " provides=('example')",
        ' source=("$pkgname-$pkgver.tar.gz"::"${url}/archive/v${pkgver}.tar.gz")',
        "+sha256sums=('3017cc606b3a3a086fd8719508d9bd9a5339eb4046d4cd7093494f39410f7e4d')",
      ].join('\n'),
    );
    expect(firstHit(ruleById(PROVENANCE_RULES, 'CAUR-UNRESOLVED-SOURCE'), change)).toBeNull();
  });

  it('still flags sources with an unknown local variable', () => {
    const change = makeChange(
      [
        '@@ -1,3 +1,4 @@',
        '+url="https://example.org/project/"',
        '+source=("https://mirror.example/${_tag}/pkg.tar.gz")',
        '+_tag=$(git describe --tags)',
      ].join('\n'),
    );
    const hit = firstHit(ruleById(PROVENANCE_RULES, 'CAUR-UNRESOLVED-SOURCE'), change);
    expect(hit?.note).toContain('unresolved');
  });
});

describe('SRC-004 checksum rule', () => {
  const checksumRule = () => ruleById(PROVENANCE_RULES, 'SRC-004');

  it('compares each arch-specific array with its own checksums', () => {
    const lines = [
      'source_x86_64=("https://example.org/a.zip")',
      "sha256sums_x86_64=('d41d8cd98f00b204e9800998ecf8427e')",
      'source_aarch64=("https://example.org/b.zip")',
      "sha256sums_aarch64=('SKIP')",
    ];

    expect(firstHit(checksumRule(), makeChange(addedOnlyDiff(lines)))?.note).toBe('checksum for "b.zip" is SKIP');
  });

  it('flags sources without any checksum array', () => {
    const change = makeChange(
      ['@@ -0,0 +1,3 @@', '+url="https://example.org/project/"', '+source=("https://example.org/release.tar.gz")'].join(
        '\n',
      ),
    );
    expect(firstHit(checksumRule(), change)?.note).toContain('no checksum array');
  });

  it('flags sources verified only by a weak checksum', () => {
    const change = makeChange(
      [
        '@@ -0,0 +1,4 @@',
        '+url="https://example.org/project/"',
        '+source=("https://example.org/release.tar.gz")',
        "+md5sums=('d41d8cd98f00b204e9800998ecf8427e')",
      ].join('\n'),
    );
    expect(firstHit(checksumRule(), change)?.note).toContain('weak checksums');
  });

  it('flags SKIP checksums on downloadable sources', () => {
    const change = makeChange(
      [
        '@@ -0,0 +1,4 @@',
        '+url="https://example.org/project/"',
        '+source=("https://example.org/release.tar.gz")',
        "+sha256sums=('SKIP')",
      ].join('\n'),
    );
    expect(firstHit(checksumRule(), change)?.note).toContain('is SKIP');
  });

  it('accepts SKIP checksums that only cover VCS sources', () => {
    const change = makeChange(
      [
        '@@ -0,0 +1,4 @@',
        '+url="https://github.com/upstream/project"',
        '+source=("git+https://github.com/upstream/project.git" "https://example.org/release.tar.gz")',
        "+sha256sums=('SKIP' 'd41d8cd98f00b204e9800998ecf8427ed41d8cd98f00b204e9800998ecf8427e')",
      ].join('\n'),
    );
    expect(firstHit(checksumRule(), change)).toBeNull();
  });

  it('accepts SKIP checksums on commit-pinned archive sources', () => {
    const change = makeChange(
      [
        '@@ -0,0 +1,4 @@',
        '+url="https://github.com/upstream/project"',
        '+source=("pkg.tar.gz::https://github.com/upstream/project/archive/fee63112daf6ca7130c71997ce56fe381cdffcca.tar.gz")',
        "+sha256sums=('SKIP')",
      ].join('\n'),
    );
    expect(firstHit(checksumRule(), change)).toBeNull();
  });

  it('accepts fully verified sources', () => {
    const change = makeChange(
      [
        '@@ -0,0 +1,4 @@',
        '+url="https://example.org/project/"',
        '+source=("https://example.org/release.tar.gz")',
        "+sha256sums=('d41d8cd98f00b204e9800998ecf8427ed41d8cd98f00b204e9800998ecf8427e')",
      ].join('\n'),
    );
    expect(firstHit(checksumRule(), change)).toBeNull();
  });

  it.each([
    ["sha1sums=('aa' 'bb')", 'a.tar.gz', 'weak checksums (sha1sums)'],
    ["sha256sums=('aa' 'SKIP')", 'b.tar.gz', '"b.tar.gz" is SKIP'],
  ])('points SRC-004 at the affected source for %j', (sums, match, note) => {
    const change = makeChange(
      addedOnlyDiff(['source=("https://example.org/a.tar.gz" "https://example.org/b.tar.gz")', sums]),
    );

    const hit = firstHit(ruleById(PROVENANCE_RULES, 'SRC-004'), change);

    expect(hit?.match).toContain(match);
    expect(hit?.note).toContain(note);
  });
});
