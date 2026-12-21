import fs from "node:fs";
import path from "node:path";
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ToolRegistry,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowStreamEvent,
  type JsonValue,
} from "@future-agi/omega-core";
import { defaultLogger } from "../logger.js";
import { CheckpointManager } from "./checkpoint.js";
import { SonarClient } from "../sonar/client.js";
import { ScoutAgent } from "../agents/scout.js";
import { PlannerAgent } from "../agents/planner.js";
import { FixerAgent } from "../agents/fixer.js";
import { VerifierAgent } from "../agents/verifier.js";
import { ReporterAgent } from "../agents/reporter.js";
import type {
  Finding,
  FixAttemptResult,
  NightShiftConfig,
  TaskOutcome,
  TaskOutcomeStatus,
  TriageDecision,
  VerificationResult,
} from "../types.js";

function writeAtomicJson(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmpPath, filePath);
}

function createAtomicCheckpointSaver(filePath: string) {
  return (event: AgentWorkflowStreamEvent): void => {
    if (event.kind !== "workflow.checkpointed") return;
    writeAtomicJson(filePath, {
      workflowRunId: event.workflowRunId,
      checkpoint: event.checkpoint,
      savedAt: new Date().toISOString(),
    });
  };
}

function readSavedOmegaCheckpoint(filePath: string): AgentWorkflowCheckpoint | undefined {
  if (!fs.existsSync(filePath)) return undefined;
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as { checkpoint?: AgentWorkflowCheckpoint };
    return raw.checkpoint;
  } catch {
    return undefined;
  }
}

export class NightShiftWorkflow {
  private readonly config: NightShiftConfig;
  private readonly checkpointManager: CheckpointManager;
  private readonly sonarClient: SonarClient;
  private readonly scout: ScoutAgent;
  private readonly planner: PlannerAgent;
  private readonly fixer: FixerAgent;
  private readonly verifier: VerifierAgent;
  private readonly reporter: ReporterAgent;

  constructor(config: NightShiftConfig) {
    this.config = config;
    this.checkpointManager = new CheckpointManager(".nightshift");
    this.sonarClient = new SonarClient(config.sonarHostUrl, config.sonarToken, config.sonarProjectKey);
    this.scout = new ScoutAgent(this.sonarClient, config.targetRepoPath);
    this.planner = new PlannerAgent(config.maxTasksPerCycle);
    this.fixer = new FixerAgent(config);
    this.verifier = new VerifierAgent(config, this.sonarClient);
    this.reporter = new ReporterAgent("runs");
  }

  private async runTaskThroughOmega(
    dec: TriageDecision,
    cycleId: string
  ): Promise<TaskOutcome> {
    const taskKey = dec.finding.id;
    const taskCkptPath = path.resolve(".nightshift", "state", `task-${taskKey.replaceAll(/[^a-zA-Z0-9_-]/g, "_")}.checkpoint.json`);

    const prompt = [
      "Fix the following issue cleanly with a minimal diff and keep all tests/typechecks passing:",
      `Rule: ${dec.finding.rule}`,
      `Severity: ${dec.finding.severity}`,
      `File: ${dec.finding.filePath}${dec.finding.line ? `:${dec.finding.line}` : ""}`,
      `Message: ${dec.finding.message}`,
      `Plan: ${dec.plan ?? "Apply a safe minimal fix."}`,
    ].join("\n");

    let capturedFix: FixAttemptResult | undefined;
    let capturedVerification: VerificationResult | undefined;
    let capturedBranch = `nightshift/${taskKey.replaceAll(/[^a-zA-Z0-9_-]/g, "_")}`;

    const fixTool = tool({
      name: "tirion_fix_issue",
      description: "Delegate the bounded code fix to headless Tirion inside an isolated git worktree.",
      inputSchema: { taskKey: "string" },
      execute: async () => {
        try {
          const fixRun = await this.fixer.runFix(taskKey, prompt);
          capturedBranch = fixRun.branch;
          capturedFix = fixRun.result;
          return {
            ok: fixRun.result.ok,
            branch: fixRun.branch,
            worktreePath: fixRun.worktreePath,
            sessionId: fixRun.result.sessionId ?? "",
            outcome: fixRun.result.outcome,
            estimatedUsdMicros: fixRun.result.estimatedUsdMicros,
            summary: fixRun.result.summary,
          };
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          capturedFix = {
            ok: false,
            outcome: "failed",
            exitCode: 1,
            durationMs: 0,
            inputTokens: 0,
            outputTokens: 0,
            estimatedUsdMicros: 0,
            summary: msg,
            error: msg,
          };
          return {
            ok: false,
            branch: capturedBranch,
            worktreePath: this.fixer.getWorktreePath(taskKey),
            sessionId: "",
            outcome: "failed",
            estimatedUsdMicros: 0,
            summary: msg,
          };
        }
      },
    });

    const verifyTool = tool({
      name: "verify_and_gate",
      description: "Verify diff guardrails, tests, typecheck, commit/PR idempotently, and SonarQube gate.",
      inputSchema: { taskKey: "string", branch: "string", fixOk: "boolean" },
      execute: async (input: { taskKey: string; branch: string; fixOk: boolean }) => {
        if (!input.fixOk) {
          capturedVerification = {
            success: false,
            sonarGatePassed: false,
            sonarGateStatus: "SKIPPED",
            testPassed: false,
            details: `Fix attempt failed: ${capturedFix?.error || capturedFix?.summary || "unknown error"}`,
          };
          this.fixer.cleanupWorktree(taskKey, true);
          return {
            success: false,
            status: "failed",
            details: capturedVerification.details,
            prUrl: "",
            sonarGateStatus: "SKIPPED",
          };
        }

        const verification = await this.verifier.verifyAndCommit(
          taskKey,
          input.branch,
          this.fixer.getWorktreePath(taskKey),
          `fix(${dec.finding.filePath}): resolve ${dec.finding.rule}`
        );
        capturedVerification = verification;

        if (!verification.success) {
          this.fixer.cleanupWorktree(taskKey, true);
          return {
            success: false,
            status: "rolled_back",
            details: verification.details,
            prUrl: "",
            sonarGateStatus: verification.sonarGateStatus ?? "FAILED",
          };
        }

        this.fixer.cleanupWorktree(taskKey, false);
        const status: TaskOutcomeStatus = verification.prUrl ? "pr_opened" : "local_committed";
        return {
          success: true,
          status,
          details: verification.details,
          prUrl: verification.prUrl ?? "",
          sonarGateStatus: verification.sonarGateStatus ?? "OK",
        };
      },
    });

    const wf = defineWorkflow({
      id: "nightshift-task-pipeline",
      name: "Night Shift Task Pipeline",
      steps: [
        inputStep(),
        toolStep("tirion_fix", "tirion_fix_issue", {
          arguments: { taskKey: "{{input.taskKey}}" },
        }),
        toolStep("verify_gate", "verify_and_gate", {
          arguments: {
            taskKey: "{{input.taskKey}}",
            branch: "{{nodes.tirion_fix.content.branch}}",
            fixOk: "{{nodes.tirion_fix.content.ok}}",
          },
        }),
        outputStep("final", { inputFrom: "nodes.verify_gate.content" }),
      ],
    }).workflow;

    const tools = new ToolRegistry();
    tools.register(fixTool);
    tools.register(verifyTool);
    const runtime = new OmegaRuntime({ tools });

    const runner = new AgentWorkflowRunner({
      runtime,
      onEvent: createAtomicCheckpointSaver(taskCkptPath),
    });

    const saved = readSavedOmegaCheckpoint(taskCkptPath);
    const inputPayload = { input: { taskKey, cycleId } as JsonValue };
    const run = saved && saved.nextNodeIds.length > 0 && saved.phase === "after_superstep"
      ? await (async () => {
          defaultLogger.info("NightShiftWorkflow", `Resuming task ${taskKey} from Omega checkpoint superstep ${saved.superstep}`);
          return runner.resume(wf, inputPayload, { checkpoint: saved });
        })()
      : await runner.run(wf, inputPayload);

    if (fs.existsSync(taskCkptPath)) {
      fs.rmSync(taskCkptPath, { force: true });
    }

    const out = (run.output ?? {}) as Record<string, unknown>;
    const status = (out.status as TaskOutcomeStatus | undefined) ?? (capturedVerification?.success ? "local_committed" : "failed");
    return {
      status,
      branch: capturedBranch,
      prUrl: capturedVerification?.prUrl || (typeof out.prUrl === "string" && out.prUrl ? out.prUrl : undefined),
      sonarGateBefore: "UNKNOWN",
      sonarGateAfter: capturedVerification?.sonarGateStatus ?? (capturedVerification?.sonarGatePassed ? "OK" : "FAILED"),
      fix: capturedFix,
      verification: capturedVerification,
      reason: capturedVerification?.details ?? String(out.details ?? "Task completed"),
    };
  }

  public async runOnce(cycleId = `cycle-${Date.now()}`): Promise<Record<string, TaskOutcome>> {
    defaultLogger.setCycleId(cycleId);
    defaultLogger.info("NightShiftWorkflow", `Starting Night Shift cycle: ${cycleId}`);

    let checkpoint = this.checkpointManager.loadCheckpoint();
    if (!checkpoint || checkpoint.cycleId !== cycleId) {
      checkpoint = {
        runId: `run-${Date.now()}`,
        cycleId,
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        completedTaskKeys: this.checkpointManager.getCompletedTaskKeys(),
        currentStep: "scout",
        outcomes: {},
      };
      this.checkpointManager.saveCheckpoint(checkpoint);
    }

    const outcomes: Record<string, TaskOutcome> = checkpoint.outcomes || {};

    try {
      // Check baseline SonarQube gate (if configured)
      let gateBefore = "UNKNOWN";
      try {
        gateBefore = (await this.sonarClient.fetchQualityGate()).status;
      } catch {
        // Unreachable / unconfigured SonarQube is handled honestly below
      }

      defaultLogger.info("NightShiftWorkflow", `Step 1: Scout collecting findings (SonarQube baseline gate: ${gateBefore})...`);
      checkpoint.currentStep = "scout";
      this.checkpointManager.saveCheckpoint(checkpoint);

      const findings: Finding[] = await this.scout.collectFindings();
      const completedSet = new Set(this.checkpointManager.getCompletedTaskKeys());
      const pendingFindings = findings.filter((f) => !completedSet.has(f.id));
      defaultLogger.info(
        "NightShiftWorkflow",
        `Scout discovered ${findings.length} finding(s) (${pendingFindings.length} new, ${findings.length - pendingFindings.length} already processed).`
      );

      defaultLogger.info("NightShiftWorkflow", "Step 2: Planner triaging findings...");
      checkpoint.currentStep = "planner";
      this.checkpointManager.saveCheckpoint(checkpoint);

      const decisions = this.planner.triageFindings(pendingFindings);
      const skipped = decisions.filter((d) => !d.safe);
      for (const s of skipped) {
        const key = s.finding.id;
        if (!outcomes[key]) {
          outcomes[key] = {
            status: "skipped",
            branch: "",
            sonarGateBefore: gateBefore,
            reason: `${s.finding.filePath}: ${s.reason}`,
          };
          defaultLogger.info("NightShiftWorkflow", `Skipped risky item ${key}: ${s.reason}`);
        }
      }

      const safeDecisions = decisions.filter((d) => d.safe);
      defaultLogger.info("NightShiftWorkflow", `Planner selected ${safeDecisions.length} safe task(s); deferred ${skipped.length} risky item(s).`);

      for (const dec of safeDecisions) {
        const taskKey = dec.finding.id;
        if (this.checkpointManager.isTaskCompleted(taskKey) || checkpoint.completedTaskKeys.includes(taskKey)) {
          defaultLogger.info("NightShiftWorkflow", `Task ${taskKey} already completed. Skipping.`);
          continue;
        }

        checkpoint.currentTaskKey = taskKey;
        checkpoint.currentStep = "omega_task_pipeline";
        this.checkpointManager.saveCheckpoint(checkpoint);

        const taskOutcome = await this.runTaskThroughOmega(dec, cycleId);
        taskOutcome.sonarGateBefore = gateBefore;

        outcomes[taskKey] = taskOutcome;
        checkpoint.outcomes = outcomes;
        if (!checkpoint.completedTaskKeys.includes(taskKey)) {
          checkpoint.completedTaskKeys.push(taskKey);
        }
        this.checkpointManager.markTaskCompleted(taskKey, JSON.stringify(taskOutcome));
        this.checkpointManager.saveCheckpoint(checkpoint);
      }

      checkpoint.currentStep = "completed";
      checkpoint.currentTaskKey = undefined;
      this.checkpointManager.saveCheckpoint(checkpoint);
      defaultLogger.info("NightShiftWorkflow", `Night Shift cycle ${cycleId} completed.`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      defaultLogger.error("NightShiftWorkflow", `Night Shift cycle encountered error: ${msg}`);
    }

    return outcomes;
  }

  public async runShift(shiftDurationHours?: number): Promise<void> {
    const durationHours = shiftDurationHours ?? this.config.shiftDurationHours;
    const shiftStartTime = Date.now();
    const shiftEndTime = shiftStartTime + durationHours * 3600000;
    const intervalMs = this.config.cycleIntervalMs || 900000;

    defaultLogger.info("NightShiftWorkflow", `Starting unattended Night Shift for ${durationHours}h (interval: ${intervalMs}ms)`);

    let isRunning = true;
    const handleSignal = () => {
      defaultLogger.info("NightShiftWorkflow", "Received termination signal. Finishing gracefully and writing Morning Report...");
      isRunning = false;
    };

    process.once("SIGINT", handleSignal);
    process.once("SIGTERM", handleSignal);

    let allOutcomes: Record<string, TaskOutcome> = {};

    try {
      let cycleIndex = 1;
      while (isRunning && Date.now() < shiftEndTime) {
        const cycleId = `shift-${Date.now()}-cycle-${cycleIndex}`;
        const outcomes = await this.runOnce(cycleId);
        allOutcomes = { ...allOutcomes, ...outcomes };

        if (!isRunning || Date.now() >= shiftEndTime) break;

        defaultLogger.info("NightShiftWorkflow", `Cycle ${cycleIndex} done. Sleeping ${Math.round(intervalMs / 1000)}s until next check...`);
        const sleepEnd = Math.min(Date.now() + intervalMs, shiftEndTime);
        while (isRunning && Date.now() < sleepEnd) {
          await new Promise((r) => setTimeout(r, 1000));
        }
        cycleIndex++;
      }
    } finally {
      process.removeListener("SIGINT", handleSignal);
      process.removeListener("SIGTERM", handleSignal);
      defaultLogger.info("NightShiftWorkflow", "Shift ended. Generating Morning Report...");
      this.reporter.generateReports(allOutcomes, shiftStartTime);
      await this.reporter.postWebhook(this.config, allOutcomes);
    }
  }
}

export async function runDemoCrashWorkflow(options?: {
  pauseMs?: number;
  checkpointFile?: string;
}): Promise<{ resumed: boolean; executedSteps: string[] }> {
  const pauseMs = options?.pauseMs ?? 6000;
  const checkpointFile =
    options?.checkpointFile ?? path.resolve(".nightshift", "state", "demo-crash.checkpoint.json");
  const executedSteps: string[] = [];

  console.log(`[DEMO-CRASH] PID: ${process.pid}`);
  console.log(`[DEMO-CRASH] Checkpoint file: ${checkpointFile}`);

  const step1 = tool({
    name: "demo_step1_scout",
    description: "Simulate scouting SonarQube Cloud issues.",
    inputSchema: {},
    execute: () => {
      executedSteps.push("step1_scout");
      console.log("[DEMO-CRASH] Executed step 1/4: step1_scout (found 3 issues)");
      return { issuesFound: 3 };
    },
  });

  const step2 = tool({
    name: "demo_step2_triage",
    description: "Simulate triaging safe vs risky issues.",
    inputSchema: { issuesFound: "number" },
    execute: ({ issuesFound }: { issuesFound: number }) => {
      executedSteps.push("step2_triage");
      console.log(`[DEMO-CRASH] Executed step 2/4: step2_triage (approved 1 of ${issuesFound} safe issue(s))`);
      return { approvedCount: 1 };
    },
  });

  const step3 = tool({
    name: "demo_step3_fix_slow",
    description: "Simulate a long-running Tirion fix step where judges can pull the plug.",
    inputSchema: { approvedCount: "number" },
    execute: async ({ approvedCount }: { approvedCount: number }) => {
      executedSteps.push("step3_fix_slow");
      console.log(`[DEMO-CRASH] Running step 3/4: step3_fix_slow (${approvedCount} fix) — waiting ${pauseMs}ms. Try: kill -9 ${process.pid}`);
      await new Promise((r) => setTimeout(r, pauseMs));
      console.log("[DEMO-CRASH] Executed step 3/4: step3_fix_slow (patch ready)");
      return { patched: true };
    },
  });

  const step4 = tool({
    name: "demo_step4_verify",
    description: "Simulate test & SonarQube quality gate verification.",
    inputSchema: { patched: "boolean" },
    execute: ({ patched }: { patched: boolean }) => {
      executedSteps.push("step4_verify");
      console.log(`[DEMO-CRASH] Executed step 4/4: step4_verify (patched=${patched}, qualityGate=OK)`);
      return { qualityGate: "OK", status: "completed" };
    },
  });

  const wf = defineWorkflow({
    id: "demo-crash-workflow",
    name: "Demo Crash Recovery Workflow",
    steps: [
      inputStep(),
      toolStep("step1_scout", "demo_step1_scout", { arguments: {} }),
      toolStep("step2_triage", "demo_step2_triage", {
        arguments: { issuesFound: "{{nodes.step1_scout.content.issuesFound}}" },
      }),
      toolStep("step3_fix_slow", "demo_step3_fix_slow", {
        arguments: { approvedCount: "{{nodes.step2_triage.content.approvedCount}}" },
      }),
      toolStep("step4_verify", "demo_step4_verify", {
        arguments: { patched: "{{nodes.step3_fix_slow.content.patched}}" },
      }),
      outputStep("final", { inputFrom: "nodes.step4_verify.content" }),
    ],
  }).workflow;

  const tools = new ToolRegistry();
  for (const t of [step1, step2, step3, step4]) tools.register(t);
  const runtime = new OmegaRuntime({ tools });

  const runner = new AgentWorkflowRunner({
    runtime,
    onEvent: (event: AgentWorkflowStreamEvent) => {
      if (event.kind !== "workflow.checkpointed" || !event.checkpoint) return;
      createAtomicCheckpointSaver(checkpointFile)(event);
      console.log(
        `[DEMO-CRASH] Atomic checkpoint saved: superstep=${event.checkpoint.superstep} completed=[${event.checkpoint.completedNodeIds.join(", ")}] next=[${event.checkpoint.nextNodeIds.join(", ")}]`
      );
    },
  });

  const saved = readSavedOmegaCheckpoint(checkpointFile);
  const inputPayload = { input: { demo: true } as JsonValue };
  const resumed = Boolean(saved && saved.phase === "after_superstep" && saved.nextNodeIds.length > 0);

  if (resumed && saved) {
    console.log(
      `[DEMO-CRASH] RESUMING from saved checkpoint superstep=${saved.superstep}; skipping completed [${saved.completedNodeIds.join(", ")}]`
    );
    await runner.resume(wf, inputPayload, { checkpoint: saved });
  } else {
    console.log("[DEMO-CRASH] Starting fresh Omega checkpointed workflow...");
    await runner.run(wf, inputPayload);
  }

  fs.rmSync(checkpointFile, { force: true });
  console.log(`[DEMO-CRASH] COMPLETE (resumed=${resumed}, executed=[${executedSteps.join(", ")}])`);
  return { resumed, executedSteps };
}
