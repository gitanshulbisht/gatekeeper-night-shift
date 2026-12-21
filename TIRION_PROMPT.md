# Gatekeeper Night Shift — Tirion Build Prompt

> Run Tirion inside `/Users/anshulbisht/NightShiftAiAgent` with Node `22.22.2` on PATH:
> ```bash
> export PATH="/opt/homebrew/opt/node@22/bin:$PATH"
> tirion
> ```
> Then paste the prompt below.

---

```text
Plan first, then build Gatekeeper Night Shift in TypeScript (Node 22.18+, ESM) inside this repo.

Use the already-installed Omega packages: @future-agi/omega-core, @future-agi/omega-sdk, and @future-agi/omega-memory (v1.9.0). NEVER install anything from the @omega npm scope.

Reference github.com/future-agi/omega patterns:
- examples/cookbook/39-crash-safe-workflow (AgentWorkflowRunner + onEvent atomic checkpointing)
- examples/cookbook/41-nightly-scheduled-agent (SqliteDurableRunStore + DurableRunController + DurableRunDueTaskScheduler + DurableRunWorker)
- examples/cookbook/46-planner-solver-verifier-team (multi-agent role handoffs)
- examples/cookbook/52-supervise-cli-subagents (SubagentSupervisor + createShellSubagentProfile + FileSubagentSessionStore + LocalSandbox with inheritEnv: false)

Architecture to build:
1. Scout Agent (`src/agents/scout.ts`):
   - Polls SonarQube Cloud Web API (`/api/issues/search` and `/api/qualitygates/project_status`) for open safe issues (BUG, CODE_SMELL, VULNERABILITY) plus optional local `npm audit --json` and `git`/test failures.
   - Falls back cleanly to a clear local static/test scan mode if `SONAR_TOKEN` is unset (never fakes SonarQube Cloud results — always labels the real source).

2. Planner / Triage Agent (`src/agents/planner.ts`):
   - Scores each finding for overnight safety and blast radius.
   - Explicitly defers risky items (auth, secrets, CI workflows, sonar-project.properties, major upgrades, >5 files) and records honest reasons why they were skipped.
   - Writes a bounded fix plan for safe items.

3. Fixer Supervisor (`src/agents/fixer.ts` + `src/tirion/runner.ts`):
   - Creates an isolated git worktree INSIDE `.nightshift/worktrees/<taskId>` (IMPORTANT: never use /tmp on macOS because /tmp -> /private/tmp fails Tirion workspace checks).
   - Runs headless Tirion via Omega's `SubagentSupervisor` + `createShellSubagentProfile` + `LocalSandbox({ inheritEnv: false, secretEnv: [...] })`:
     `tirion --prompt "<task>" --format result-json --timeout <secs> --cd <worktree> --prompt-permission-mode fail-on-ask`
   - Parses `{ final_text, outcome, session_id, usage }` from stdout so every fix records real token/cost telemetry.
   - Retries automatically on exit code 75 (transient provider loss).

4. Verifier Agent (`src/agents/verifier.ts`):
   - Enforces diff guardrails (`MAX_FILES_PER_FIX`, `MAX_DIFF_LINES`, forbidden path denylist).
   - Runs target repo tests & typecheck/lint.
   - Checks SonarQube Quality Gate status (when configured).
   - On pass: commits on idempotent branch `nightshift/<taskKey>` and optionally opens a Draft PR via `gh pr create --draft` (checking first if PR already exists so restarts never duplicate PRs!).
   - On fail (after `MAX_FIX_RETRIES`): rolls back cleanly and logs the honest failure reason.

5. Crash-Safe Workflow & Unattended Scheduler (`src/workflow/nightshift.ts`, `src/workflow/checkpoint.ts`, `src/workflow/scheduler.ts`):
   - Wire all steps as an Omega `AgentWorkflowRunner` workflow with `onEvent` writing atomic checkpoints (write `.tmp` then `fs.renameSync`) to `.nightshift/state/active-run.checkpoint.json` after every superstep.
   - Persist completed task keys & run history in `.nightshift/state/runs.sqlite` so restarting after `kill -9` skips 100% of completed work and resumes from the exact interrupted step.
   - Write append-only timestamped logs to `runs/night-shift-YYYY-MM-DD.log` (human-readable) and `runs/events.jsonl` (structured) with ISO timestamps, PID, cycle ID, step name, duration, and resume markers.
   - Support CLI modes in `src/index.ts`:
     - `once` (run one cycle, resuming automatically if an incomplete checkpoint exists)
     - `shift` (run unattended scheduled cycles for `SHIFT_DURATION_HOURS` using `CYCLE_INTERVAL_MS`, generating the Morning Report at the end)
     - `report` (regenerate the Morning Report from `runs/events.jsonl`)
     - `demo-crash` (optional helper printing the PID so judges can run a real `kill -9` pull-the-plug test cleanly)

6. Morning Handover Reporter (`src/agents/reporter.ts`):
   - Generates both `reports/morning-report.md` and a crisp, single-file static HTML dashboard `reports/morning-report.html` with:
     - Honest Coffee TL;DR (duration, tasks attempted, PRs ready, failures, skipped risky items, crash recoveries)
     - Before/after SonarQube status & exact Tirion token usage/cost
     - "What Went Wrong / Deferred to You" section
     - Optional Discord/Slack webhook POST when configured

Quality requirements:
- Add `tsconfig.json` (strict mode), unit tests using `node:test` (including a real child-process `SIGKILL` crash-and-resume test with zero repeated completed steps and atomic checkpoint verification!), and keep all code clean for SonarQube Cloud (no hardcoded secrets, low cognitive complexity, clean error handling, proper input validation, no unused code).
- Keep the code well-tested and produce coverage (`coverage/lcov.info`) so SonarQube Cloud sees real coverage.
```
