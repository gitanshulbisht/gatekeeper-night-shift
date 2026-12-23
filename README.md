# Gatekeeper Night Shift

> Autonomous **Omega** multi-agent crew that patrols a repository overnight for **SonarQube Cloud** issues and vulnerable dependencies — delegating bounded fixes to headless **Tirion** inside isolated git worktrees, enforcing diff/test/SonarQube Quality Gate checks before opening Draft PRs, surviving `SIGKILL` crashes mid-job, and delivering an honest **Morning Handover Report**.

Built for the **WeMakeDevs Night Shift Hackathon** (Dec 17–23, 2026), sponsored by **Sonar** and **Future AGI**.

- **SonarQube Cloud Quality Gate:** **`OK` (GREEN)** — [sonarcloud.io/summary/overall?id=gitanshulbisht_gatekeeper-night-shift](https://sonarcloud.io/summary/overall?id=gitanshulbisht_gatekeeper-night-shift) (`2,015 NCLOC`, `0` bugs, `0` vulnerabilities, `0` code smells, `0` security hotspots, `0.0%` duplication, **`81.0%` coverage**, A / A / A ratings)
- **Verified 7-Hour Unattended Run Log:** [runs/night-shift-2026-12-21.log](./runs/night-shift-2026-12-21.log) & [runs/events.jsonl](./runs/events.jsonl)
- **Morning Report:** [reports/morning-report.html](./reports/morning-report.html) & [reports/morning-report.md](./reports/morning-report.md)

## What Chore It Solves & How It Works

Gatekeeper Night Shift takes care of recurring overnight tech debt and code-quality remediation: triaging and fixing open **SonarQube Cloud** issues and `npm audit` vulnerabilities without touching `main` or risking unsafe edits.

### Agent Team & Handoffs (Orchestrated on Omega `v1.9.0`)

1. **Scout Agent** (`src/agents/scout.ts`) — Polls real open issues (`resolved=false`) and Quality Gate status from the **SonarQube Cloud API**, plus `npm audit --json`. Never fabricates findings.
2. **Planner / Triage Agent** (`src/agents/planner.ts`) — Scores risk, explicitly defers protected paths (`.github/workflows/`, `sonar-project.properties`, `.env`, auth/secret files, lockfiles) with honest reasons, and caps each cycle at `MAX_TASKS_PER_CYCLE` (`3`). Completed task keys are filtered out before capping so successive cycles advance through all pending issues.
3. **Fixer Supervisor** (`src/agents/fixer.ts` + `src/tirion/runner.ts`) — Creates an isolated git worktree **inside `.nightshift/worktrees/<taskId>`** (avoiding macOS `/tmp` → `/private/tmp` workspace-boundary issues) and invokes headless **Tirion** via **Omega's `SubagentSupervisor`**, `createShellSubagentProfile`, `FileSubagentSessionStore` (AES-256-GCM encrypted), and `LocalSandbox({ inheritEnv: false, secretEnv: [...] })`. Parses exact token and micro-dollar cost telemetry (`usage.session.estimated_usd_micros`) and `outcome.status` from `result-json`, retrying automatically up to 2 times on exit code `75`.
4. **Verifier Agent** (`src/agents/verifier.ts`) — Rejects empty diffs, enforces `MAX_FILES_PER_FIX`, `MAX_DIFF_LINES`, and the forbidden path denylist, runs typecheck & tests using fixed trusted binary paths (`src/exec.ts`), commits on an idempotent branch `nightshift/<taskKey>` (explicitly excluding `runs/` and `node_modules`), checks the **SonarQube Quality Gate** (honestly reporting `PENDING_CI` for unpushed branches and blocking on `ERROR`), and opens **Draft PRs** idempotently via `gh pr list` → `gh pr create --draft` (never auto-merging to `main`).
5. **Handover Reporter** (`src/agents/reporter.ts`) — Generates `reports/morning-report.md` and a single-file dark-theme static HTML dashboard `reports/morning-report.html` (with HTML escaping, shift duration from `events.jsonl`, exact Tirion USD cost, crash-recovery count, task outcomes, and an honest *"What Went Wrong / Deferred to You"* section), plus optional Discord/Slack webhook delivery.

### How It Uses Tirion & SonarQube

- **Built primarily with Tirion** across 3 headless sessions (`sess_7e3aceedfc21abf7`, `sess_0d53d99b143b10cf`, `sess_d33b1f1f9a9334d0`; **`$0.365` total**).
- **Runtime delegation:** Omega hands every code edit to headless **Tirion** (`tirion --prompt ... --format result-json --prompt-permission-mode fail-on-ask`).
- **End-to-end SonarQube loop (`Best` tier):** Scout reads SonarQube Cloud issues → Tirion writes fixes in isolated worktrees → Verifier runs typecheck/tests + checks SonarQube Quality Gate before opening Draft PRs → GitHub Actions scans `main` and PRs with LCOV coverage (`81.0%` on `2,015 NCLOC`, `Quality Gate: OK`).

### How Crash Recovery Works (Pull-the-Plug Test)

- Every task pipeline and `demo-crash` executes inside **Omega's `AgentWorkflowRunner`** (`defineWorkflow`, `inputStep`, `toolStep`, `outputStep`), whose `onEvent` handler writes **atomic `.tmp` → `fs.renameSync` checkpoints** after every superstep (`workflow.checkpointed`), backed by a `node:sqlite` completed-task store (`.nightshift/state/state.sqlite`).
- On restart after `SIGKILL` (`kill -9`), completed steps and tasks are skipped cleanly via `runner.resume(...)` and execution resumes from the last saved checkpoint without repeating work or duplicating PRs.

## Requirements

- **Node.js `>= 22.18.0`** (on macOS with Homebrew `node@22`: `export PATH="/opt/homebrew/opt/node@22/bin:$HOME/.local/bin:$PATH"`)
- **Tirion CLI** (`tirion`) configured with a model provider
- **Omega CLI** (`@future-agi/omega@1.9.0`)
- **Git** and **GitHub CLI** (`gh`) for Draft PRs
- **SonarQube Cloud** project & `SONAR_TOKEN`

## Setup & Usage

```bash
export PATH="/opt/homebrew/opt/node@22/bin:$HOME/.local/bin:$PATH"
cp .env.example .env
# Set SONAR_TOKEN, SONAR_ORG, SONAR_PROJECT_KEY, OMEGA_MODEL, and model API key
npm install
npm run preflight
npm run typecheck
npm run build
npm test
```

### Run Commands

| Command | Description |
| --- | --- |
| `npm run once` | Run one full Scout → Planner → Omega/Tirion → Verifier cycle + Morning Report |
| `npm run shift` | Run unattended scheduled cycles for `SHIFT_DURATION_HOURS` |
| `npm run tonight` | Preflight + `caffeinate -i npm run shift` (prevents macOS sleep during 6h+ overnight runs) |
| `npm run report` | Regenerate `reports/morning-report.html` and `reports/morning-report.md` from `runs/events.jsonl` & `state.sqlite` |
| `node dist/index.js demo-crash` | Pull-the-plug recovery demo (prints PID; kill mid-step 3 and re-run to resume) |

### Pull-the-Plug Test (For Judges)

```bash
node dist/index.js demo-crash
# Wait until you see: "Running step 3/4: step3_fix_slow — ... Try: kill -9 <PID>"
kill -9 <PID>

# Restart — completed steps 1 & 2 are skipped via Omega checkpoint resume!
node dist/index.js demo-crash
```

Also verified automatically in [tests/core.test.mjs](./tests/core.test.mjs) via a real child-process `SIGKILL` test (**`14 / 14` tests passing**, `87.37%` local line coverage / `81.0%` reported on SonarQube Cloud).

## Morning Report & Verified 7-Hour Overnight Shift

- **Unattended runtime:** **7h 00m 01s** (`2026-12-21T16:52:03.586Z` → `2026-12-21T23:52:04.590Z`, `PID 79774`, **26 cycles**, zero manual touches)
- **Logs committed:** [runs/night-shift-2026-12-21.log](./runs/night-shift-2026-12-21.log), [runs/events.jsonl](./runs/events.jsonl) (`688` pure shift events), [runs/launcher-2026-12-21T165202Z.log](./runs/launcher-2026-12-21T165202Z.log)
- **Morning Report:** [reports/morning-report.html](./reports/morning-report.html) & [reports/morning-report.md](./reports/morning-report.md)
- **Findings processed:** **`30 / 30`** real SonarQube Cloud issues (`27 / 30` branches had direct `src/` edits across `scout.ts`, `verifier.ts`, and `config.ts`, all passing `typecheck` & `npm test`)
- **Total overnight Tirion spend:** **`$0.5276`** (`4,639,767` input / `20,168` output tokens) — tracked to the micro-dollar via `result-json`
- **Crash recoveries during overnight shift:** `0` (separate `SIGKILL` pull-the-plug test verified in `tests/core.test.mjs`)

### Honest Post-Shift Audit ("What Went Wrong" — Fixed on `main`)

1. **`node_modules` symlink & live `runs/` staging:** `.gitignore` originally used `node_modules/` (trailing slash), which let `git add -A` inside worktrees stage the `node_modules` symlink and live `runs/` logs alongside Tirion's `src/` fixes. Fixed by changing `.gitignore` to `node_modules` and explicitly unstaging `runs` and `node_modules` in `src/agents/verifier.ts`.
2. **Branch Quality Gate `404` fallback:** Because `ENABLE_PR_CREATION=false` kept branches local, SonarQube Cloud returned HTTP `404` for unpushed branch names and the original `SonarClient.fetchQualityGate` caught the 404 and returned `"OK"`, making the initial report say `After: OK` instead of `PENDING_CI`. Fixed in `src/sonar/client.ts` to return `"NONE"` (mapped honestly to `"PENDING_CI"` by `VerifierAgent`).
3. **Security (`S4036`) & Maintainability (`S7773`) remediation + Coverage (`81.0%`):** Applied fixed-path binary resolution (`src/exec.ts`), `Number.parseInt` / `Number.isNaN` across `src/config.ts` and `src/agents/verifier.ts`, and expanded `tests/core.test.mjs` to **14 passing tests**, turning the **SonarQube Cloud Quality Gate** cleanly **`OK`** (`0` bugs, `0` vulnerabilities, `0` code smells, `81.0%` coverage).

## Feedback on Tirion & Omega

### Tirion (`0.5.0.983`)
- **What worked great:** Headless mode (`--prompt ... --format result-json --timeout ... --prompt-permission-mode fail-on-ask`) is ideal for agent-to-agent orchestration; exact cost telemetry (`usage.session.estimated_usd_micros`) and `outcome.status` made real budget reporting effortless; automatic provider retries on Gemini free-tier rate limits and transient 5xx errors kept multi-minute sessions alive; `tirion doctor --json` and `tirion config validate` were genuinely helpful.
- **What broke / rough edges:** `tirion auth set google` saved credentials, but headless runs still failed with *"no provider is configured"* until `[model_profiles.*]` and `[roles] build = ...` were manually added to `~/.tirion/config/user-settings.toml`; passing an empty `TIRION_SETTINGS_PATH=""` env var overrode the default settings path with an empty relative path error; `gemini-2.5-flash` triggered a retirement warning and `gemini-3.5-flash` hit a 5 RPM free-tier limit (switching to `gemini-3.5-flash-lite` solved both).
- **What's missing / wish list:** A CLI command (e.g., `tirion config set-default-model <profile> <model>`) so headless/CI setup doesn't require hand-editing TOML; treating empty `TIRION_SETTINGS_PATH=""` as unset; highlighting the macOS `/tmp` → `/private/tmp` workspace boundary note prominently in `tirion doctor` when relevant.

### Omega (`1.9.0`)
- **What worked great:** `AgentWorkflowRunner` with `onEvent` (`workflow.checkpointed`) + `runner.resume()` made crash-safe atomic checkpointing clean and reliable — our real child-process `SIGKILL` pull-the-plug test passed on the first run with zero repeated completed steps; `SubagentSupervisor` + `createShellSubagentProfile` + `LocalSandbox({ inheritEnv: false, secretEnv })` made supervising headless Tirion clean and secret-safe; default AES-256-GCM encryption on `FileSubagentSessionStore` is a thoughtful security touch; cookbook recipes 39, 41, 46, and 52 were directly usable with v1.9.0.
- **What broke / rough edges:** Several docs and cookbook snippets imported from `@omega/core` (internal monorepo alias) instead of the published `@future-agi/omega-core` npm package; because `FileSubagentSessionStore` encrypts its JSON file by default, inspecting a failed child session's stderr/stdout while debugging required writing a small Node script using the SDK class.
- **What's missing / wish list:** A quick snippet in cookbook 52 showing how to inspect an encrypted `FileSubagentSessionStore` record when a subprocess fails; standardizing all public docs/cookbook imports strictly to `@future-agi/omega-core`; a documented pattern for mapping Node's `--experimental-test-coverage` LCOV paths (`dist/*.js` → `src/*.ts`) for CI tools like SonarQube Cloud.

## Hackathon Tooling Disclosure

*(Required per the official Night Shift FAQ: "Can I use other AI coding tools? Yes, but Tirion has to be the main tool you build with. List any other tools you used in your README.")*

- **Primary coding agent (built the project & runs at runtime):** **Tirion** (`0.5.0.983`, `gemini-3.5-flash-lite`)
  - Session `sess_7e3aceedfc21abf7` — Phase 1 foundation modules (`$0.069`)
  - Session `sess_0d53d99b143b10cf` — Phase 2 agents, reporter & CLI (`$0.169`)
  - Session `sess_d33b1f1f9a9334d0` — Hardening `SubagentSupervisor`, `FileSubagentSessionStore`, `verifier.ts` (`$0.126`)
  - **Total Tirion build cost:** ~$0.365 (plus **$0.5276** during the 7-hour unattended shift)
- **Agent runtime & orchestration:** **Omega** (`@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory` v1.9.0)
- **Helper AI tools:** Antigravity CLI assisted with hackathon research, Phase 0 scaffolding/ops scripts (`preflight.mjs`, `run-tonight.sh`, `build-demo-video.py`), post-shift audit fixes (`src/exec.ts`, `client.ts`, `verifier.ts`, `config.ts`, `reporter.ts`), and expanding `tests/core.test.mjs`.

## License

[MIT](./LICENSE)
