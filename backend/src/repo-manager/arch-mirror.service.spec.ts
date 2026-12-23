import type { HttpService } from '@nestjs/axios';
import type { PinoLogger } from 'nestjs-pino';
import { describe, expect, it, vi } from 'vitest';
import type { Repo } from '../builder/builder.entity';
import type { ParsedPackage, RepoSettings } from '../interfaces/repo-manager';
import { ArchMirrorService, recordVersionChange } from './arch-mirror.service';
import { ArchlinuxPackage, ArchPendingChange, PackageElfAnalysis } from './repo-manager.entity';
import type { SignalScanService } from './scan';
import { createMockRepository } from './test/mock-repository';

function archPackage(overrides: Partial<ArchlinuxPackage>): ArchlinuxPackage {
  return Object.assign(new ArchlinuxPackage(), {
    id: 1,
    pkgname: 'llvm-libs',
    version: '22.1.8',
    pkgrel: 1,
    bump: 0,
    previousVersion: null,
    lastUpdated: null,
    ...overrides,
  });
}

describe('recordVersionChange', () => {
  it('stores the replaced release and the time of the change', () => {
    const row = archPackage({});

    recordVersionChange(row);

    expect(row.previousVersion).toBe('22.1.8-1');
    expect(row.lastUpdated).toBeInstanceOf(Date);
  });
});

describe('ArchMirrorService change tracking', () => {
  const settings: RepoSettings = { regenDatabase: false, abiDryRun: false };
  const chaoticAur = { id: 1, name: 'chaotic-aur' } as Repo;
  const garuda = { id: 2, name: 'garuda' } as Repo;

  function parsed(name: string, base: string, version: string, repoName = 'extra', pkgrel = 1): ParsedPackage {
    return {
      name,
      base,
      version,
      pkgrel,
      bump: 0,
      repoName,
      metaData: { buildDate: '0', filename: `${name}-${version}.pkg.tar.zst` },
    };
  }

  function buildMirror(seeded: { pkgname: string; version: string }[]): ArchMirrorService {
    const archRepo = createMockRepository<ArchlinuxPackage>({ keyOf: (pkg) => pkg.pkgname });
    archRepo.seed(
      seeded.map((row, index) => ({
        ...row,
        id: index + 1,
        pkgrel: 1,
        bump: 0,
        previousVersion: null,
        deactivatedAt: null,
      })),
    );
    const pendingRepo = createMockRepository<ArchPendingChange>({ keyOf: (row) => `${row.repoId}|${row.archPkgId}` });
    const manager = {
      getRepository: (entity: unknown) => (entity === ArchPendingChange ? pendingRepo : archRepo),
    };
    Object.assign(archRepo, {
      manager: { transaction: (work: (transactionManager: typeof manager) => Promise<void>) => work(manager) },
    });

    return new ArchMirrorService(
      archRepo,
      pendingRepo,
      createMockRepository<PackageElfAnalysis>({ keyOf: (a) => `${a.pkgType}|${a.pkgId}|${a.version}` }),
      {} as HttpService,
      {} as SignalScanService,
      { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as PinoLogger,
    );
  }

  async function sync(
    mirror: ArchMirrorService,
    packages: ParsedPackage[],
    repo = chaoticAur,
  ): Promise<ArchlinuxPackage[]> {
    const repos = [chaoticAur, garuda];
    await mirror['determineChangedPackages'](packages, settings, repos);

    return (await mirror.findPendingChanges(repos)).get(repo.id) ?? [];
  }

  it('tracks a version change of a split subpackage, not only of the base package', async () => {
    const mirror = buildMirror([
      { pkgname: 'llvm', version: '22.1.8' },
      { pkgname: 'llvm-libs', version: '22.1.8' },
    ]);

    const pending = await sync(mirror, [parsed('llvm', 'llvm', '23.1.1'), parsed('llvm-libs', 'llvm', '23.1.1')]);

    expect(pending.map((pkg) => [pkg.pkgname, pkg.previousVersion, pkg.version])).toEqual([
      ['llvm', '22.1.8-1', '23.1.1'],
      ['llvm-libs', '22.1.8-1', '23.1.1'],
    ]);
  });

  it('tracks a pkgrel-only rebuild, which can change the shipped sonames', async () => {
    const mirror = buildMirror([{ pkgname: 'haskell-syb', version: '0.7.4' }]);

    const pending = await sync(mirror, [parsed('haskell-syb', 'haskell-syb', '0.7.4', 'extra', 37)]);

    expect(pending.map((pkg) => [pkg.pkgname, pkg.previousVersion, pkg.pkgrel])).toEqual([
      ['haskell-syb', '0.7.4-1', 37],
    ]);
  });

  it('keeps an unprocessed change pending across runs', async () => {
    const mirror = buildMirror([{ pkgname: 'clang', version: '22.1.8' }]);
    await sync(mirror, [parsed('clang', 'clang', '23.1.1')]);

    const pending = await sync(mirror, [parsed('clang', 'clang', '23.1.1')]);

    expect(pending.map((pkg) => [pkg.pkgname, pkg.previousVersion])).toEqual([['clang', '22.1.8-1']]);
  });

  it('no longer reports a change once it is marked processed', async () => {
    const mirror = buildMirror([{ pkgname: 'clang', version: '22.1.8' }]);
    await mirror.clearPendingChanges(await sync(mirror, [parsed('clang', 'clang', '23.1.1')]));

    expect(await sync(mirror, [parsed('clang', 'clang', '23.1.1')])).toEqual([]);
  });

  it('compares a second change with the last release that each repo processed', async () => {
    const mirror = buildMirror([{ pkgname: 'clang', version: '22.1.8' }]);
    await mirror.clearPendingChanges(await sync(mirror, [parsed('clang', 'clang', '23.1.1')]), chaoticAur);
    const secondChange = [parsed('clang', 'clang', '24.1.0')];

    expect((await sync(mirror, secondChange, chaoticAur)).map((pkg) => pkg.previousVersion)).toEqual(['23.1.1-1']);
    expect((await sync(mirror, secondChange, garuda)).map((pkg) => pkg.previousVersion)).toEqual(['22.1.8-1']);
  });

  it('records one pending change per repo when two Arch repos ship a package in different versions', async () => {
    const mirror = buildMirror([{ pkgname: 'clang', version: '22.1.8' }]);
    Object.assign(mirror, {
      pullDatabases: async () => null,
      parsePacmanDatabases: async () => [
        parsed('clang', 'clang', '23.1.1', 'core'),
        parsed('clang', 'clang', '24.1.0', 'extra'),
      ],
      indexCandidates: async () => ({ scanned: 0, skipped: 0, failed: 0 }),
      signalScanService: { recomputeBroken: async () => undefined },
    });
    const save = vi.spyOn(mirror['pendingChangeRepository'], 'save');

    await mirror.indexArchMirror(settings, [chaoticAur, garuda]);

    expect(save.mock.calls.flatMap(([rows]) => rows)).toMatchObject([
      { archPkgId: 1, repoId: chaoticAur.id },
      { archPkgId: 1, repoId: garuda.id },
    ]);
  });

  /** One package of every Arch repo, so that a sync counts as complete. */
  function everyRepo(): ParsedPackage[] {
    return [
      parsed('glibc', 'glibc', '2.44', 'core'),
      parsed('bash', 'bash', '5.3', 'extra'),
      parsed('lib32-glibc', 'lib32-glibc', '2.44', 'multilib'),
    ];
  }

  it('records a package that left the sync DBs as a pending removal', async () => {
    const mirror = buildMirror([
      { pkgname: 'glibc', version: '2.44' },
      { pkgname: 'bash', version: '5.3' },
      { pkgname: 'lib32-glibc', version: '2.44' },
      { pkgname: 'qt5-virtualkeyboard', version: '5.15.18' },
    ]);

    const pending = await sync(mirror, everyRepo());

    expect(pending.map((pkg) => [pkg.pkgname, pkg.previousVersion, pkg.deactivatedAt !== null])).toEqual([
      ['qt5-virtualkeyboard', '5.15.18-1', true],
    ]);
  });

  it('removes nothing when the pull is missing an Arch repo', async () => {
    const mirror = buildMirror([
      { pkgname: 'glibc', version: '2.44' },
      { pkgname: 'qt5-virtualkeyboard', version: '5.15.18' },
    ]);

    expect(await sync(mirror, [parsed('glibc', 'glibc', '2.44', 'core')])).toEqual([]);
  });

  it('lets a removed package through without a current analysis, and never scans it', async () => {
    const mirror = buildMirror([
      { pkgname: 'glibc', version: '2.44' },
      { pkgname: 'bash', version: '5.3' },
      { pkgname: 'lib32-glibc', version: '2.44' },
      { pkgname: 'qt5-virtualkeyboard', version: '5.15.18' },
    ]);
    const pending = await sync(mirror, everyRepo());

    expect((await mirror.withCurrentAnalysis(pending)).map((pkg) => pkg.pkgname)).toEqual(['qt5-virtualkeyboard']);
    await expect(mirror.scanChangedArchPackages(pending, settings)).resolves.toBeUndefined();
  });
});
