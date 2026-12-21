export type NightShiftConfig = {
  targetRepoPath: string;
  sonarHostUrl: string;
  sonarToken?: string;
  sonarProjectKey?: string;
  maxFilesPerFix: number;
  maxDiffLines: number;
  maxFixRetries: number;
  maxTasksPerCycle: number;
  cycleIntervalMs: number;
  shiftDurationHours: number;
  targetGithubRepo?: string;
  enablePrCreation?: boolean;
  tirionBin?: string;
  tirionTimeoutSeconds?: number;
  tirionSettingsPath?: string;
  discordWebhookUrl?: string;
  slackWebhookUrl?: string;
  omegaModel?: string;
};

export type FindingSource = "sonarqube" | "npm-audit" | "local-test";

export type Finding = {
  id: string;
  source: FindingSource;
  kind: string;
  severity: "INFO" | "MINOR" | "MAJOR" | "CRITICAL" | "BLOCKER" | "HIGH" | "MEDIUM" | "LOW";
  rule: string;
  filePath: string;
  line?: number;
  message: string;
  effort: number; // minutes or score
};

export type TriageDecision = {
  finding: Finding;
  safe: boolean;
  score: number;
  reason: string;
  plan?: string;
};

export type FixAttemptResult = {
  ok: boolean;
  sessionId?: string;
  outcome: string;
  exitCode: number;
  durationMs: number;
  inputTokens: number;
  outputTokens: number;
  estimatedUsdMicros: number;
  summary: string;
  error?: string;
};

export type VerificationResult = {
  success: boolean;
  sonarGatePassed: boolean;
  sonarGateStatus?: string;
  testPassed: boolean;
  prUrl?: string;
  details: string;
};

export type TaskOutcomeStatus =
  | "pr_opened"
  | "local_committed"
  | "skipped"
  | "failed"
  | "rolled_back";

export type TaskOutcome = {
  status: TaskOutcomeStatus;
  branch: string;
  prUrl?: string;
  sonarGateBefore?: string;
  sonarGateAfter?: string;
  fix?: FixAttemptResult;
  verification?: VerificationResult;
  reason: string;
};

export type RunCheckpoint = {
  runId: string;
  cycleId: string;
  startedAt: string;
  updatedAt: string;
  completedTaskKeys: string[];
  currentTaskKey?: string;
  currentStep: string;
  outcomes: Record<string, TaskOutcome>;
};

export type ShiftEvent = {
  timestamp: string;
  pid: number;
  cycleId: string;
  step: string;
  message: string;
  metadata?: Record<string, unknown>;
};
