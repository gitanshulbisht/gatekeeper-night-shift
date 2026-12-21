import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

import { PlannerAgent } from "../dist/agents/planner.js";
import { ReporterAgent } from "../dist/agents/reporter.js";
import { CheckpointManager } from "../dist/workflow/checkpoint.js";
import { parseTirionJsonOutput, runTirionFix } from "../dist/tirion/runner.js";

test("PlannerAgent defers forbidden paths and approves safe code smells", () => {
  const planner = new PlannerAgent(3);
  const decisions = planner.triageFindings([
    {
      id: "risk-wf",
      source: "sonarqube",
      kind: "VULNERABILITY",
      severity: "MAJOR",
      rule: "githubactions:S6505",
      filePath: ".github/workflows/sonar.yml",
      line: 25,
      message: "Omitting --ignore-scripts",
      effort: 30,
    },
    {
      id: "risk-sonar",
      source: "sonarqube",
      kind: "CODE_SMELL",
      severity: "MINOR",
      rule: "custom:1",
      filePath: "sonar-project.properties",
      message: "Property tweak",
      effort: 5,
    },
    {
      id: "safe-regex",
      source: "sonarqube",
      kind: "CODE_SMELL",
      severity: "MAJOR",
      rule: "javascript:S8786",
      filePath: "scripts/preflight.mjs",
      line: 95,
      message: "Simplify backtracking regex",
      effort: 20,
    },
  ]);

  const byId = new Map(decisions.map((d) => [d.finding.id, d]));
  assert.equal(byId.get("risk-wf")?.safe, false);
  assert.equal(byId.get("risk-sonar")?.safe, false);
  assert.equal(byId.get("safe-regex")?.safe, true);
  assert.ok((byId.get("safe-regex")?.plan ?? "").length > 0);
});

test("parseTirionJsonOutput parses nested session usage and outcome status object", () => {
  const stdout = `tirion: session sess_abc123
${JSON.stringify({
  session_id: "sess_abc123",
  outcome: { status: "completed" },
  exit_code: 0,
  final_text: "Fixed regex cleanly.",
  usage: {
    session: {
      input_tokens: 12000,
      output_tokens: 450,
      estimated_usd_micros: 4210,
    },
  },
})}
tirion: completed in 2s`;

  const parsed = parseTirionJsonOutput(stdout, 0, "");
  assert.equal(parsed.sessionId, "sess_abc123");
  assert.equal(parsed.outcome, "completed");
  assert.equal(parsed.exitCode, 0);
  assert.equal(parsed.inputTokens, 12000);
  assert.equal(parsed.outputTokens, 450);
  assert.equal(parsed.estimatedUsdMicros, 4210);
  assert.equal(parsed.summary, "Fixed regex cleanly.");
});

test("runTirionFix retries automatically on exit code 75 and succeeds on retry", async () => {
  let calls = 0;
  const result = await runTirionFix(
    {
      targetRepoPath: ".",
      sonarHostUrl: "https://sonarcloud.io",
      maxFilesPerFix: 5,
      maxDiffLines: 200,
      maxFixRetries: 2,
      maxTasksPerCycle: 3,
      cycleIntervalMs: 900000,
      shiftDurationHours: 7,
      tirionBin: "tirion",
      tirionTimeoutSeconds: 30,
    },
    process.cwd(),
    "Fix issue",
    () => {
      calls += 1;
      if (calls === 1) {
        return { stdout: "", stderr: "transient loss", status: 75 };
      }
      return {
        status: 0,
        stdout: JSON.stringify({
          session_id: "sess_retry_ok",
          outcome: { status: "completed" },
          exit_code: 0,
          final_text: "Recovered after retry",
          usage: { session: { input_tokens: 500, output_tokens: 50, estimated_usd_micros: 200 } },
        }),
      };
    }
  );

  assert.equal(calls, 2);
  assert.equal(result.ok, true);
  assert.equal(result.sessionId, "sess_retry_ok");
  assert.equal(result.estimatedUsdMicros, 200);
});

test("CheckpointManager persists atomic checkpoints and skips completed tasks across reopen", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nightshift-ckpt-"));
  try {
    const mgr1 = new CheckpointManager(tmpDir);
    mgr1.saveCheckpoint({
      runId: "r1",
      cycleId: "c1",
      startedAt: "2026-12-21T00:00:00.000Z",
      updatedAt: "2026-12-21T00:01:00.000Z",
      completedTaskKeys: ["task-a"],
      currentStep: "fix",
      outcomes: {},
    });
    mgr1.markTaskCompleted("task-a", JSON.stringify({ status: "local_committed" }));

    const mgr2 = new CheckpointManager(tmpDir);
    assert.equal(mgr2.isTaskCompleted("task-a"), true);
    assert.equal(mgr2.isTaskCompleted("task-b"), false);
    assert.deepEqual(mgr2.loadCheckpoint()?.completedTaskKeys, ["task-a"]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ReporterAgent escapes HTML entities in Morning Report output", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nightshift-rep-"));
  const oldCwd = process.cwd();
  try {
    process.chdir(tmpDir);
    fs.mkdirSync(path.join(tmpDir, "runs"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "runs", "events.jsonl"), "", "utf8");

    const reporter = new ReporterAgent("runs");
    reporter.generateReports(
      {
        "xss-test": {
          status: "skipped",
          branch: "",
          reason: `<script>alert("xss")</script> deferred`,
        },
      },
      Date.now() - 60000
    );

    const html = fs.readFileSync(path.join(tmpDir, "reports", "morning-report.html"), "utf8");
    assert.equal(html.includes(`<script>alert("xss")</script>`), false);
    assert.equal(html.includes("&lt;script&gt;"), true);
    assert.equal(fs.existsSync(path.join(tmpDir, "reports", "morning-report.md")), true);
  } finally {
    process.chdir(oldCwd);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Pull-the-plug SIGKILL test resumes Omega demo-crash workflow without repeating completed steps", async () => {
  const ckptPath = path.resolve(".nightshift", "state", "demo-crash.checkpoint.json");
  fs.rmSync(ckptPath, { force: true });

  // Run 1: spawn demo-crash, wait until step2_triage checkpoint hits disk, then send SIGKILL mid-step3
  const run1Output = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.resolve("dist/index.js"), "demo-crash"], {
      env: { ...process.env, DEMO_CRASH_PAUSE_MS: "10000" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let killed = false;
    child.stdout.on("data", (chunk) => {
      out += chunk.toString();
      if (!killed && out.includes("Running step 3/4: step3_fix_slow")) {
        killed = true;
        child.kill("SIGKILL");
      }
    });
    child.stderr.on("data", (chunk) => {
      out += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", () => resolve(out));
  });

  assert.equal(run1Output.includes("Executed step 1/4: step1_scout"), true);
  assert.equal(run1Output.includes("Executed step 2/4: step2_triage"), true);
  assert.equal(run1Output.includes("COMPLETE"), false);
  assert.equal(fs.existsSync(ckptPath), true);

  // Run 2: restart and verify completed steps 1 & 2 are NOT repeated
  const run2Output = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.resolve("dist/index.js"), "demo-crash"], {
      env: { ...process.env, DEMO_CRASH_PAUSE_MS: "100" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (chunk) => {
      out += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      out += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) reject(new Error(`Resume exited ${code}: ${out}`));
      else resolve(out);
    });
  });

  assert.equal(run2Output.includes("RESUMING from saved checkpoint"), true);
  assert.equal(run2Output.includes("Executed step 1/4: step1_scout"), false);
  assert.equal(run2Output.includes("Executed step 2/4: step2_triage"), false);
  assert.equal(run2Output.includes("Executed step 3/4: step3_fix_slow"), true);
  assert.equal(run2Output.includes("Executed step 4/4: step4_verify"), true);
  assert.equal(run2Output.includes("COMPLETE (resumed=true"), true);
  assert.equal(fs.existsSync(ckptPath), false);
});
