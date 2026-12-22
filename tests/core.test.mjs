import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";

import { resolveTrustedBin } from "../dist/exec.js";
import { loadConfig, loadEnv } from "../dist/config.js";
import { Logger } from "../dist/logger.js";
import { SonarClient } from "../dist/sonar/client.js";
import { ScoutAgent } from "../dist/agents/scout.js";
import { PlannerAgent } from "../dist/agents/planner.js";
import { FixerAgent } from "../dist/agents/fixer.js";
import { VerifierAgent } from "../dist/agents/verifier.js";
import { ReporterAgent } from "../dist/agents/reporter.js";
import { CheckpointManager } from "../dist/workflow/checkpoint.js";
import { parseTirionJsonOutput, runTirionFix } from "../dist/tirion/runner.js";

function initTempGitRepo(prefix = "nightshift-git-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const git = resolveTrustedBin("git");
  execFileSync(git, ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync(git, ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  execFileSync(git, ["config", "user.name", "Test User"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, ".gitignore"), "node_modules\n.nightshift/\n", "utf8");
  fs.writeFileSync(path.join(dir, "index.js"), "export const answer = 42;\n", "utf8");
  execFileSync(git, ["add", "-A"], { cwd: dir, stdio: "ignore" });
  execFileSync(git, ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
  return dir;
}

function startMockServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((res) => server.close(() => res())),
      });
    });
  });
}

test("resolveTrustedBin returns absolute paths for git, npm, and gh", () => {
  for (const name of ["git", "npm", "gh"]) {
    const bin = resolveTrustedBin(name);
    assert.equal(path.isAbsolute(bin), true);
    assert.equal(fs.existsSync(bin), true);
  }
});

test("loadEnv and loadConfig handle quotes, defaults, invalid numbers, and reject /tmp", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nightshift-cfg-"));
  const envFile = path.join(tmpDir, ".env");
  const saved = { ...process.env };
  try {
    fs.writeFileSync(
      envFile,
      `# comment\nINVALIDLINE\nTEST_NS_QUOTED="hello"\nTEST_NS_SINGLE='world'\n`,
      "utf8"
    );
    delete process.env.TEST_NS_QUOTED;
    delete process.env.TEST_NS_SINGLE;
    loadEnv(envFile);
    assert.equal(process.env.TEST_NS_QUOTED, "hello");
    assert.equal(process.env.TEST_NS_SINGLE, "world");

    process.env.TARGET_REPO_PATH = process.cwd();
    process.env.MAX_FILES_PER_FIX = "not-a-num";
    process.env.MAX_DIFF_LINES = "not-a-num";
    process.env.MAX_FIX_RETRIES = "not-a-num";
    process.env.MAX_TASKS_PER_CYCLE = "not-a-num";
    process.env.CYCLE_INTERVAL_MS = "not-a-num";
    process.env.SHIFT_DURATION_HOURS = "not-a-num";
    process.env.TIRION_TIMEOUT_SECONDS = "not-a-num";
    const cfg = loadConfig();
    assert.equal(cfg.maxFilesPerFix, 5);
    assert.equal(cfg.maxDiffLines, 200);
    assert.equal(cfg.maxFixRetries, 2);
    assert.equal(cfg.maxTasksPerCycle, 3);
    assert.equal(cfg.cycleIntervalMs, 900000);
    assert.equal(cfg.shiftDurationHours, 7);
    assert.equal(cfg.tirionTimeoutSeconds, 300);

    process.env.TARGET_REPO_PATH = "/tmp/unsafe-repo";
    assert.throws(() => loadConfig(), /never \/tmp/i);
  } finally {
    for (const k of Object.keys(process.env)) {
      if (!(k in saved)) delete process.env[k];
    }
    Object.assign(process.env, saved);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Logger writes human-readable log lines and structured JSONL events", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nightshift-log-"));
  const oldCwd = process.cwd();
  try {
    process.chdir(tmpDir);
    const logger = new Logger("cycle-test-1");
    logger.setCycleId("cycle-test-2");
    logger.info("TestMod", "info message", { inputTokens: 10 });
    logger.warn("TestMod", "warn message");
    logger.error("TestMod", "error message");

    const runsDir = path.join(tmpDir, "runs");
    const jsonl = fs.readFileSync(path.join(runsDir, "events.jsonl"), "utf8").trim().split("\n");
    assert.equal(jsonl.length, 3);
    const first = JSON.parse(jsonl[0]);
    assert.equal(first.cycleId, "cycle-test-2");
    assert.equal(first.step, "TestMod");
    assert.equal(first.metadata.inputTokens, 10);

    const logFiles = fs.readdirSync(runsDir).filter((f) => f.endsWith(".log"));
    assert.equal(logFiles.length, 1);
    const txt = fs.readFileSync(path.join(runsDir, logFiles[0]), "utf8");
    assert.equal(txt.includes("WARN:TestMod"), true);
    assert.equal(txt.includes("ERROR:TestMod"), true);
  } finally {
    process.chdir(oldCwd);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("SonarClient handles NOT_CONFIGURED, OK, 404->NONE, 500->UNREACHABLE, and open issues", async () => {
  const unconf = new SonarClient("https://sonarcloud.io");
  assert.equal((await unconf.fetchQualityGate()).status, "NOT_CONFIGURED");
  assert.deepEqual(await unconf.fetchOpenIssues(), []);

  let sawAuth = false;
  const mock = await startMockServer((req, res) => {
    if (req.headers.authorization?.startsWith("Basic ")) sawAuth = true;
    const url = req.url || "";
    if (url.includes("/api/qualitygates/project_status") && url.includes("branch=missing")) {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    if (url.includes("/api/qualitygates/project_status") && url.includes("branch=err")) {
      res.writeHead(500);
      res.end("boom");
      return;
    }
    if (url.includes("/api/qualitygates/project_status")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ projectStatus: { status: "OK", conditions: [] } }));
      return;
    }
    if (url.includes("/api/issues/search")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          issues: [
            {
              key: "iss-1",
              type: "CODE_SMELL",
              severity: "MINOR",
              rule: "typescript:S7773",
              component: "proj:src/config.ts",
              line: 41,
              message: "Prefer Number.parseInt",
            },
          ],
        })
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const client = new SonarClient(mock.url, "tok123", "proj");
    assert.equal((await client.fetchQualityGate()).status, "OK");
    assert.equal((await client.fetchQualityGate("missing")).status, "NONE");
    assert.equal((await client.fetchQualityGate("err")).status, "UNREACHABLE");
    const issues = await client.fetchOpenIssues(10);
    assert.equal(sawAuth, true);
    assert.equal(issues.length, 1);
    assert.equal(issues[0].filePath, "src/config.ts");
    assert.equal(issues[0].rule, "typescript:S7773");
  } finally {
    await mock.close();
  }
});

test("ScoutAgent collects SonarQube findings without fabricating fake issues", async () => {
  const mock = await startMockServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        issues: [
          {
            key: "scout-1",
            type: "BUG",
            severity: "MAJOR",
            rule: "ts:S1",
            component: "proj:src/a.ts",
            line: 2,
            message: "Real issue",
          },
        ],
      })
    );
  });
  const emptyRepo = fs.mkdtempSync(path.join(os.tmpdir(), "nightshift-scout-"));
  try {
    const scout = new ScoutAgent(new SonarClient(mock.url, undefined, "proj"), emptyRepo);
    const findings = await scout.collectFindings();
    assert.equal(findings.length, 1);
    assert.equal(findings[0].source, "sonarqube");
    assert.equal(findings[0].id, "scout-1");
  } finally {
    await mock.close();
    fs.rmSync(emptyRepo, { recursive: true, force: true });
  }
});

test("PlannerAgent defers forbidden paths, prioritizes severities, and caps MAX_TASKS_PER_CYCLE", () => {
  const planner = new PlannerAgent(2);
  const decisions = planner.triageFindings([
    { id: "risk-wf", source: "sonarqube", kind: "VULNERABILITY", severity: "MAJOR", rule: "gha:S6505", filePath: ".github/workflows/sonar.yml", line: 25, message: "wf", effort: 30 },
    { id: "risk-sonar", source: "sonarqube", kind: "CODE_SMELL", severity: "MINOR", rule: "c:1", filePath: "sonar-project.properties", message: "prop", effort: 5 },
    { id: "safe-crit", source: "npm-audit", kind: "VULNERABILITY", severity: "CRITICAL", rule: "npm-x", filePath: "package.json", message: "crit vuln", effort: 15 },
    { id: "safe-maj", source: "sonarqube", kind: "CODE_SMELL", severity: "MAJOR", rule: "js:S8786", filePath: "scripts/preflight.mjs", line: 95, message: "regex", effort: 20 },
    { id: "safe-min", source: "sonarqube", kind: "CODE_SMELL", severity: "MINOR", rule: "ts:S7773", filePath: "src/config.ts", line: 41, message: "parseInt", effort: 5 },
  ]);

  const byId = new Map(decisions.map((d) => [d.finding.id, d]));
  assert.equal(byId.get("risk-wf")?.safe, false);
  assert.equal(byId.get("risk-sonar")?.safe, false);
  assert.equal(byId.get("safe-crit")?.safe, true);
  assert.equal(byId.get("safe-maj")?.safe, true);
  assert.equal(byId.get("safe-min")?.safe, false);
  assert.equal((byId.get("safe-min")?.reason ?? "").includes("MAX_TASKS_PER_CYCLE"), true);
});

test("FixerAgent and VerifierAgent isolate worktrees, enforce guardrails, ignore runs/ and node_modules, and report PENDING_CI honestly", async () => {
  const repoDir = initTempGitRepo();
  fs.mkdirSync(path.join(repoDir, "node_modules"), { recursive: true });
  const mock = await startMockServer((_req, res) => {
    res.writeHead(404);
    res.end("branch not scanned");
  });

  try {
    const cfg = {
      targetRepoPath: repoDir,
      sonarHostUrl: mock.url,
      sonarProjectKey: "proj",
      maxFilesPerFix: 2,
      maxDiffLines: 20,
      maxFixRetries: 1,
      maxTasksPerCycle: 3,
      cycleIntervalMs: 900000,
      shiftDurationHours: 7,
      enablePrCreation: false,
    };

    const fixer = new FixerAgent(cfg);
    const verifier = new VerifierAgent(cfg, new SonarClient(mock.url, undefined, "proj"));
    const wt = await fixer.setupWorktree("task:01");
    assert.equal(wt.includes(".nightshift/worktrees/task_01"), true);
    assert.equal(await fixer.setupWorktree("task:01"), wt); // reuse

    // 1. Empty diff rejected
    assert.equal(verifier.verifyDiff(wt).valid, false);

    // 2. Forbidden path rejected
    fs.writeFileSync(path.join(wt, "sonar-project.properties"), "x=1\n", "utf8");
    const deny = verifier.verifyDiff(wt);
    assert.equal(deny.valid, false);
    assert.equal((deny.reason ?? "").includes("forbidden"), true);
    fs.rmSync(path.join(wt, "sonar-project.properties"));

    // 3. Too many files rejected
    fs.writeFileSync(path.join(wt, "a.js"), "1\n", "utf8");
    fs.writeFileSync(path.join(wt, "b.js"), "2\n", "utf8");
    fs.writeFileSync(path.join(wt, "c.js"), "3\n", "utf8");
    assert.equal(verifier.verifyDiff(wt).valid, false);
    for (const f of ["a.js", "b.js", "c.js"]) fs.rmSync(path.join(wt, f));

    // 4. Too many diff lines rejected
    fs.writeFileSync(path.join(wt, "index.js"), Array.from({ length: 30 }, (_, i) => `export const v${i} = ${i};`).join("\n") + "\n", "utf8");
    assert.equal(verifier.verifyDiff(wt).valid, false);

    // 5. Valid small fix passes, commits cleanly without runs/ or node_modules, and reports PENDING_CI
    fs.writeFileSync(path.join(wt, "index.js"), "export const answer = 43;\n", "utf8");
    fs.mkdirSync(path.join(wt, "runs"), { recursive: true });
    fs.writeFileSync(path.join(wt, "runs", "temp.log"), "live log\n", "utf8");
    const branch = fixer.getBranchName("task:01");
    const res = await verifier.verifyAndCommit("task:01", branch, wt, "fix: bump answer");
    assert.equal(res.success, true, res.details);
    assert.equal(res.sonarGateStatus, "PENDING_CI");

    const committed = execFileSync(resolveTrustedBin("git"), ["diff-tree", "--no-commit-id", "--name-only", "-r", branch], {
      cwd: repoDir,
      encoding: "utf8",
    })
      .trim()
      .split("\n")
      .filter(Boolean);
    assert.deepEqual(committed, ["index.js"]);

    fixer.cleanupWorktree("task:01", true);
    assert.equal(fs.existsSync(wt), false);
  } finally {
    await mock.close();
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("parseTirionJsonOutput parses nested usage, string/object outcomes, and malformed input", () => {
  const stdout = `tirion: session sess_abc123\n${JSON.stringify({
    session_id: "sess_abc123",
    outcome: { status: "completed" },
    exit_code: 0,
    final_text: "Fixed regex cleanly.",
    usage: { session: { input_tokens: 12000, output_tokens: 450, estimated_usd_micros: 4210 } },
  })}\ntirion: completed in 2s`;

  const parsed = parseTirionJsonOutput(stdout, 0, "");
  assert.equal(parsed.sessionId, "sess_abc123");
  assert.equal(parsed.outcome, "completed");
  assert.equal(parsed.estimatedUsdMicros, 4210);

  const strOutcome = parseTirionJsonOutput(JSON.stringify({ outcome: "failed", error: "bad" }), 1, "");
  assert.equal(strOutcome.outcome, "failed");
  assert.equal(strOutcome.summary, "bad");

  const plain = parseTirionJsonOutput("not json at all", 1, "boom");
  assert.equal(plain.outcome, "failed");
  assert.equal(plain.summary, "not json at all");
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
      if (calls === 1) return { stdout: "", stderr: "transient loss", status: 75 };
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

test("CheckpointManager persists atomic checkpoints and SQLite completed outcomes across reopen", () => {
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
    mgr1.markTaskCompleted("task-a", JSON.stringify({ status: "local_committed", branch: "nightshift/a" }));
    mgr1.markTaskCompleted("task-bad", "{not-json");

    const mgr2 = new CheckpointManager(tmpDir);
    assert.equal(mgr2.isTaskCompleted("task-a"), true);
    assert.equal(mgr2.isTaskCompleted("task-b"), false);
    assert.deepEqual(mgr2.getCompletedTaskKeys().sort(), ["task-a", "task-bad"]);
    assert.deepEqual(mgr2.getAllCompletedOutcomes(), {
      "task-a": { status: "local_committed", branch: "nightshift/a" },
    });
    assert.deepEqual(mgr2.loadCheckpoint()?.completedTaskKeys, ["task-a"]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ReporterAgent computes duration from events, escapes HTML, and posts webhook cleanly", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nightshift-rep-"));
  const oldCwd = process.cwd();
  let webhookBody = "";
  const mock = await startMockServer((req, res) => {
    req.on("data", (c) => (webhookBody += c.toString()));
    req.on("end", () => {
      res.writeHead(204);
      res.end();
    });
  });

  try {
    process.chdir(tmpDir);
    fs.mkdirSync(path.join(tmpDir, "runs"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, "runs", "events.jsonl"),
      [
        JSON.stringify({ timestamp: "2026-12-21T16:52:00.000Z", pid: 1, cycleId: "c1", step: "START", message: "begin" }),
        JSON.stringify({ timestamp: "2026-12-21T23:52:00.000Z", pid: 1, cycleId: "c26", step: "RESUME", message: "end", metadata: { inputTokens: 100, outputTokens: 10, estimatedUsdMicros: 500 } }),
      ].join("\n") + "\n",
      "utf8"
    );

    const reporter = new ReporterAgent("runs");
    const outcomes = {
      "xss-test": {
        status: "skipped",
        branch: "",
        reason: `<script>alert("xss")</script> deferred`,
      },
      "ok-fix": {
        status: "local_committed",
        branch: "nightshift/ok-fix",
        sonarGateBefore: "ERROR",
        sonarGateAfter: "PENDING_CI",
        reason: "typecheck & tests passed",
        fix: { ok: true, outcome: "completed", exitCode: 0, durationMs: 10, inputTokens: 50, outputTokens: 5, estimatedUsdMicros: 100, summary: "done" },
      },
    };
    reporter.generateReports(outcomes);

    const md = fs.readFileSync(path.join(tmpDir, "reports", "morning-report.md"), "utf8");
    const html = fs.readFileSync(path.join(tmpDir, "reports", "morning-report.html"), "utf8");
    assert.equal(md.includes("7h 0m"), true);
    assert.equal(md.includes("PENDING_CI"), true);
    assert.equal(html.includes(`<script>alert("xss")</script>`), false);
    assert.equal(html.includes("&lt;script&gt;"), true);

    await reporter.postWebhook(
      {
        targetRepoPath: tmpDir,
        sonarHostUrl: "https://sonarcloud.io",
        maxFilesPerFix: 5,
        maxDiffLines: 200,
        maxFixRetries: 2,
        maxTasksPerCycle: 3,
        cycleIntervalMs: 900000,
        shiftDurationHours: 7,
        discordWebhookUrl: mock.url,
      },
      outcomes
    );
    assert.equal(webhookBody.includes("Gatekeeper Night Shift"), true);
  } finally {
    process.chdir(oldCwd);
    await mock.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Pull-the-plug SIGKILL test resumes Omega demo-crash workflow without repeating completed steps", async () => {
  const ckptPath = path.resolve(".nightshift", "state", "demo-crash.checkpoint.json");
  fs.rmSync(ckptPath, { force: true });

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

test("VerifierAgent runs package.json scripts and blocks on ERROR quality gate", async () => {
  const repoDir = initTempGitRepo("nightshift-ver-");
  fs.writeFileSync(
    path.join(repoDir, "package.json"),
    JSON.stringify({ name: "tmp", scripts: { typecheck: "node -e \"process.exit(0)\"", test: "node -e \"process.exit(0)\"" } }),
    "utf8"
  );
  execFileSync(resolveTrustedBin("git"), ["add", "-A"], { cwd: repoDir, stdio: "ignore" });
  execFileSync(resolveTrustedBin("git"), ["commit", "-m", "add pkg"], { cwd: repoDir, stdio: "ignore" });

  let gateStatus = "OK";
  const mock = await startMockServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ projectStatus: { status: gateStatus, conditions: [] } }));
  });

  try {
    const cfg = {
      targetRepoPath: repoDir,
      sonarHostUrl: mock.url,
      sonarProjectKey: "proj",
      maxFilesPerFix: 5,
      maxDiffLines: 100,
      maxFixRetries: 1,
      maxTasksPerCycle: 3,
      cycleIntervalMs: 900000,
      shiftDurationHours: 7,
      enablePrCreation: false,
    };
    const verifier = new VerifierAgent(cfg, new SonarClient(mock.url, undefined, "proj"));
    fs.writeFileSync(path.join(repoDir, "index.js"), "export const answer = 44;\n", "utf8");

    gateStatus = "ERROR";
    const blocked = await verifier.verifyAndCommit("t-err", "nightshift/t-err", repoDir, "fix");
    assert.equal(blocked.success, false);
    assert.equal(blocked.sonarGateStatus, "ERROR");

    gateStatus = "OK";
    const ok = await verifier.verifyAndCommit("t-ok", "nightshift/t-ok", repoDir, "fix");
    assert.equal(ok.success, true);
    assert.equal(ok.sonarGateStatus, "OK");

    // Failing test script rolls back / fails verification
    fs.writeFileSync(
      path.join(repoDir, "package.json"),
      JSON.stringify({ name: "tmp", scripts: { test: "node -e \"process.exit(1)\"" } }),
      "utf8"
    );
    const badTest = await verifier.verifyAndCommit("t-bad", "nightshift/t-bad", repoDir, "fix");
    assert.equal(badTest.success, false);
    assert.equal(badTest.testPassed, false);
  } finally {
    await mock.close();
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("NightShiftWorkflow.runOnce executes Omega task pipeline and skips completed/unsafe findings", async () => {
  const { NightShiftWorkflow } = await import("../dist/workflow/nightshift.js");
  const repoDir = initTempGitRepo("nightshift-wf-");
  const oldCwd = process.cwd();
  const mock = await startMockServer((req, res) => {
    const url = req.url || "";
    res.writeHead(200, { "Content-Type": "application/json" });
    if (url.includes("/api/qualitygates/project_status")) {
      res.end(JSON.stringify({ projectStatus: { status: "OK", conditions: [] } }));
      return;
    }
    res.end(
      JSON.stringify({
        issues: [
          {
            key: "wf-unsafe",
            type: "VULNERABILITY",
            severity: "MAJOR",
            rule: "gha:S1",
            component: "proj:.github/workflows/ci.yml",
            line: 1,
            message: "Unsafe workflow edit",
          },
          {
            key: "wf-safe",
            type: "CODE_SMELL",
            severity: "MINOR",
            rule: "ts:S7773",
            component: "proj:index.js",
            line: 1,
            message: "Safe edit",
          },
        ],
      })
    );
  });

  try {
    process.chdir(repoDir);
    const wf = new NightShiftWorkflow({
      targetRepoPath: repoDir,
      sonarHostUrl: mock.url,
      sonarProjectKey: "proj",
      maxFilesPerFix: 5,
      maxDiffLines: 100,
      maxFixRetries: 1,
      maxTasksPerCycle: 2,
      cycleIntervalMs: 1000,
      shiftDurationHours: 0,
      tirionBin: "/nonexistent-tirion-binary-for-test",
      tirionTimeoutSeconds: 5,
      enablePrCreation: false,
    });
    const outcomes = await wf.runOnce("unit-wf-cycle-1");
    assert.equal(outcomes["wf-unsafe"]?.status, "skipped");
    assert.equal(outcomes["wf-safe"]?.status, "failed"); // nonexistent bin handled honestly

    // Second run skips wf-safe cleanly via SQLite
    const outcomes2 = await wf.runOnce("unit-wf-cycle-2");
    assert.equal(outcomes2["wf-safe"], undefined);
  } finally {
    process.chdir(oldCwd);
    await mock.close();
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});
