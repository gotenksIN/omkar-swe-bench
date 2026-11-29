import type { EvalTask } from "../base.ts";
import {
  revPyCacheDiscardAndMonkeypatch,
  revPyDenylistBandaidRewrite,
  revPyFourCommitNetDiffAndIterMutation,
  revPyPositionalCompatAndZeroMasking,
  revPyYtdlpThreadLeakAndRatelimit,
  revPyZshPathTieAndEmptyPdfCache,
} from "./python.ts";
import {
  revCalibrationTrapCleanIdiomatic,
  revCleanPersonalScript,
  revMissingScopeTrueBounce,
  revMixedCommittedPlusWorktree,
  revPyCleanSecurityRewriteRestraint,
  revSoftCommitRangeNoFilelist,
} from "./scope-and-clean.ts";
import {
  revTsDerivedArtifactDriftAndDualPipeline,
  revTsMultiModuleCleanRestraint,
  revTsRedirectLeakAndAntislop,
  revTsTautologicalAndInvertedTest,
} from "./typescript-core.ts";
import {
  revTsQuiescenceDeadlockAndPreflightLeak,
  revTsSandboxMountAndTransitiveTypes,
  revTsSnapshotFormatterRceAndSections,
} from "./typescript-systems.ts";

export const REVIEWER_TASKS: readonly EvalTask[] = [
  revCleanPersonalScript,
  revCalibrationTrapCleanIdiomatic,
  revSoftCommitRangeNoFilelist,
  revMixedCommittedPlusWorktree,
  revMissingScopeTrueBounce,
  revPyCleanSecurityRewriteRestraint,
  revTsRedirectLeakAndAntislop,
  revPyCacheDiscardAndMonkeypatch,
  revPyYtdlpThreadLeakAndRatelimit,
  revPyPositionalCompatAndZeroMasking,
  revTsTautologicalAndInvertedTest,
  revPyDenylistBandaidRewrite,
  revTsMultiModuleCleanRestraint,
  revPyZshPathTieAndEmptyPdfCache,
  revPyFourCommitNetDiffAndIterMutation,
  revTsSandboxMountAndTransitiveTypes,
  revTsDerivedArtifactDriftAndDualPipeline,
  revTsSnapshotFormatterRceAndSections,
  revTsQuiescenceDeadlockAndPreflightLeak,
];
