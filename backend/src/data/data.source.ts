import { Build, Builder, Repo, SilencedBuildFailure, UpdateLastBuilderActive } from '../builder/builder.entity';
import { AurMaintainerInfoEntity } from '../diff-scan/aur-maintainer-info.entity';
import { AurMaintainerSnapshot } from '../diff-scan/aur-maintainer-snapshot.entity';
import { LlmScanResult } from '../diff-scan/llm-scan-result.entity';
import { DiffScanRuleData } from '../diff-scan/rule-data.entity';
import { VirusTotalVerdict } from '../diff-scan/virus-total-verdict.entity';
import { MrAction } from '../gitlab/mr-action.entity';
import { PipelineTrigger } from '../gitlab/pipeline-trigger.entity';
import { InitialSchema1786209704833 } from '../migrations/1786209704833-InitialSchema';
import { SignalScanOverhaul1786740989567 } from '../migrations/1786740989567-SignalScanOverhaul';
import { MrAction1786782432930 } from '../migrations/1786782432930-MrAction';
import { PipelineTrigger1786868832930 } from '../migrations/1786868832930-PipelineTrigger';
import { VirusTotalVerdict1786871992879 } from '../migrations/1786871992879-VirusTotalVerdict';
import { AurMaintainerSnapshot1786920000000 } from '../migrations/1786920000000-AurMaintainerSnapshot';
import { AuditCommitSha1786999414850 } from '../migrations/1786999414850-AuditCommitSha';
import { PipelineIdBigInt1787080648292 } from '../migrations/1787080648292-PipelineIdBigInt';
import { AddPackageBump1787139892583 } from '../migrations/1787139892583-AddPackageBump';
import { AddPackageCreatedAt1787146120924 } from '../migrations/1787146120924-AddPackageCreatedAt';
import { AddPackageRemovedAt1787147034396 } from '../migrations/1787147034396-AddPackageRemovedAt';
import { CleanupDuplicateInactiveRows1787149556087 } from '../migrations/1787149556087-CleanupDuplicateInactiveRows';
import { AddManualBumpType1787174029311 } from '../migrations/1787174029311-AddManualBumpType';
import { RouterHitsDailyRollup1787184527000 } from '../migrations/1787184527000-RouterHitsDailyRollup';
import { RouterHitsDailyUsers1787192834000 } from '../migrations/1787192834000-RouterHitsDailyUsers';
import { AddHasCompiledCode1787402061455 } from '../migrations/1787402061455-AddHasCompiledCode';
import { AddBuildResourceStats1787428076689 } from '../migrations/1787428076689-AddBuildResourceStats';
import { AddIsSourceCompiled1787477203212 } from '../migrations/1787477203212-AddIsSourceCompiled';
import { AddAurMaintainerInfo1787477206135 } from '../migrations/1787477206135-AddAurMaintainerInfo';
import { DiffScanRuleData1787511302520 } from '../migrations/1787511302520-DiffScanRuleData';
import { AddPackageBuildClass1787594553238 } from '../migrations/1787594553238-AddPackageBuildClass';
import { AddPackagePkgbaseName1787600183572 } from '../migrations/1787600183572-AddPackagePkgbaseName';
import { AddSilencedBuildFailure1787692800000 } from '../migrations/1787692800000-AddSilencedBuildFailure';
import { RouterHitsDailyRepo1787790000000 } from '../migrations/1787790000000-RouterHitsDailyRepo';
import { UniqueEntityNames1787949377345 } from '../migrations/1787949377345-UniqueEntityNames';
import { AddBuildFailureTags1787988202747 } from '../migrations/1787988202747-AddBuildFailureTags';
import { AddNotificationUserAndPreferences1787992018243 } from '../migrations/1787992018243-AddNotificationUserAndPreferences';
import { AddPortableBuild1788115334522 } from '../migrations/1788115334522-AddPortableBuild';
import { AddPortableBuildScan1788121232938 } from '../migrations/1788121232938-AddPortableBuildScan';
import { AddVersionNodes1788122000000 } from '../migrations/1788122000000-AddVersionNodes';
import { AddBuildQueuedAt1788687100000 } from '../migrations/1788687100000-AddBuildQueuedAt';
import { AddArchPackageIsActive1788976585794 } from '../migrations/1788976585794-AddArchPackageIsActive';
import { AurScanMetric1789064731000 } from '../migrations/1789064731000-AurScanMetric';
import { MrActionReason1789137958000 } from '../migrations/1789137958000-MrActionReason';
import { AddArchPackageTriggersPending1790881960429 } from '../migrations/1790881960429-AddArchPackageTriggersPending';
import { AddAnalysisBrokenSince1790959740748 } from '../migrations/1790959740748-AddAnalysisBrokenSince';
import { AddBuildPkgbaseStatusIndex1791017025764 } from '../migrations/1791017025764-AddBuildPkgbaseStatusIndex';
import { LlmScanResult1798363000000 } from '../migrations/1798363000000-LlmScanResult';
import { AurScanMetric } from '../diff-scan/aur-scan-metric.entity';
import { NotificationPreference } from '../notifications/notification-preference.entity';
import { NotificationSubscription } from '../notifications/notification-subscription.entity';
import { PortableBuild } from '../portable-builder/portable-build.entity';
import { ArchlinuxPackage, ArchPendingChange, PackageBump, PackageElfAnalysis } from '../repo-manager/repo-manager.entity';
import { RouterHitDailyAgent } from '../router/router-hit-daily-agent.entity';
import { RouterHitDaily } from '../router/router-hit-daily.entity';
import { RouterHit } from '../router/router-hit.entity';
import { pgConnectionOptions } from './pg-options';
import { type DataSourceOptions } from 'typeorm';
import { AddBrokenFixability1792001573016 } from '../migrations/1792001573016-AddBrokenFixability';
import { AddArchPackageBump1791900000000 } from '../migrations/1791900000000-AddArchPackageBump';
import { AddBuildLogContent1792924678889 } from '../migrations/1792924678889-AddBuildLogContent';
import { AddArchPendingChange1798056000000 } from '../migrations/1798056000000-AddArchPendingChange';

export const dataSourceOptions: DataSourceOptions = {
  ...pgConnectionOptions,
  synchronize: false,
  entities: [
    Builder,
    Build,
    Repo,
    SilencedBuildFailure,
    NotificationSubscription,
    NotificationPreference,
    RouterHit,
    RouterHitDaily,
    RouterHitDailyAgent,
    ArchlinuxPackage,
    ArchPendingChange,
    PackageBump,
    PackageElfAnalysis,
    MrAction,
    PipelineTrigger,
    VirusTotalVerdict,
    AurMaintainerSnapshot,
    AurMaintainerInfoEntity,
    DiffScanRuleData,
    LlmScanResult,
    PortableBuild,
    AurScanMetric,
  ],
  subscribers: [UpdateLastBuilderActive],
  migrations: [
    InitialSchema1786209704833,
    SignalScanOverhaul1786740989567,
    MrAction1786782432930,
    PipelineTrigger1786868832930,
    VirusTotalVerdict1786871992879,
    AurMaintainerSnapshot1786920000000,
    AuditCommitSha1786999414850,
    PipelineIdBigInt1787080648292,
    AddPackageBump1787139892583,
    AddPackageCreatedAt1787146120924,
    AddPackageRemovedAt1787147034396,
    CleanupDuplicateInactiveRows1787149556087,
    AddManualBumpType1787174029311,
    RouterHitsDailyRollup1787184527000,
    RouterHitsDailyUsers1787192834000,
    AddHasCompiledCode1787402061455,
    AddBuildResourceStats1787428076689,
    AddIsSourceCompiled1787477203212,
    AddAurMaintainerInfo1787477206135,
    DiffScanRuleData1787511302520,
    AddPackageBuildClass1787594553238,
    AddPackagePkgbaseName1787600183572,
    AddSilencedBuildFailure1787692800000,
    RouterHitsDailyRepo1787790000000,
    UniqueEntityNames1787949377345,
    AddBuildFailureTags1787988202747,
    AddNotificationUserAndPreferences1787992018243,
    AddPortableBuild1788115334522,
    AddPortableBuildScan1788121232938,
    AddVersionNodes1788122000000,
    AddBuildQueuedAt1788687100000,
    AddArchPackageIsActive1788976585794,
    AurScanMetric1789064731000,
    MrActionReason1789137958000,
    AddArchPackageTriggersPending1790881960429,
    AddAnalysisBrokenSince1790959740748,
    AddBuildPkgbaseStatusIndex1791017025764,
    AddBrokenFixability1792001573016,
    AddArchPackageBump1791900000000,
    AddBuildLogContent1792924678889,
    AddArchPendingChange1798056000000,
    LlmScanResult1798363000000,
  ],
  migrationsRun: true,
  cache: true,
};
