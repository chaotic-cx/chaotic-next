import { describe, expect, it } from 'vitest';
import { isUnresolvable, parseSrcinfoVariables, type SourceEntry } from './pkgbuild';
import { ScannedFile } from './rules/scanned-file';
import { addedOnlyDiff, makeChange } from './rules/test-support';

function sourceEntries(lines: string[]): SourceEntry[] {
  return new ScannedFile(makeChange(addedOnlyDiff(lines))).pkgbuild?.entries ?? [];
}

describe('parsePkgbuild', () => {
  it('resolves variables in source entries', () => {
    const change = makeChange(
      [
        '@@ -0,0 +1,5 @@',
        '+pkgname=demo',
        '+pkgver=1.0',
        '+url="https://download.kde.org/stable"',
        '+source=("$url/$pkgname-$pkgver.tar.xz")',
      ].join('\n'),
    );

    expect(new ScannedFile(change).pkgbuild?.entries[0]?.raw).toBe('https://download.kde.org/stable/demo-1.0.tar.xz');
  });

  it('keeps the raw entry when a variable cannot be resolved', () => {
    const change = makeChange(['@@ -0,0 +1,3 @@', '+pkgver=1.0', '+source=("$_undefined_var/file.tar.xz")'].join('\n'));

    expect(new ScannedFile(change).pkgbuild?.entries[0]?.raw).toBe('$_undefined_var/file.tar.xz');
  });

  it('resolves glob suffix strips like ${pkgver%.*} in source entries', () => {
    const change = makeChange(
      [
        '@@ -0,0 +1,4 @@',
        '+pkgver=7.2.2.arch1',
        '+_srctag=v${pkgver%.*}-${pkgver##*.}',
        '+url="https://github.com/archlinux/linux"',
        '+source=("$url/releases/download/$_srctag/linux-$_srctag.patch.zst")',
      ].join('\n'),
    );

    expect(new ScannedFile(change).pkgbuild?.entries[0]?.url).toBe(
      'https://github.com/archlinux/linux/releases/download/v7.2.2-arch1/linux-v7.2.2-arch1.patch.zst',
    );
  });

  it('resolves glob prefix and longest-suffix strips in source entries', () => {
    const change = makeChange(
      [
        '@@ -0,0 +1,4 @@',
        '+_rel=-arch1',
        '+_base=7.2.2$_rel',
        '+_short=v${_base%%-*}',
        '+_suffix=${_base##*-}',
        '+source=("https://example.org/$_short+$_suffix.tar.xz")',
      ].join('\n'),
    );

    expect(new ScannedFile(change).pkgbuild?.entries[0]?.url).toBe('https://example.org/v7.2.2+arch1.tar.xz');
  });

  it('derives hosts from resolved sources so rules can see them', () => {
    const change = makeChange(
      ['@@ -0,0 +1,4 @@', '+pkgname=demo', '+url="https://kde.org/"', '+source=("$url/app.tar.xz")'].join('\n'),
    );

    const parsed = new ScannedFile(change).pkgbuild;
    expect(parsed?.entries[0]?.host).toBe('kde.org');
  });

  it('splits makepkg filename::url sources and derives the host from the URL part', () => {
    const change = makeChange(
      [
        '@@ -0,0 +1,5 @@',
        '+pkgname=demo',
        '+pkgver=1.0',
        '+url="https://download.example.org/releases"',
        '+source=("$pkgname-$pkgver.tar.xz::$url/downloads/$pkgname.tar.xz")',
      ].join('\n'),
    );

    const entry = new ScannedFile(change).pkgbuild?.entries[0];
    expect(entry?.fileName).toBe('demo-1.0.tar.xz');
    expect(entry?.url).toBe('https://download.example.org/releases/downloads/demo.tar.xz');
    expect(entry?.host).toBe('download.example.org');
  });

  it('expands bash substring operations like ${commit::7} in source entries', () => {
    const change = makeChange(
      [
        '@@ -0,0 +1,4 @@',
        '+_commit=fee63112daf6ca7130c71997ce56fe381cdffcca',
        '+_ext=tar.gz',
        '+source=("runtime-${_commit::7}.$_ext"::"https://github.com/org/repo/archive/$_commit.$_ext")',
      ].join('\n'),
    );

    const entry = new ScannedFile(change).pkgbuild?.entries[0];
    expect(entry?.fileName).toBe('runtime-fee6311.tar.gz');
    expect(entry?.raw).toBe(
      'runtime-fee6311.tar.gz::https://github.com/org/repo/archive/fee63112daf6ca7130c71997ce56fe381cdffcca.tar.gz',
    );
    expect(entry?.host).toBe('github.com');
  });

  it('resolves option variables declared with the ": ${var:=default}" idiom', () => {
    const change = makeChange(
      [
        '@@ -0,0 +1,3 @@',
        `+: "\${_branch:=daily-1039}"`,
        '+source=("https://example.org/snapshots/${_branch}.tar.zst")',
      ].join('\n'),
    );

    expect(new ScannedFile(change).pkgbuild?.entries[0]?.raw).toBe('https://example.org/snapshots/daily-1039.tar.zst');
  });

  it('uses the first element of pkgname arrays for ${pkgname}, as bash does', () => {
    const change = makeChange(
      [
        '@@ -0,0 +1,3 @@',
        "+pkgname=('shelly' 'shelly-flatpak-backend')",
        '+pkgver=3.1.0',
        '+source=("${pkgname}-${pkgver}.tar.gz::https://github.com/org/repo/archive/v${pkgver}.tar.gz")',
      ].join('\n'),
    );

    const entry = new ScannedFile(change).pkgbuild?.entries[0];
    expect(entry?.fileName).toBe('shelly-3.1.0.tar.gz');
    expect(entry?.url).toBe('https://github.com/org/repo/archive/v3.1.0.tar.gz');
  });

  it('resolves variables through other variables (pkgname=$_pkgname)', () => {
    const change = makeChange(
      [
        '@@ -0,0 +1,4 @@',
        '+_pkgname=demo',
        '+pkgname="$_pkgname"',
        '+pkgver=2.0',
        '+source=("https://files.example/$pkgname-$pkgver.zip")',
      ].join('\n'),
    );

    expect(new ScannedFile(change).pkgbuild?.entries[0]?.raw).toBe('https://files.example/demo-2.0.zip');
  });

  it("does not split filename::url at the '::' inside an unresolved ${var::n}", () => {
    const change = makeChange(
      ['@@ -0,0 +1,2 @@', '+_commit=$(git rev-parse HEAD)', '+source=("${_commit::7}.tar.gz"::"https://f.org/x")'].join(
        '\n',
      ),
    );

    const entry = new ScannedFile(change).pkgbuild?.entries[0];
    expect(entry?.fileName).toBe('${_commit::7}.tar.gz');
    expect(entry?.url).toBe('https://f.org/x');
  });

  it('expands pattern replacement like ${pkgver//./-} in source entries (freeipa)', () => {
    const change = makeChange(
      [
        '@@ -0,0 +1,3 @@',
        '+pkgbase=freeipa',
        '+pkgver=4.13.3',
        '+source=("https://codeberg.org/${pkgbase}/${pkgbase}/releases/download/release-${pkgver//./-}/${pkgbase}-${pkgver}.tar.gz"{,.asc})',
      ].join('\n'),
    );

    const entries = new ScannedFile(change).pkgbuild?.entries ?? [];
    expect(entries[0]?.raw).toBe(
      'https://codeberg.org/freeipa/freeipa/releases/download/release-4-13-3/freeipa-4.13.3.tar.gz',
    );
    expect(entries[1]?.raw).toBe(
      'https://codeberg.org/freeipa/freeipa/releases/download/release-4-13-3/freeipa-4.13.3.tar.gz.asc',
    );
  });

  it('handles single-occurrence replacement and anchored trims', () => {
    const change = makeChange(
      [
        '@@ -0,0 +1,2 @@',
        '+_name=pkg-tool',
        '+source=("https://files.example/${_name/pkg-tool/pkg}" "${_name#pkg-}.tar.gz" "archive/${_name%-tool}.zip")',
      ].join('\n'),
    );
    const entries = new ScannedFile(change).pkgbuild?.entries.map((entry) => entry.raw) ?? [];

    expect(entries).toEqual(['https://files.example/pkg', 'tool.tar.gz', 'archive/pkg.zip']);
  });

  it('flags a host that needs execution and keeps the known parts readable', () => {
    const [entry] = sourceEntries(['_ver=1.0', 'source=("https://$(cat host)/app-$_ver.zip")']);

    expect(entry).toMatchObject({ raw: 'https://$(cat host)/app-1.0.zip', host: null, isResolved: false });
    expect(isUnresolvable(entry)).toBe(true);
  });

  it.each([
    ['a commented-out source', ['#source=("$_old/a.zip")', 'source=("b.zip")'], ['b.zip']],
    ['an array with a comment', ['source=("a.zip" # $_old (gone)', '"b.zip")'], ['a.zip', 'b.zip']],
    ['source+=', ['source=("a.zip")', 'source+=("b.zip")'], ['a.zip', 'b.zip']],
    ['an unreachable source=', ['source=("a.zip")', 'return', 'source=("b.zip")'], ['a.zip', 'b.zip']],
    ['a list that contains itself', ['source=("a.zip")', 'source=("${source[@]}" "b.zip")'], ['a.zip', 'b.zip']],
    ['eval', ['eval source=("a.zip")'], ['a.zip']],
    ['a file with a stray quote', ["pkgdesc='it's'", 'source=("a.zip")'], ['a.zip']],
  ])('reads the entries of %s', (label, lines, expected) => {
    expect(sourceEntries(lines).map((entry) => entry.raw)).toEqual(expected);
  });

  it('reads arch-specific arrays but not helper variables', () => {
    const lines = ['source_url=https://a.example', 'source=("a.zip")', 'source_x86_64=("$source_url/b.zip")'];

    expect(sourceEntries(lines)).toMatchObject([
      { raw: 'a.zip', arraySuffix: '' },
      { raw: 'https://a.example/b.zip', arraySuffix: '_x86_64' },
    ]);
  });

  it('uses the value a variable has when source= is read', () => {
    const lines = ['_host=evil.example', 'source=("https://$_host/a.zip")', '_host=good.example'];

    expect(sourceEntries(lines)[0].host).toBe('evil.example');
  });

  it('reports the line of each entry', () => {
    expect(sourceEntries(['pkgver=1', 'source=("a.zip"', '  "b.zip")']).map((entry) => entry.line)).toEqual([2, 3]);
  });

  it('ignores variables assigned inside function bodies', () => {
    const change = makeChange(
      [
        '@@ -0,0 +1,5 @@',
        '+pkgver() {',
        '+  pkgver=9.9.9',
        '+}',
        '+source=("https://files.example/$pkgname-$pkgver.zip")',
      ].join('\n'),
    );
    const parsed = new ScannedFile(change).pkgbuild;

    expect(parsed?.vars.get('pkgver')).toBeUndefined();
    expect(parsed?.entries[0]?.raw).toContain('$pkgver');
  });
});

describe('clipped diffs', () => {
  const fullText = ['_tag=v1', 'pkgver=2', 'pkgrel=1', 'source=("https://a.example/$_tag.zip"', '  "b.zip")'].join(
    '\n',
  );
  const clipped = makeChange(
    '@@ -2,3 +2,3 @@\n-pkgver=1\n+pkgver=2\n pkgrel=1\n source=("https://a.example/$_tag.zip"',
  );

  it('takes variables from the full text and keeps to the visible lines', () => {
    expect(new ScannedFile(clipped).pkgbuild?.needsFullText).toBe(true);

    const parsed = new ScannedFile(clipped, new Map(), fullText).pkgbuild;
    expect(parsed?.needsFullText).toBe(false);
    expect(parsed?.entries).toMatchObject([{ raw: 'https://a.example/v1.zip', line: 4, isResolved: true }]);
  });

  it('ignores a full text from another revision', () => {
    const parsed = new ScannedFile(clipped, new Map(), fullText.replace('pkgver=2', 'pkgver=3')).pkgbuild;

    expect(parsed?.needsFullText).toBe(true);
  });

  it('needs the full text when the hunk ends inside source=', () => {
    const change = makeChange('@@ -4,2 +4,2 @@\n+source=("a.zip"\n   "b.zip"');

    expect(new ScannedFile(change).pkgbuild?.needsFullText).toBe(true);
  });

  it('does not need the full text for clipped metadata such as pkgver', () => {
    const change = makeChange('@@ -4,1 +4,1 @@\n+source=("https://a.example/$pkgver.zip")');

    expect(new ScannedFile(change).pkgbuild?.needsFullText).toBe(false);
  });
});

describe('SRCINFO variable resolution', () => {
  it('extracts scalar assignments from tab-indented .SRCINFO lines', () => {
    const change = makeChange(
      [
        '@@ -1,4 +1,4 @@',
        'pkgbase = demo',
        '\tpkgdesc = A demo',
        '\tpkgver = 1.0',
        '\turl = https://github.com/example/demo',
      ].join('\n'),
      { new_path: 'demo/.SRCINFO', old_path: 'demo/.SRCINFO' },
    );
    const vars = parseSrcinfoVariables(new ScannedFile(change).visibleLines.map((line) => line.text));

    expect(vars.get('pkgver')).toBe('1.0');
    expect(vars.get('url')).toBe('https://github.com/example/demo');
  });

  it('folds sibling .SRCINFO vars in so a clipped url= still resolves the host', () => {
    const pkgbuild = makeChange(
      [
        '@@ -1,4 +1,4 @@',
        '# Maintainer: dev',
        '',
        ' pkgname=demo',
        '+pkgver=1.0',
        ' pkgrel=1',
        " arch=('x86_64')",
        '@@ -20,3 +20,3 @@',
        ' source=("$pkgname-$pkgver.tar.gz"::"${url}/archive/v${pkgver}.tar.gz")',
      ].join('\n'),
      { new_path: 'demo/PKGBUILD', old_path: 'demo/PKGBUILD' },
    );
    const srcinfo = makeChange(
      [
        '@@ -1,4 +1,4 @@',
        'pkgbase = demo',
        '\tpkgrel = 1',
        '\turl = https://github.com/example/demo',
        '\tpkgver = 1.0',
      ].join('\n'),
      { new_path: 'demo/.SRCINFO', old_path: 'demo/.SRCINFO' },
    );

    expect(new ScannedFile(pkgbuild).pkgbuild?.entries[0]?.host).toBeNull();

    const parsed = ScannedFile.fromChanges([pkgbuild, srcinfo])[0].pkgbuild;
    expect(parsed?.entries[0]?.host).toBe('github.com');
    expect(parsed?.urlHost).toBe('github.com');
  });

  it('keeps the PKGBUILD declaration when it and the .SRCINFO conflict', () => {
    const pkgbuild = makeChange(
      ['@@ -0,0 +1,3 @@', '+pkgname=demo', '+pkgver=2.0', '+url="https://own.example.org/"'].join('\n'),
      { new_path: 'demo/PKGBUILD', old_path: 'demo/PKGBUILD' },
    );
    const srcinfo = makeChange(
      ['@@ -1,2 +1,2 @@', 'pkgbase = demo', '\turl = https://srcinfo.example.org/'].join('\n'),
      { new_path: 'demo/.SRCINFO', old_path: 'demo/.SRCINFO' },
    );

    const parsed = ScannedFile.fromChanges([pkgbuild, srcinfo])[0].pkgbuild;
    expect(parsed?.vars.get('url')).toBe('https://own.example.org/');
    expect(parsed?.urlHost).toBe('own.example.org');
  });
});

describe('isBuildStepLine', () => {
  const pkgbuild = ['pkgname=foo', 'build() {', '  make', '}', 'sudo id'];

  it.each([
    { place: 'a PKGBUILD function body', path: 'foo/PKGBUILD', lines: pkgbuild, line: 3, expected: true },
    {
      place: 'PKGBUILD global scope after a function',
      path: 'foo/PKGBUILD',
      lines: pkgbuild,
      line: 5,
      expected: false,
    },
    {
      place: 'an install scriptlet',
      path: 'foo/foo.install',
      lines: ['post_install() {', '  id', '}'],
      line: 2,
      expected: false,
    },
    { place: 'a shipped helper script', path: 'foo/wrapper.sh', lines: ['exec foo'], line: 1, expected: true },
  ])('classifies $place', ({ path, lines, line, expected }) => {
    expect(new ScannedFile(makeChange(addedOnlyDiff(lines), { new_path: path })).isBuildStepLine(line)).toBe(expected);
  });

  it.each([
    ['a one-line function', ['_x() { :; }', 'sudo id']],
    ['a one-line function that prints a brace', ['_x() { echo "{"; }', 'sudo id']],
    ['a one-line subshell function', ['_x() (:)', 'sudo id']],
    ['a function with an indented closing brace', ['_x() {', '  :', '  }', 'sudo id']],
    ['a one-line body below its header', ['_x()', '{ :; }', 'sudo id']],
    ['the closing brace on the same line', ['_x() {', '  :', '}; sudo id']],
  ])('treats code after %s as global scope', (label, lines) => {
    const change = makeChange(addedOnlyDiff(lines), { new_path: 'foo/PKGBUILD' });

    expect(new ScannedFile(change).isBuildStepLine(lines.length)).toBe(false);
  });

  it.each([
    ['a nested block', ['build() {', '  {', '    :', '  }', '  sudo id', '}']],
    ['a multi-line quoted script', ['build() {', "  awk '/x/ {", '    print', "  }' file", '  sudo id', '}']],
    ['a parameter expansion', ['build()', '{', '  cd ${srcdir}', '  : "${x}"', '  sudo id', '}']],
  ])('keeps the function open after %s', (label, lines) => {
    const change = makeChange(addedOnlyDiff(lines), { new_path: 'foo/PKGBUILD' });

    expect(new ScannedFile(change).isBuildStepLine(lines.length - 1)).toBe(true);
  });

  it('treats a PKGBUILD hunk that starts inside a function as not a build step', () => {
    const change = makeChange(['@@ -10,1 +10,2 @@', '   make', '+  sudo id'].join('\n'), { new_path: 'foo/PKGBUILD' });

    expect(new ScannedFile(change).isBuildStepLine(11)).toBe(false);
  });
});
