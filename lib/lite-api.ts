/**
 * Supported, versioned reusable module surface for `loom-lite` (`package.json` export `"./lite-api"`).
 *
 * Strictly zero runtime coupling to `trial.ts`, `stack.ts`, `submit.ts`, `scout.ts`, `leads.ts`, `ranker.ts`,
 * `autorelease.ts`, `spread.ts`, `supervise.ts`, or `orchestrator.ts` (enforced by `test/lite-api.test.ts`).
 */

import * as path from "node:path";
import { HARNESS_ROOT } from "./config.ts";

export const LITE_API_VERSION = 1;
export const BOX_WORKER_SCRIPT = path.join(HARNESS_ROOT, "scripts", "box-worker.py");
export const GPU_RUNNER_SCRIPT = path.join(HARNESS_ROOT, "scripts", "gpu-runner.mjs");

// 1. Stats & measurement
export { comparePaired, higherIsBetter, type PairedComparison, type PairedVerdict } from "./stats.ts";
export {
  confirmCheck,
  decide,
  fmtPct,
  focusMeasureCfg,
  largestGainPct,
  meanMetrics,
  outlierRounds,
  progressTracker,
  runRounds,
  type Decided,
  type PerfResult,
  type Round,
} from "./measure.ts";
export { deviceKey, floorsFrom, readCalibration, writeCalibration, type Calibration, type MetricCalibration } from "./calibrate.ts";
export { changedKernels, guardScenario } from "./kernelscope.ts";

// 2. Guards & static checks
export { formatGuards, guardCosts, runGuards, type GuardResult } from "./guards.ts";
export { hashDir, precheckCandidate, runServeCheck, type PrecheckOpts, type PrecheckResult, type PrecheckStage } from "./precheck.ts";
export { lintPackage, newFindings, DEFAULT_EXACT_KERNELS } from "./lint.ts";
export { lintConcurrentIr, lintConcurrentPackage, type ConcHazard, type ConcHazardKind, type ConcLintResult } from "./conclint.ts";
export { ALL_DETERMINISM_ARMS, DEFAULT_DETERMINISM_CONFIG, diffTouchesConcurrent, runDeterminismSuite, type DeterminismArm, type DeterminismArmResult, type DeterminismConfig, type DeterminismSuiteResult } from "./determinism.ts";
export { canaryDue, readCanary, runCanaries, type CanaryCaseResult, type CanaryReport } from "./canary.ts";
export { checkMachineHealth, healthProbeScript, parseHealthSnapshot, probeMachineHealth, type ForeignGpuProc, type HealthThresholds, type HealthVerdict, type MachineHealthSnapshot } from "./boxhealth.ts";
export { GPU_METRICS_V3_0_SIZE, judgePowerSession, parseGpuMetricsV30, unwrapDramU16Series, type GpuMetricsV30, type PowerSessionSummary, type ThrottleResidency } from "./gpumetrics.ts";
export { clearFaultLatch, faultLatchPath, findDStateGpuProcs, parseProcStat, readFaultLatch, stageTimeoutMs, writeFaultLatch, type DStateGpuProc, type GpuFaultLatch, type TrialStageName } from "./gpuhang.ts";
export { buildHeadlessMcpArgs, discoverRocprofStudio, parseWaitDependencyReport, type RocprofStudioInstall, type WaitDependencySummary } from "./rocprofgui.ts";
export { diagnoseTrialSignals, type DiagSeverity, type KernelDeltaSignal, type MicroDiagFinding, type ProfileDispatchShare, type TrialDiagnosticSignals } from "./microdiag.ts";
export { BOUNDARY_TOKEN_COUNTS, DEFAULT_BOUNDARY_CASES, REQUIRED_BOUNDARY_CATEGORIES, validateBoundaryCoverage, type BoundaryCategory, type BoundaryCoverageVerdict, type BoundaryRunResult, type BoundaryShapeCase } from "./boundaryshapes.ts";
export { REGISTRY_FILE, SEED_ESCAPED_BUGS, formatEscapedBugs, readEscapedBugs, recordEscapedBug, registryPath, seedEscapedBugs, writeEscapedBugs, type BugClass, type EscapedBug } from "./escapedbugs.ts";
export { checkBudgets, diffResources, parseCompileReport } from "./kernels.ts";
export { analyzeProfile, diagnose, formatAnalysis, formatTimeline, kernelShifts, loadFamilies, parseTimeline, profileRuns, readRoofline, sideEffects } from "./profile.ts";

// 3. Promotion batching
export {
  DEFAULT_VERIFY_ON_PROMOTION,
  bisectProvisionalBatch,
  promotionBatchDue,
  releaseGateError,
  selectTrialGuards,
  shouldDeferGate,
  type BisectOutcome,
  type PromotionState,
  type ProvisionalKeep,
  type VerifyOnPromotionConfig,
} from "./promotion.ts";

// 4. GPU locks, fleet runner & auto-feed
export {
  PRIORITIES,
  acquire,
  agedWaiter,
  formatGpuLocks,
  gpuRunCommand,
  gpuStatus,
  inheritedLock,
  release,
  tryAcquire,
  type GpuHolder,
  type GpuRequest,
  type Priority,
} from "./gpulock.ts";
export { lockRootFor, markerOwner, registerLockRoot, workspaceTag } from "./lockroot.ts";
export {
  enabledGpus,
  fleetEligible,
  formatQueueDepth,
  loadWorkspaceViews,
  pickNextAcrossWorkspaces,
  queueDepthPerGpu,
  type FleetPick,
  type GpuBacklog,
  type WorkspaceQueueView,
} from "./fleetrunner.ts";
export { knownKitKnobs, pickAutoFeed, type AutoFeedCandidate, type AutoFeedConfig, type AutoFeedKind } from "./autofeed.ts";
export { eligible, idleMachines, markIdle, clearIdle, idlePeers, placementError, shouldYield, whoTakes } from "./runnerfair.ts";

// 5. Detached box async trials & box helpers
export {
  cancelBatch,
  ingestBatch,
  launchBatch,
  listBatchRecords,
  pollBatch,
  readBatchRecord,
  samplesToRounds,
  stageBatch,
  type AsyncBatchManifest,
  type AsyncBatchRecord,
  type AsyncGuardSpec,
  type AsyncTrialManifest,
  type IngestedTrialVerdict,
  type RawSample,
} from "./boxasync.ts";
export {
  BOX_BANNER,
  boxConfig,
  boxHeld,
  boxProbe,
  clearRemoteTag,
  cpuLock,
  cpuLockHolder,
  findBox,
  holdBox,
  mapPaths,
  reapRemoteTagsForJob,
  recordRemoteTag,
  releaseBox,
  remoteExecScript,
  stripBoxNoise,
  waitCpuQuiet,
  type RemoteTagRecord,
} from "./box.ts";

// 6. Ledger, closed doors, state, queue & events
export { Ledger, UNMEASURED, comparable, type LedgerEntry } from "./ledger.ts";
export { closedDoorsForQueueItem, findPriorAttempts, formatPriorAttempts, recordTrialClosedDoor } from "./closeddoors.ts";
export { budgetLeftMin, clearTrialActivity, readState, setMeasuring, updateState, type HarnessState, type PendingApproval } from "./state.ts";
export { enqueue, finish, inFlight, liveInFlight, liveRunning, queued, recoverStale, requeueRunning, running, takeNext, takeResults, type QueueItem } from "./queue.ts";
export { emitEvent, readEvents, type EventType, type LoomEvent } from "./events.ts";

// 7. Idea sources & pacing
export {
  algorithmicChecklist,
  configuredSiblings,
  formatAlgorithmicChecklist,
  formatSiblingLedger,
  siblingKeepsSince,
  type AlgorithmicLever,
  type SiblingKeep,
} from "./siblings.ts";
export { PollWatch, eventDrivenWaitNotice, isPollingCall } from "./polling.ts";

// 8. Process safety, memcap, git, gpu, pause & jobs
export {
  DEFAULT_MEMORY_MAX,
  DEFAULT_OOM_SCORE_ADJ,
  formatMemoryMax,
  hasSystemdRun,
  scopedShellLine,
  shouldAutoCapExec,
  wrapMemoryCap,
  type WrapCapOpts,
  type WrappedCommand,
} from "./memcap.ts";
export { REAP_SH, TAG_VAR, carriesTag, killTagged, newTag, tagValue, taggedPids } from "./proctag.ts";
export { defaultRunner, lastJson, refusedUnderTest, tailText, type RunOpts, type RunResult, type Runner } from "./exec.ts";
export { applyVenvToProcess, commandEnv, localEnv, shell, stopPid } from "./platform.ts";
export { Git } from "./git.ts";
export { RUN_MARKER, listProcs, markedPids, ourNewGpuProcs, preflight, systemProbe, waitCool, type Probe, type Proc } from "./gpu.ts";
export { holdsWork, pauseRun, pausedText, readPause, resumeRun, runnerJobs, runnersToStart, startRunners } from "./pause.ts";
export { JobStore, type JobMeta, type JobState, type JobStatus } from "./jobs.ts";

// 9. Config & env merge
export {
  HARNESS_ROOT,
  REMOTE_PROGRAMS,
  fillTemplate,
  loadConfig,
  resolveConfig,
  type ApprovedTrade,
  type BoxConfig,
  type CommandTemplates,
  type GuardRegime,
  type LoomConfig,
} from "./config.ts";
export { applyEnvDiff, championEnv, formatEnvDiff, mergeEnv, type EnvDiff } from "./envmerge.ts";
