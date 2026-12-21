# Gatekeeper Night Shift

> Autonomous **Omega** multi-agent crew that patrols a repository overnight for **SonarQube Cloud** issues, CI failures, and vulnerable dependencies — delegating safe fixes to headless **Tirion** inside isolated git worktrees, verifying tests and the **SonarQube Quality Gate** before opening Draft PRs, surviving `SIGKILL` crashes mid-job, and delivering an honest **Morning Handover Report**.

Built for the **WeMakeDevs Night Shift Hackathon** (Dec 17–23, 2026), sponsored by **Sonar** and **Future AGI**.

## Status

Phase 0 environment setup is complete. Open **Tirion** in this repository and run the prompt in [TIRION_PROMPT.md](./TIRION_PROMPT.md) so Tirion plans and builds the core multi-agent crew.

## Requirements

- **Node.js `>= 22.18.0`** (on this machine, use Homebrew's `node@22`: `export PATH="/opt/homebrew/opt/node@22/bin:$PATH"`)
- **Tirion CLI** (`tirion`) connected to your chosen model provider
- **Omega CLI** (`@future-agi/omega`)
- **Git** and **GitHub CLI** (`gh`) for worktrees and Draft PRs
- **SonarQube Cloud** project token (`SONAR_TOKEN`) for live issue polling and quality-gate checks

## Setup

```bash
export PATH="/opt/homebrew/opt/node@22/bin:$PATH"
cp .env.example .env
# Fill in SONAR_TOKEN, model key, and target repo settings
npm install
npm run build
npm test
```

## Hackathon Tooling Disclosure

- **Primary coding agent:** **Tirion** (Sonar) — used to plan and build the agent crew and fixes.
- **Agent runtime & orchestration:** **Omega** (`@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory` v1.9.0).
- **Helper AI tools:** Antigravity CLI was used during initial hackathon research, winning-plan drafting, and Phase 0 scaffolding (`package.json`, `tsconfig.json`, `LICENSE`, `.gitignore`, `.env.example`, `sonar-project.properties`, `TIRION_PROMPT.md`, and this README stub).

## License

[MIT](./LICENSE)
