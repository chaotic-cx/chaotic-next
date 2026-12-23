import { Package, Repo } from '../builder/builder.entity';
import { BuilderModule } from '../builder/builder.module';
import repoManagerConfig from '../config/repo-manager.config';
import { ArchMirrorService } from './arch-mirror.service';
import { BumpService } from './bump';
import { ChaoticIndexService } from './chaotic-index.service';
import { RepoManagerController } from './repo-manager.controller';
import { ArchlinuxPackage, ArchPendingChange, PackageBump, PackageElfAnalysis } from './repo-manager.entity';
import { RepoManagerService } from './repo-manager.service';
import { GitlabRepoReaderFactory, GitlabRepoWriter, REPO_READER_FACTORY, REPO_WRITER } from './repo-rw';
import { SignalComputeClient } from './compute/signal-compute.client';
import { RebuildTriggerService, SignalScanService } from './scan';
import { HttpModule } from '@nestjs/axios';
import { forwardRef, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';

@Module({
  controllers: [RepoManagerController],
  exports: [TypeOrmModule, RepoManagerService, SignalScanService],
  imports: [
    forwardRef(() => BuilderModule),
    ConfigModule.forFeature(repoManagerConfig),
    HttpModule,
    TypeOrmModule.forFeature([ArchlinuxPackage, ArchPendingChange, PackageBump, PackageElfAnalysis, Package, Repo]),
  ],
  providers: [
    RepoManagerService,
    SignalScanService,
    ArchMirrorService,
    ChaoticIndexService,
    RebuildTriggerService,
    SignalComputeClient,
    BumpService,
    { provide: REPO_WRITER, useClass: GitlabRepoWriter },
    { provide: REPO_READER_FACTORY, useClass: GitlabRepoReaderFactory },
  ],
})
export class RepoManagerModule {}
