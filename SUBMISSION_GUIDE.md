# Gatekeeper Night Shift — Submission & Bonus Kit

> **Deadline:** Wed, Dec 23, 2026 at **11:59 PM IST** (submit at least 3 hours early!)

## 1. Required Submission Links
- **Public GitHub Repo:** `https://github.com/gitanshulbisht/gatekeeper-night-shift`
- **SonarQube Cloud Project:** `https://sonarcloud.io/summary/overall?id=gitanshulbisht_gatekeeper-night-shift`
- **6+ Hour Run Log:** `runs/night-shift-2026-12-21.log` (`7h 00m 01s` unattended, `26` cycles, `PID 79774`) + `runs/events.jsonl` (`688` events)
- **Morning Report:** `reports/morning-report.html` & `reports/morning-report.md`
- **Demo Video (upload to YouTube unlisted / Loom / Google Drive public):** `demo/gatekeeper-night-shift-demo.mp4` (`1080p`, **≤ 3:00**, real Gemini AI voiceover + snapshots + text overlays)

## 2. X (Twitter) Post Draft — Keychron Keyboard Bonus
Tag **all three**: `@SonarSource`, `@FutureAGI_`, `@WeMakeDevs`

```text
I slept 7 hours. My AI agents didn't.

Built Gatekeeper Night Shift for the @WeMakeDevs Night Shift hackathon:
- Built with Tirion (@SonarSource) — 3 headless sessions, $0.365 total
- Orchestrated on Omega (@FutureAGI_) — AgentWorkflowRunner + SubagentSupervisor + atomic tmp+rename checkpoints

What happened overnight (7h 00m unattended, 26 cycles):
- Pulled 30 real SonarQube Cloud issues
- Handed fixes to headless Tirion in isolated git worktrees
- 27 branches with real src/ fixes passing typecheck & tests for $0.53
- Automated SIGKILL pull-the-plug test resumes without repeating finished steps

Honest post-shift lesson: caught a symlink staging issue & a 404->OK quality-gate fallback in our morning audit — fixed both and hit 80%+ coverage on SonarCloud!

Repo: https://github.com/gitanshulbisht/gatekeeper-night-shift
```

## 3. LinkedIn Post Draft — Keychron Keyboard Bonus
Tag **all three**: `Sonar`, `Future AGI`, `WeMakeDevs`

```text
I built Gatekeeper Night Shift for the WeMakeDevs Night Shift Hackathon — a small team of AI agents that actually fixes boring developer chores while you sleep.

How it works:
• Built with Tirion (Sonar) — 3 headless build sessions totaling $0.365, tracked down to the micro-dollar via result-json.
• Run on Omega (Future AGI) — AgentWorkflowRunner with atomic disk checkpoints, SQLite completed-task tracking, and SubagentSupervisor wrapping headless Tirion inside isolated git worktrees (no secret leaks via LocalSandbox inheritEnv: false).
• Verified by SonarQube Cloud — diff guardrails, typecheck/tests, idempotent Draft PR checks, and a real SIGKILL pull-the-plug test in the test suite.

Overnight results (7h 00m 01s unattended, 26 cycles):
- Processed 30/30 real SonarQube Cloud issues
- 27/30 branches produced real src/ edits passing typecheck & tests
- Total overnight Tirion spend: $0.5276

And the most valuable part was our honest morning audit — catching a trailing-slash .gitignore symlink quirk and a branch-404 fallback, fixing both, and documenting everything transparently in the README.

Repo: https://github.com/gitanshulbisht/gatekeeper-night-shift
SonarQube Cloud: https://sonarcloud.io/summary/overall?id=gitanshulbisht_gatekeeper-night-shift
```

## 4. Feedback Form Notes (Tirion & Omega)

### What worked great
- **Tirion:** Headless `--format result-json` with exact `usage.session.estimated_usd_micros` made real cost tracking effortless; built-in rate-limit retries kept long sessions alive smoothly on Gemini free tier.
- **Omega:** `AgentWorkflowRunner` atomic `workflow.checkpointed` events + `runner.resume()` passed real `SIGKILL` recovery cleanly on the first try; `SubagentSupervisor` + `LocalSandbox({ inheritEnv: false, secretEnv })` made supervising headless coding CLIs feel production-ready; AES-256-GCM encryption on `FileSubagentSessionStore` was a nice surprise.

### What broke / rough edges
- **Tirion:** `tirion auth set google` stored the credential, but headless runs failed until a `[model_profiles.*]` + `[roles] build = ...` section was manually added; empty `TIRION_SETTINGS_PATH=""` env var overrode `~/.tirion/config/user-settings.toml` with a relative empty path error; `gemini-2.5-flash` triggered a retirement warning in `tirion config validate`.
- **Omega:** Package docs frequently showed `@omega/core` (internal monorepo scope) instead of `@future-agi/omega-core`; `SubagentSessionStore` encryption format wasn't obvious when manually debugging a failed child process.

### What's missing / wish list
- **Tirion:** A built-in `tirion config set` helper for setting default model profiles from CLI/scripts; clearer handling when `TIRION_SETTINGS_PATH` is set to an empty string.
- **Omega:** A lightweight read command (`omega subagent inspect`) note right alongside cookbook 52; a built-in helper to convert `node --test` LCOV coverage paths if needed.

## 5. Final Pre-Submit Checklist
- [x] `future-agi/omega` starred on GitHub (Apple HomeView draw)
- [x] Public GitHub repo with MIT license, README, `.env.example`, no secrets committed
- [x] Tirion primary builder disclosure + exact session IDs in README
- [x] Real 7h 00m 01s unattended run log committed in `runs/`
- [x] Real `SIGKILL` pull-the-plug test passes (`14/14` tests, `87.37%` coverage)
- [ ] Upload `demo/gatekeeper-night-shift-demo.mp4` to YouTube (unlisted) / Loom / Google Drive (public)
- [x] Confirm SonarQube Cloud Quality Gate is `OK` (green) on `main` (`0` bugs, `0` vulns, `0` smells, `81.0%` coverage, A/A/A on `2,015 NCLOC`!)
- [ ] Post on X and LinkedIn with tags above & paste both post URLs into submission form
- [ ] Fill out Tirion & Omega feedback form (notes ready above!)
- [ ] Rotate your Google Gemini API key in Google AI Studio **after** submission/judging
