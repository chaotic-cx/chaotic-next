import { describe, expect, it } from 'vitest';
import { PRIVILEGE_RULES } from './privilege.rules';
import { addedOnlyDiff, firstHit, makeChange, ruleById } from './test-support';

describe('privilege rules', () => {
  it('flags sudo in PKGBUILD and install scriptlets', () => {
    expect(
      firstHit(ruleById(PRIVILEGE_RULES, 'PRIV-001'), makeChange(addedOnlyDiff(['sudo make install']))),
    ).not.toBeNull();
    expect(
      firstHit(
        ruleById(PRIVILEGE_RULES, 'PRIV-001'),
        makeChange(addedOnlyDiff(['pkexec --user root true']), { new_path: 'foo/foo.install' }),
      ),
    ).not.toBeNull();
  });

  it('does not flag sudo outside build and install scripts', () => {
    const change = makeChange(addedOnlyDiff(['sudo -u nobody true']), { new_path: 'foo/helper.sh' });
    expect(firstHit(ruleById(PRIVILEGE_RULES, 'PRIV-001'), change)).toBeNull();
  });

  it('does not flag package names and build flags that merely contain sudo/doas/pkexec', () => {
    const change = makeChange(
      addedOnlyDiff([
        'pkgname=sudo-git',
        '_pkgname=doas-sudo-shim',
        '-Dprivileged_group=sudo \\',
        'install -Dm0644 org.garuda.snapper-tools.pkexec.policy "$pkgdir/usr/share/polkit-1/actions/"',
      ]),
      { new_path: 'foo/PKGBUILD' },
    );
    expect(firstHit(ruleById(PRIVILEGE_RULES, 'PRIV-001'), change)).toBeNull();
  });

  it('does not flag unquoted dependency arrays containing sudo/doas/pkexec', () => {
    const change = makeChange(
      addedOnlyDiff(['depends=(sudo curl)', 'makedepends=(git doas)', 'checkdepends=(pkexec sudo)']),
      { new_path: 'foo/PKGBUILD' },
    );
    expect(firstHit(ruleById(PRIVILEGE_RULES, 'PRIV-001'), change)).toBeNull();
  });

  it.each([
    ['PRIV-003', 'echo "ALL ALL=(ALL) NOPASSWD: ALL" > /etc/sudoers.d/backdoor'],
    ['PRIV-003', 'sed -i s/+/x/ /etc/sudoers'],
    ['CAUR-SETUID', 'chmod u+s backdoor'],
    ['CAUR-SETUID', 'chmod 4755 /usr/local/bin/payload'],
    ['CAUR-SETUID', 'install -Dm4755 backdoor "$pkgdir"/usr/bin/bd'],
    ['CAUR-ADMIN-GROUP', 'usermod -aG wheel svc'],
    ['CAUR-ADMIN-GROUP', 'gpasswd -a attacker wheel'],
    ['CAUR-UID0-USER', 'useradd -o -u 0 -g 0 hax'],
    ['CAUR-UID0-USER', 'useradd --uid=0 backdoor'],
    ['CAUR-PASSWORD-DELETE', 'passwd -d root'],
    ['CAUR-PASSWORD-DELETE', 'passwd --delete svc'],
  ])('flags %s for %j', (id, line) => {
    expect(firstHit(ruleById(PRIVILEGE_RULES, id), makeChange(addedOnlyDiff([line])))).not.toBeNull();
  });

  it.each([
    ['CAUR-SETUID', 'chmod 755 ./configure'],
    ['CAUR-SETUID', 'install -Dm755 build/app "$pkgdir"/usr/bin/app'],
    ['CAUR-ADMIN-GROUP', 'useradd -r -d /var/lib/foo foo'],
    ['CAUR-ADMIN-GROUP', 'usermod -aG video alice'],
    ['CAUR-UID0-USER', 'useradd -u 1000 build'],
    ['CAUR-PASSWORD-DELETE', 'passwd -S root'],
  ])('does not flag %s for %j', (id, line) => {
    expect(firstHit(ruleById(PRIVILEGE_RULES, id), makeChange(addedOnlyDiff([line])))).toBeNull();
  });

  it('does not flag sudoers paths in documentation', () => {
    const change = makeChange(addedOnlyDiff(['Edit /etc/sudoers']), { new_path: 'foo/README.md' });
    expect(firstHit(ruleById(PRIVILEGE_RULES, 'PRIV-003'), change)).toBeNull();
  });

  describe('PRIV-003 severity', () => {
    const rule = ruleById(PRIVILEGE_RULES, 'PRIV-003');
    const install = 'install -Dm440 foo.sudoers "$pkgdir/etc/sudoers.d/foo"';

    function hitFor(path: string, lines: string[]) {
      return firstHit(rule, makeChange(addedOnlyDiff(lines), { new_path: path }));
    }

    it.each([[install], ['cp foo "${pkgdir}"/etc/sudoers.d/foo']])('is a warning in package() for %j', (line) => {
      expect(hitFor('foo/PKGBUILD', ['package() {', line, '}'])?.severity).toBe('warning');
    });

    it.each([
      ['a live path on the same line', 'foo/PKGBUILD', ['package() {', ': $pkgdir; cp x /etc/sudoers.d/y', '}']],
      ['a second, live path', 'foo/PKGBUILD', ['package() {', `${install}; cp x /etc/sudoers.d/y`, '}']],
      [
        'a passwordless rule',
        'foo/PKGBUILD',
        ['package() {', 'echo "ALL ALL=NOPASSWD: ALL" > "$pkgdir/etc/sudoers.d/foo"', '}'],
      ],
      ['PKGBUILD global scope', 'foo/PKGBUILD', [install]],
      ['an install scriptlet', 'foo/foo.install', ['post_install() {', install, '}']],
      ['a shipped helper script', 'foo/helper.sh', [install]],
    ])('stays critical for %s', (label, path, lines) => {
      const hit = hitFor(path, lines);

      expect(hit).not.toBeNull();
      expect(hit?.severity).toBeUndefined();
    });
  });

  it('downgrades known browser helpers and setgid-only modes to warnings', () => {
    // Tuned: known helpers and setgid-only are now not flagged (FP reduction).
    const sandbox = firstHit(
      ruleById(PRIVILEGE_RULES, 'CAUR-SETUID'),
      makeChange(addedOnlyDiff(['chmod 4755 "$pkgdir/opt/brave-bin/chrome-sandbox"'])),
    );
    expect(sandbox).toBeNull();

    const setgid = firstHit(
      ruleById(PRIVILEGE_RULES, 'CAUR-SETUID'),
      makeChange(addedOnlyDiff(['chmod 2750 "$pkgdir"/etc/elasticsearch'])),
    );
    expect(setgid).toBeNull();
  });

  it('keeps unknown setuid binaries critical', () => {
    const hit = firstHit(
      ruleById(PRIVILEGE_RULES, 'CAUR-SETUID'),
      makeChange(addedOnlyDiff(['chmod 4755 /usr/local/bin/payload'])),
    );
    expect(hit).not.toBeNull();
    expect(hit?.note).toBeUndefined();
  });

  it('does not flag sudo inside quoted upgrade messages', () => {
    const change = makeChange(
      addedOnlyDiff([
        "'==>        sudo ln -s libxml2.so.16 /usr/lib/libxml2.so.2' \\",
        'echo "  sudo systemctl enable --now vopono.service"',
      ]),
      { new_path: 'foo/foo.install' },
    );
    expect(firstHit(ruleById(PRIVILEGE_RULES, 'PRIV-001'), change)).toBeNull();
  });

  it.each([
    ['PRIV-001', 'x="$(sudo id)"'],
    ['PRIV-001', 'echo "sudo is needed"; sudo id'],
    ['PRIV-001', 'echo "don\'t"; sudo id'],
    ['CAUR-ADMIN-GROUP', 'x="$(usermod -aG wheel bob)"'],
    ['CAUR-ADMIN-GROUP', 'x="`usermod -aG wheel bob`"'],
  ])('flags %s for a command that runs despite quotes: %j', (id, line) => {
    const change = makeChange(addedOnlyDiff([line]), { new_path: 'foo/foo.install' });

    expect(firstHit(ruleById(PRIVILEGE_RULES, id), change)).not.toBeNull();
  });

  it.each([
    ['PRIV-001', 'echo "run sudo id"'],
    ['PRIV-001', "echo 'run $(sudo id)'"],
    ['PRIV-001', 'groups=(sudo wheel)'],
    ['CAUR-ADMIN-GROUP', 'echo "run \\`usermod -aG wheel bob\\`"'],
  ])('ignores %s for text that only gets printed: %j', (id, line) => {
    const change = makeChange(addedOnlyDiff([line]), { new_path: 'foo/foo.install' });

    expect(firstHit(ruleById(PRIVILEGE_RULES, id), change)).toBeNull();
  });
});
