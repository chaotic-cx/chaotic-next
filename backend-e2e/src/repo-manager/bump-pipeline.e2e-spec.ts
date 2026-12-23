/* eslint-disable @typescript-eslint/no-non-null-assertion -- test fixtures assert on freshly created entities */
import { EntityLookupService } from '@chaotic-next/backend/builder/entity-lookup.service';
import { BumpService } from '@chaotic-next/backend/repo-manager/bump';
import { RepoReader, RepoWriter } from '@chaotic-next/backend/repo-manager/repo-rw';
import { ArchMirrorService } from '@chaotic-next/backend/repo-manager/arch-mirror.service';
import { ChaoticIndexService } from '@chaotic-next/backend/repo-manager/chaotic-index.service';
import { RebuildTriggerService, SignalScanService } from '@chaotic-next/backend/repo-manager/scan';
import {
  ArchlinuxPackage,
  PackageBump,
  PackageElfAnalysis,
} from '@chaotic-next/backend/repo-manager/repo-manager.entity';
import { SignalComputeClient } from '@chaotic-next/backend/repo-manager/compute/signal-compute.client';
import { RepoManager } from '@chaotic-next/backend/repo-manager/repo-manager';
import { encodeOwnerKey, ARCH_PKG_TYPE, CHAOTIC_PKG_TYPE } from '@chaotic-next/backend/repo-manager/signal';
import { Builder, Package, Repo } from '@chaotic-next/backend/builder/builder.entity';
import { seedElfAnalyses } from '../test/elf-seeding';
import {
  BumpType,
  RepoSettings,
  RepoUpdateRunParams,
  TriggerType,
} from '@chaotic-next/backend/interfaces/repo-manager';
import { HttpService } from '@nestjs/axios';
import { PinoLogger } from 'nestjs-pino';
import { DataSource } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createE2eApp, type E2eApp } from '../test/e2e-app';

describe('Bump pipeline (e2e, real PostgreSQL)', () => {
  let e2e: E2eApp;
  let dataSource: DataSource;

  beforeAll(async () => {
    e2e = await createE2eApp();
    dataSource = e2e.dataSource;
  });

  afterAll(async () => {
    await e2e?.close();
  });

  beforeEach(async () => {
    await e2e.resetTables();
  });

  function fakeReader(files: Record<string, string>): RepoReader {
    const map = new Map(Object.entries(files));
    return {
      listPackageDirs: async () =>
        [...new Set([...map.keys()].map((k) => k.split('/')[0]))].filter((d) => d && !d.startsWith('.')),
      readFile: async (path) => map.get(path) ?? '',
      dispose: async () => undefined,
    };
  }

  function makeOrchestrator(opts: {
    writer: RepoWriter;
    reader: RepoReader;
    signalScanEnabled?: boolean;
  }): RepoManager {
    const repoSettings = {
      regenDatabase: false,
      abiDryRun: false,
      mirrorUrl: '',
      signalScanEnabled: opts.signalScanEnabled ?? false,
    } as unknown as RepoSettings;
    const bump = makeBumpService(opts.writer);
    const pinoStub = {
      trace: () => undefined,
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
      fatal: () => undefined,
    } as unknown as PinoLogger;
    const compute = SignalComputeClient.inline(
      {
        analyses: dataSource.getRepository(PackageElfAnalysis),
        archPackages: dataSource.getRepository(ArchlinuxPackage),
        packages: dataSource.getRepository(Package),
      },
      pinoStub,
    );
    const triggers = new RebuildTriggerService(
      compute,
      bump,
      dataSource.getRepository(ArchlinuxPackage),
      dataSource.getRepository(Package),
      pinoStub,
    );

    return new RepoManager(
      repoSettings,
      {} as HttpService,
      { open: async () => opts.reader },
      {} as SignalScanService,
      dataSource.getRepository(Package),
      {} as ArchMirrorService,
      {} as ChaoticIndexService,
      triggers,
      bump,
      pinoStub,
    );
  }

  function makeBumpService(writer: RepoWriter): BumpService {
    const pinoStub = { info: () => undefined, debug: () => undefined } as never;
    return new BumpService(
      dataSource.getRepository(Package),
      writer,
      new EntityLookupService(
        dataSource.getRepository(Package),
        dataSource.getRepository(Builder),
        dataSource.getRepository(Repo),
        pinoStub,
      ),
      pinoStub,
    );
  }

  it('executes a BROKEN_DEPS verdict: persists the PackageBump row and commits a surgically-rewritten config', async () => {
    const repo = await e2e.seedRepo({ name: 'chaotic-aur', gitlabProjectId: '42' });
    const glibc = await e2e.seedArchlinuxPackage({ pkgname: 'glibc', version: '2.42-1' });
    const consumer = await e2e.seedPackage({
      pkgname: 'mesa-tkg-git',
      version: '26.2.0_devel.221337.b860e0132f9',
      pkgrel: 1,
      repo,
    });

    // Real .CI/config from pkgbuilds/mesa-tkg-git — only the bump line may change.
    const config = `${[
      'CI_ON_TRIGGER=daily',
      'BUILDER_CACHE_SOURCES=true',
      'CI_PACKAGE_BUMP=26.2.0_devel.221337.b860e0132f9-1/1',
      'CI_REBUILD_TRIGGERS=libxml2:libdisplay-info',
      'CI_PKGBUILD_SOURCE=https://github.com/Frogging-Family/mesa-git.git',
    ].join('\n')}\n`;
    const reader = fakeReader({ 'mesa-tkg-git/.CI/config': config });
    const commitBumps = vi.fn().mockResolvedValue(undefined);
    const bumpService = makeBumpService({ commitBumps });

    const needsRebuild: RepoUpdateRunParams[] = [
      {
        archPkg: glibc,
        bumpType: BumpType.BROKEN_DEPS,
        configs: {},
        pkg: consumer,
        triggerFrom: TriggerType.ARCH,
        details: ['libfoo.so.6 missing'],
      },
    ];

    await bumpService.bumpAndPush(needsRebuild, reader, repo);

    const bumps = await dataSource.getRepository(PackageBump).find({ relations: { pkg: true } });
    const bump = bumps.find((b) => b.pkg?.id === consumer.id);
    expect(bump).toBeDefined();
    expect(bump!.bumpType).toBe(BumpType.BROKEN_DEPS);
    expect(bump!.trigger).toBe(glibc.id);
    expect(bump!.triggerFrom).toBe(TriggerType.ARCH);

    expect(commitBumps).toHaveBeenCalledTimes(1);
    const [repoArg, actions] = commitBumps.mock.calls[0];
    expect(repoArg.gitlabProjectId).toBe('42');
    expect(actions).toHaveLength(1);
    expect(actions[0].pkgname).toBe('mesa-tkg-git');
    // Same base → counter 1→2; every other line preserved byte-for-byte.
    expect(actions[0].content).toBe(
      config.replace(
        'CI_PACKAGE_BUMP=26.2.0_devel.221337.b860e0132f9-1/1',
        'CI_PACKAGE_BUMP=26.2.0_devel.221337.b860e0132f9-1/2',
      ),
    );
    expect(actions[0].bumpType).toBe(BumpType.BROKEN_DEPS);
  });

  it('does NOT bump on EXPLICIT triggers via startRun: CI_REBUILD_TRIGGERS are handled by the pkgbuilds CI', async () => {
    const repo = await e2e.seedRepo({ name: 'chaotic-aur', gitlabProjectId: '42' });
    const boost = await e2e.seedArchlinuxPackage({ pkgname: 'boost', version: '1.86.0-1' });
    const consumer = await e2e.seedPackage({
      pkgname: 'kicad-git',
      version: '10.99.0.r2148.g26c2468',
      pkgrel: 1,
      repo,
    });

    // Real .CI/config from pkgbuilds/kicad-git — CI_REBUILD_TRIGGERS includes boost.
    const reader = fakeReader({ 'kicad-git/.CI/config': 'CI_REBUILD_TRIGGERS=boost:poppler:protobuf\n' });
    const commitBumps = vi.fn().mockResolvedValue(undefined);
    const repoManager = makeOrchestrator({ writer: { commitBumps }, reader });
    repoManager.pendingChanges = new Map([[repo.id, [boost]]]);

    const result = await repoManager.startRun(repo);

    expect(result.bumped).toHaveLength(0);
    expect(commitBumps).not.toHaveBeenCalled();

    const bumps = await dataSource.getRepository(PackageBump).find({ relations: { pkg: true } });
    expect(bumps.some((b) => b.pkg?.id === consumer.id)).toBe(false);
  });

  it('startRun bumps a plugin package on a real kwin ABI break and commits CI_PACKAGE_BUMP ABOVE CI_REBUILD_TRIGGERS', async () => {
    // Fabricate realistic Arch updates by dumping them into the DB via SQL:
    // kwin 6.7.3 -> 6.7.4 (drops exported symbols), new versions of bluespec-git's
    // haskell deps, and ffmpeg 8. The consumer configs are the real test-repo
    // ones minus their CI_PACKAGE_BUMP line, so the bump has to INSERT the line
    // above CI_REBUILD_TRIGGERS (the wsjtx-improved-qt6 ordering bug).
    const repo = await e2e.seedRepo({ name: 'chaotic-aur', gitlabProjectId: '42' });

    const kwin = await dataSource.query(
      `INSERT INTO archlinux_package ("pkgname", "version", "pkgrel", "arch", "previousVersion", "metadata")
       VALUES ($1, $2, $3, $4, $5, $6::jsonb) RETURNING id`,
      ['kwin', '6.7.4', 4, 'x86_64', '6.7.3-4', '{}'],
    );
    const kwinId = kwin[0].id as number;

    for (const [name, prev, next] of [
      ['haskell-old-time', '1.1.1.0-1', '1.1.1.1'],
      ['haskell-syb', '0.7.4-1', '0.7.5'],
      ['haskell-regex-compat', '0.95.2.2-1', '0.95.2.3'],
      ['haskell-split', '0.2.5-1', '0.2.6'],
      ['ffmpeg', '7.1-1', '8.0'],
    ] as const) {
      await dataSource.query(
        `INSERT INTO archlinux_package ("pkgname", "version", "pkgrel", "arch", "previousVersion", "metadata")
         VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
        [name, next, 1, 'x86_64', prev, '{}'],
      );
    }

    // The 4 exported symbols kwin 6.7.0 -> 6.7.4 dropped (verified in scan.spec).
    const kwinDropped = [
      '_ZN4KWin10EglBackend25destroyGlobalShareContextEv',
      '_ZN4KWin10EglBackend8teardownEv',
      '_ZNK4KWin12VulkanDevice13transferQueueEv',
      '_ZNK4KWin12VulkanDevice19transferQueueFamilyEv',
    ];
    await dataSource.query(
      `INSERT INTO package_elf_analysis ("pkgType", "pkgId", "version", "files", "neededSonames", "providedSonames", "importedSymbols", "exportedSymbols", "pluginOf")
       VALUES ('0', $1, '6.7.3-4', $2::jsonb, $3::jsonb, $4::jsonb, $5::jsonb, $6::jsonb, $7::jsonb)`,
      [
        kwinId,
        '["usr/lib/libkwin.so.6.7.3"]',
        '["libc.so.6","libQt6Core.so.6"]',
        '["libkwin.so.6"]',
        '[]',
        JSON.stringify({
          'libkwin.so.6': ['_ZN4KWin6Effect14tabletToolAxisEPNS_19TabletToolAxisEventE', ...kwinDropped],
        }),
        '[]',
      ],
    );
    await dataSource.query(
      `INSERT INTO package_elf_analysis ("pkgType", "pkgId", "version", "files", "neededSonames", "providedSonames", "importedSymbols", "exportedSymbols", "pluginOf")
       VALUES ('0', $1, '6.7.4-4', $2::jsonb, $3::jsonb, $4::jsonb, $5::jsonb, $6::jsonb, $7::jsonb)`,
      [
        kwinId,
        '["usr/lib/libkwin.so.6.7.4"]',
        '["libc.so.6","libQt6Core.so.6"]',
        '["libkwin.so.6"]',
        '[]',
        JSON.stringify({ 'libkwin.so.6': ['_ZN4KWin6Effect14tabletToolAxisEPNS_19TabletToolAxisEventE'] }),
        '[]',
      ],
    );

    const betterBlur = await dataSource.query(
      `INSERT INTO package ("pkgname", "version", "isActive", "skipSignalScan", "pkgrel", "lastUpdated", "repoId", "metadata")
       VALUES ($1, $2, true, false, 1, $3, $4, $5::jsonb) RETURNING id`,
      ['kwin-effects-better-blur-dx', '2.5.1', new Date().toISOString(), repo.id, '{}'],
    );
    const betterBlurId = betterBlur[0].id as number;
    await dataSource.query(
      `INSERT INTO package_elf_analysis ("pkgType", "pkgId", "version", "files", "neededSonames", "providedSonames", "importedSymbols", "exportedSymbols", "pluginOf")
       VALUES ('1', $1, '2.5.1-1', $2::jsonb, $3::jsonb, $4::jsonb, $5::jsonb, $6::jsonb, $7::jsonb)`,
      [
        betterBlurId,
        '["usr/lib/qt6/plugins/kwin/effects/plugins/better_blur_dx.so"]',
        '["libkwin.so.6","libc.so.6","libstdc++.so.6"]',
        '[]',
        JSON.stringify([kwinDropped[0], '_ZN4KWin6Effect14tabletToolAxisEPNS_19TabletToolAxisEventE', 'malloc']),
        '{}',
        JSON.stringify([encodeOwnerKey(TriggerType.ARCH, kwinId)]),
      ],
    );

    await dataSource.query(
      `INSERT INTO package ("pkgname", "version", "isActive", "skipSignalScan", "pkgrel", "lastUpdated", "repoId", "metadata")
       VALUES ($1, $2, true, false, 1, $3, $4, $5::jsonb)`,
      ['bluespec-git', 'r1127.941eecfe', new Date().toISOString(), repo.id, '{}'],
    );

    // Real .CI/config files from pkgbuilds (bump line omitted to force insertion-above).
    const reader = fakeReader({
      'kwin-effects-better-blur-dx/.CI/config': 'CI_REBUILD_TRIGGERS=kwin\nCI_PKGBUILD_SOURCE=aur\n',
      'bluespec-git/.CI/config':
        'CI_REBUILD_TRIGGERS=haskell-old-time:haskell-syb:haskell-regex-compat:haskell-split\nCI_PKGBUILD_SOURCE=aur\n',
    });
    const commitBumps = vi.fn().mockResolvedValue(undefined);
    const repoManager = makeOrchestrator({
      writer: { commitBumps },
      reader,
      signalScanEnabled: true,
    });
    const changed = await dataSource.getRepository(ArchlinuxPackage).find();
    repoManager.pendingChanges = new Map([[repo.id, changed]]);

    const result = await repoManager.startRun(repo);

    expect(result.bumped.map((entry) => entry.pkg.pkgname)).toContain('kwin-effects-better-blur-dx');
    expect(commitBumps).toHaveBeenCalledTimes(1);
    const [repoArg, actions] = commitBumps.mock.calls[0];
    expect(repoArg.gitlabProjectId).toBe('42');
    expect(actions).toHaveLength(1);
    expect(actions[0].pkgname).toBe('kwin-effects-better-blur-dx');
    expect(actions[0].bumpType).toBe(BumpType.PLUGIN);
    expect(actions[0].content).toBe(
      `${['CI_PACKAGE_BUMP=2.5.1-1/1', 'CI_REBUILD_TRIGGERS=kwin', 'CI_PKGBUILD_SOURCE=aur'].join('\n')}\n`,
    );
    const committedLines = actions[0].content.split('\n');
    expect(committedLines.indexOf('CI_PACKAGE_BUMP=2.5.1-1/1')).toBeLessThan(
      committedLines.indexOf('CI_REBUILD_TRIGGERS=kwin'),
    );

    const bumps = await dataSource.getRepository(PackageBump).find({ relations: { pkg: true } });
    const bump = bumps.find((b) => b.pkg?.id === betterBlurId);
    expect(bump).toBeDefined();
    expect(bump!.bumpType).toBe(BumpType.PLUGIN);
    expect(bump!.trigger).toBe(kwinId);
    expect(bump!.triggerFrom).toBe(TriggerType.ARCH);
  });

  it('keeps an Arch change pending for the repo that did not process it', async () => {
    const processed = await e2e.seedRepo({ name: 'chaotic-aur' });
    const failed = await e2e.seedRepo({ name: 'garuda' });
    const repos = [processed, failed];
    await e2e.seedArchlinuxPackage({ pkgname: 'clang', version: '22.1.8', pkgrel: 1 });
    const mirror = e2e.app.get(ArchMirrorService, { strict: false });
    const settings: RepoSettings = { regenDatabase: false, abiDryRun: false };
    const sync = async (version: string): Promise<(string | null)[][]> => {
      const metaData = { buildDate: '0', filename: `clang-${version}.pkg.tar.zst` };
      const release = { name: 'clang', base: 'clang', version, pkgrel: 1, bump: 0, repoName: 'extra', metaData };
      await mirror['determineChangedPackages']([release], settings, repos);
      const pending = await mirror.findPendingChanges(repos);

      return repos.map((repo) => (pending.get(repo.id) ?? []).map((pkg) => pkg.previousVersion));
    };

    expect(await sync('23.1.1')).toEqual([['22.1.8-1'], ['22.1.8-1']]);

    const pending = await mirror.findPendingChanges(repos);
    await mirror.clearPendingChanges(pending.get(processed.id) ?? [], processed);

    expect(await sync('23.1.1')).toEqual([[], ['22.1.8-1']]);
    expect(await sync('24.1.0')).toEqual([['23.1.1-1'], ['22.1.8-1']]);
  });

  it('startRun bumps a consumer on a version-node break (onnxruntime VERS_1.28.0 -> VERS_1.29.0)', async () => {
    const repo = await e2e.seedRepo({ name: 'chaotic-aur', gitlabProjectId: '42' });

    // Seed through the shared fixture path (seedEntrySchema + seedElfAnalyses),
    // carrying the version-node data alongside the soname/symbol fields.
    await seedElfAnalyses(dataSource, [
      // onnxruntime 1.28.0 defined VERS_1.28.0; 1.29.0 re-versioned to VERS_1.29.0.
      {
        pkgType: ARCH_PKG_TYPE,
        pkgname: 'onnxruntime',
        version: '1.28.0-1',
        files: ['usr/lib/libonnxruntime.so.1'],
        neededSonames: ['libc.so.6'],
        providedSonames: ['libonnxruntime.so.1'],
        providedVersionNodes: { 'libonnxruntime.so.1': ['VERS_1.28.0'] },
      },
      {
        pkgType: ARCH_PKG_TYPE,
        pkgname: 'onnxruntime',
        version: '1.29.0-1',
        files: ['usr/lib/libonnxruntime.so.1'],
        neededSonames: ['libc.so.6'],
        providedSonames: ['libonnxruntime.so.1'],
        providedVersionNodes: { 'libonnxruntime.so.1': ['VERS_1.29.0'] },
      },
      // obs-backgroundremoval was built against 1.28.0 and needs VERS_1.28.0.
      {
        pkgType: CHAOTIC_PKG_TYPE,
        pkgname: 'obs-backgroundremoval',
        repo: 'chaotic-aur',
        version: '0.4.0-1',
        files: ['usr/lib/obs-plugins/obs-backgroundremoval.so'],
        neededSonames: ['libonnxruntime.so.1', 'libc.so.6'],
        neededVersionNodes: { 'libonnxruntime.so.1': ['VERS_1.28.0'] },
      },
    ]);

    // The trigger needs onnxruntime's version history, which the seed schema
    // does not express; set it so the changed-set blames onnxruntime.
    await dataSource.query(
      `UPDATE archlinux_package SET "version" = $1, "pkgrel" = $2, "previousVersion" = $3 WHERE "pkgname" = $4`,
      ['1.29.0', 1, '1.28.0-1', 'onnxruntime'],
    );
    // getOrCreatePackage seeds no version/pkgrel; the bump needs them.
    await dataSource.query(`UPDATE package SET "version" = $1, "pkgrel" = $2 WHERE "pkgname" = $3`, [
      '0.4.0',
      1,
      'obs-backgroundremoval',
    ]);

    const onnx = (await dataSource.query(`SELECT id FROM archlinux_package WHERE "pkgname" = $1`, ['onnxruntime'])) as {
      id: number;
    }[];
    const obs = (await dataSource.query(`SELECT id FROM package WHERE "pkgname" = $1`, ['obs-backgroundremoval'])) as {
      id: number;
    }[];
    const onnxId = onnx[0].id;
    const obsId = obs[0].id;

    const reader = fakeReader({ 'obs-backgroundremoval/.CI/config': 'CI_REBUILD_TRIGGERS=obs-studio\n' });
    const commitBumps = vi.fn().mockResolvedValue(undefined);
    const repoManager = makeOrchestrator({ writer: { commitBumps }, reader, signalScanEnabled: true });
    const changed = await dataSource.getRepository(ArchlinuxPackage).find();
    repoManager.pendingChanges = new Map([[repo.id, changed]]);

    const result = await repoManager.startRun(repo);

    expect(result.bumped.map((entry) => entry.pkg.pkgname)).toContain('obs-backgroundremoval');
    expect(commitBumps).toHaveBeenCalledTimes(1);
    const [repoArg, actions] = commitBumps.mock.calls[0];
    expect(repoArg.gitlabProjectId).toBe('42');
    expect(actions).toHaveLength(1);
    expect(actions[0].pkgname).toBe('obs-backgroundremoval');
    expect(actions[0].bumpType).toBe(BumpType.BROKEN_DEPS);

    const bumps = await dataSource.getRepository(PackageBump).find({ relations: { pkg: true } });
    const bump = bumps.find((b) => b.pkg?.id === obsId);
    expect(bump).toBeDefined();
    expect(bump!.bumpType).toBe(BumpType.BROKEN_DEPS);
    expect(bump!.trigger).toBe(onnxId);
    expect(bump!.triggerFrom).toBe(TriggerType.ARCH);
  });

  describe('startRun after an Arch change', () => {
    const CHANGED_AT = new Date('2026-12-22T11:00:00Z');
    const BUMPED_AT = new Date('2026-12-22T11:06:00Z');
    const SCANNED_AT = new Date('2026-12-22T11:10:00Z');
    const BROKEN_LATER = new Date('2026-12-22T12:00:00Z');
    const OLD_SONAME = 'libHSsyb-0.7.4-6GzGX-ghc9.6.7.so';
    const NEW_SONAME = 'libHSsyb-0.7.4-COKSG-ghc9.6.7.so';
    const REASON = `missing soname ${OLD_SONAME}`;
    const PRIVATE_NODES = { 'libQt6Core.so.6': ['Qt_6_PRIVATE_API'] };

    const haskellBreak = {
      previous: { providedSonames: [OLD_SONAME] },
      current: { providedSonames: [NEW_SONAME] },
      consumer: { neededSonames: [OLD_SONAME] },
    };

    async function bumpedAfter(scenario: {
      previous: object;
      current: object;
      consumer: object;
      isPending: boolean;
      brokenSince?: Date;
      earlierBumps?: number;
    }): Promise<string[]> {
      const repo = await e2e.seedRepo({ name: 'chaotic-aur', gitlabProjectId: '42' });
      const library = { pkgType: ARCH_PKG_TYPE, pkgname: 'library' };
      await seedElfAnalyses(dataSource, [
        { ...library, version: '1.0-1', ...scenario.previous },
        { ...library, version: '1.0-2', ...scenario.current },
        { pkgType: CHAOTIC_PKG_TYPE, pkgname: 'consumer', repo: repo.name, version: '2.0-1', ...scenario.consumer },
      ]);

      const archPackages = dataSource.getRepository(ArchlinuxPackage);
      const release = { version: '1.0', pkgrel: 2, previousVersion: '1.0-1', lastUpdated: CHANGED_AT };
      await archPackages.update({ pkgname: 'library' }, release);
      const owner = await archPackages.findOneByOrFail({ pkgname: 'library' });

      const packages = dataSource.getRepository(Package);
      await packages.update({ pkgname: 'consumer' }, { version: '2.0', pkgrel: 1, isActive: true });
      const consumer = await packages.findOneByOrFail({ pkgname: 'consumer' });
      await dataSource.getRepository(PackageElfAnalysis).update(
        { pkgType: CHAOTIC_PKG_TYPE, pkgId: consumer.id },
        {
          scannedAt: SCANNED_AT,
          broken: scenario.brokenSince !== undefined,
          brokenSince: scenario.brokenSince ?? null,
          brokenReasons: scenario.brokenSince ? [REASON] : [],
        },
      );
      const earlierBump = {
        bumpType: BumpType.BROKEN_DEPS,
        pkg: { id: consumer.id },
        trigger: owner.id,
        triggerFrom: TriggerType.ARCH,
        details: [REASON],
        timestamp: BUMPED_AT,
      };
      await dataSource
        .getRepository(PackageBump)
        .insert(Array.from({ length: scenario.earlierBumps ?? 0 }, () => ({ ...earlierBump })));

      const repoManager = makeOrchestrator({
        writer: { commitBumps: vi.fn().mockResolvedValue(undefined) },
        reader: fakeReader({ 'consumer/.CI/config': '' }),
        signalScanEnabled: true,
      });
      repoManager.pendingChanges = new Map([[repo.id, scenario.isPending ? [owner] : []]]);
      const { bumped } = await repoManager.startRun(repo);

      return bumped.map(({ pkg }) => pkg.pkgname);
    }

    it('bumps a package that was scanned after the change and links the old soname', async () => {
      expect(await bumpedAfter({ ...haskellBreak, isPending: true, brokenSince: SCANNED_AT })).toEqual(['consumer']);
    });

    it('bumps a missed break without a pending change', async () => {
      expect(await bumpedAfter({ ...haskellBreak, isPending: false, brokenSince: BROKEN_LATER })).toEqual(['consumer']);
    });

    it('does not bump a private API user that was built after the change', async () => {
      const qt = { providedSonames: ['libQt6Core.so.6'], providedVersionNodes: PRIVATE_NODES };
      const consumer = { neededSonames: ['libQt6Core.so.6'], neededVersionNodes: PRIVATE_NODES };

      expect(await bumpedAfter({ previous: qt, current: qt, consumer, isPending: true })).toEqual([]);
    });

    it.each([
      { earlierBumps: 0, expected: [] },
      { earlierBumps: 1, expected: ['consumer'] },
      { earlierBumps: 2, expected: [] },
    ])('retries a package broken as built once ($earlierBumps earlier bumps)', async ({ earlierBumps, expected }) => {
      const scenario = { ...haskellBreak, isPending: false, brokenSince: SCANNED_AT, earlierBumps };

      expect(await bumpedAfter(scenario)).toEqual(expected);
    });
  });
});
