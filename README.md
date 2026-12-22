# Gatekeeper Night Shift

> Autonomous **Omega** multi-agent crew that patrols a repository overnight for **SonarQube Cloud** issues and vulnerable dependencies — delegating bounded fixes to headless **Tirion** inside isolated git worktrees, enforcing diff/test/SonarQube Quality Gate checks before opening Draft PRs, surviving `SIGKILL` crashes mid-job, and delivering an honest **Morning Handover Report**.

Built for the **WeMakeDevs Night Shift Hackathon** (Dec 17–23, 2026), sponsored by **Sonar** and **Future AGI**.

## Architecture

1. **Scout Agent** (`src/agents/scout.ts`) — Polls real **SonarQube Cloud** issues (`/api/issues/search` & `/api/qualitygates/project_status`) and `npm audit --json`. Never fabricates findings.
2. **Planner / Triage Agent** (`src/agents/planner.ts`) — Risk-scores findings and explicitly defers risky paths (`.github/workflows/`, `sonar-project.properties`, `.env`, lockfiles) with honest reasons.
3. **Fixer Supervisor** (`src/agents/fixer.ts` + `src/tirion/runner.ts`) — Creates isolated git worktrees **inside `.nightshift/worktrees/`** (avoiding macOS `/tmp` workspace issues) and supervises headless **Tirion** via **Omega `SubagentSupervisor`**, `createShellSubagentProfile`, `FileSubagentSessionStore`, and `LocalSandbox({ inheritEnv: false, secretEnv: [...] })`. Parses exact `usage.session.estimated_usd_micros` and retries automatically on exit code `75`.
4. **Verifier Agent** (`src/agents/verifier.ts`) — Rejects empty diffs, enforces `MAX_FILES_PER_FIX` / `MAX_DIFF_LINES` / denylist, runs typecheck & tests, commits on idempotent branch `nightshift/<taskKey>`, optionally opens Draft PRs idempotently via `gh pr list` → `gh pr create --draft`, and checks the **SonarQube Quality Gate** (`PENDING_CI` if branch hasn't been scanned yet, rolls back on `ERROR`).
5. **Crash-Safe Omega Workflow** (`src/workflow/nightshift.ts` + `src/workflow/checkpoint.ts`) — Runs every task through **Omega `AgentWorkflowRunner`** (`defineWorkflow`, `inputStep`, `toolStep`, `outputStep`) with `onEvent` writing atomic `.tmp` → `renameSync` checkpoints after every superstep plus a `node:sqlite` completed-task store.
6. **Morning Handover Reporter** (`src/agents/reporter.ts`) — Generates `reports/morning-report.md` and a single-file dark-theme static HTML dashboard `reports/morning-report.html` (with HTML escaping, Coffee TL;DR, SonarQube status, exact Tirion USD cost, crash recoveries, and an honest *"What Went Wrong / Deferred to You"* section), plus optional Discord/Slack webhook delivery.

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
| `npm run report` | Regenerate `reports/morning-report.html` and `reports/morning-report.md` |
| `node dist/index.js demo-crash` | Pull-the-plug recovery demo (prints PID; kill mid-step 3 and re-run to resume) |

## Pull-the-Plug Test (For Judges)

```bash
node dist/index.js demo-crash
# Wait until you see: "Running step 3/4: step3_fix_slow — ... Try: kill -9 <PID>"
kill -9 <PID>

# Restart — completed steps 1 & 2 are skipped via Omega checkpoint resume!
node dist/index.js demo-crash
```

Also verified automatically in [tests/core.test.mjs](./tests/core.test.mjs) via a real child-process `SIGKILL` test.

## Verified 7-Hour Overnight Shift Results

- **Unattended runtime:** **7h 00m 01s** (`2026-12-21T16:52:03Z` → `2026-12-21T23:52:04Z`, `PID 79774`, **26 cycles**, zero manual touches)
- **Logs committed:** [runs/night-shift-2026-12-21.log](./runs/night-shift-2026-12-21.log), [runs/events.jsonl](./runs/events.jsonl) (`688` events), [runs/launcher-2026-12-21T165202Z.log](./runs/launcher-2026-12-21T165202Z.log)
- **Morning Report:** [reports/morning-report.html](./reports/morning-report.html) & [reports/morning-report.md](./reports/morning-report.md)
- **Findings processed:** **`30 / 30`** real SonarQube Cloud issues (`27 / 30` branches had direct `src/` edits across `scout.ts`, `verifier.ts`, and `config.ts`, all passing `typecheck` & `npm test`)
- **Total overnight Tirion spend:** **`$0.5276`** (`4,639,767` input / `20,168` output tokens)

### Honest Post-Shift Audit (Fixed After the Overnight Run)

1. **`node_modules` symlink & live `runs/` staging:** `.gitignore` originally used `node_modules/` (trailing slash), which allowed `git add -A` inside worktrees to stage the `node_modules` symlink and live logs. Fixed by changing `.gitignore` to `node_modules` and explicitly unstaging `runs` and `node_modules` in `src/agents/verifier.ts`.
2. **Branch Quality Gate `404` fallback:** Because `ENABLE_PR_CREATION=false` kept branches local, SonarCloud returned HTTP `404` for unpushed branch names and `SonarClient.fetchQualityGate` fell back to `"OK"`. Fixed in `src/sonar/client.ts` to return `"NONE"` (mapped honestly to `"PENDING_CI"` by `VerifierAgent`).
3. **Security (`S4036`) & Maintainability (`S7773`) remediation + Coverage (`87.37%`):** Applied fixed-path binary resolution (`src/exec.ts`), `Number.parseInt` / `Number.isNaN` across `src/config.ts` and `src/agents/verifier.ts`, and expanded `tests/core.test.mjs` to **14 passing tests (`87.37%` line coverage)** so the **SonarQube Cloud Quality Gate** passes cleanly on `main`.

## Hackathon Tooling Disclosure

- **Primary coding agent (built the project & runs at runtime):** **Tirion** (`0.5.0.983`, `gemini-3.5-flash-lite`)
  - Session `sess_7e3aceedfc21abf7` — Phase 1 foundation modules (`$0.069`)
  - Session `sess_0d53d99b143b10cf` — Phase 2 agents, reporter & CLI (`$0.169`)
  - Session `sess_d33b1f1f9a9334d0` — Hardening `SubagentSupervisor`, `FileSubagentSessionStore`, `verifier.ts` (`$0.126`)
  - **Total Tirion build cost:** ~$0.365 (plus **$0.528** during the 7-hour unattended shift)
- **Agent runtime & orchestration:** **Omega** (`@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory` v1.9.0)
- **Helper AI tools:** Antigravity CLI assisted with hackathon research, Phase 0 scaffolding/ops scripts (`preflight.mjs`, `run-tonight.sh`, `build-demo-video.py`), post-shift audit fixes (`src/exec.ts`, `client.ts`, `verifier.ts`, `config.ts`, `reporter.ts`), and expanding `tests/core.test.mjs`.

## License

[MIT](./LICENSE)
