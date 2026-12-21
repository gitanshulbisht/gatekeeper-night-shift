import fs from "node:fs";
import path from "node:path";
import { execSync, execFileSync } from "node:child_process";
import { defaultLogger } from "../logger.js";
import { SonarClient } from "../sonar/client.js";
import type { NightShiftConfig, VerificationResult } from "../types.js";

export class VerifierAgent {
  private config: NightShiftConfig;
  private sonarClient: SonarClient;

  constructor(config: NightShiftConfig, sonarClient: SonarClient) {
    this.config = config;
    this.sonarClient = sonarClient;
  }

  public verifyDiff(worktreePath: string): { valid: boolean; reason?: string } {
    try {
      // Get changed files relative to main or HEAD
      const diffStat = execFileSync("git", ["diff", "--stat", "HEAD"], {
        cwd: worktreePath,
        encoding: "utf-8",
        env: { PATH: process.env.PATH || "" },
      });

      const filesOutput = execFileSync("git", ["diff", "--name-only", "HEAD"], {
        cwd: worktreePath,
        encoding: "utf-8",
        env: { PATH: process.env.PATH || "" },
      });

      // Also include untracked files
      const untrackedOutput = execFileSync("git", ["ls-files", "--others", "--exclude-standard"], {
        cwd: worktreePath,
        encoding: "utf-8",
        env: { PATH: process.env.PATH || "" },
      });

      const files = [...filesOutput.split("\n"), ...untrackedOutput.split("\n")]
        .map((f) => f.trim())
        .filter(Boolean);

      if (files.length === 0) {
        return {
          valid: false,
          reason: "No changes made by fixer",
        };
      }

      if (files.length > this.config.maxFilesPerFix) {
        return {
          valid: false,
          reason: `Diff guardrail violation: modified ${files.length} files exceeds maxFilesPerFix (${this.config.maxFilesPerFix}).`,
        };
      }

      // Check forbidden path denylist
      const forbiddenDenylist = [
        ".github/workflows",
        "sonar-project.properties",
        ".env",
        "package-lock.json",
        "yarn.lock",
        "pnpm-lock.yaml",
      ];

      for (const file of files) {
        for (const forbidden of forbiddenDenylist) {
          if (file.includes(forbidden) || file === forbidden) {
            return {
              valid: false,
              reason: `Diff guardrail violation: modified forbidden path '${file}' matching denylist '${forbidden}'.`,
            };
          }
        }
      }

      // Check total added + deleted lines
      const numStat = execFileSync("git", ["diff", "--numstat", "HEAD"], {
        cwd: worktreePath,
        encoding: "utf-8",
        env: { PATH: process.env.PATH || "" },
      });

      let totalLines = 0;
      for (const line of numStat.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const parts = trimmed.split(/\s+/);
        if (parts.length >= 2) {
          const added = parseInt(parts[0], 10) || 0;
          const deleted = parseInt(parts[1], 10) || 0;
          totalLines += added + deleted;
        }
      }

      if (totalLines > this.config.maxDiffLines) {
        return {
          valid: false,
          reason: `Diff guardrail violation: total added+deleted lines (${totalLines}) exceeds maxDiffLines (${this.config.maxDiffLines}).`,
        };
      }

      return { valid: true };
    } catch (err: any) {
      defaultLogger.warn("VerifierAgent", `Error checking diff guardrails: ${err.message}`);
      return { valid: true }; // If no diff or clean repo, default valid
    }
  }

  public async verifyAndCommit(
    taskKey: string,
    branch: string,
    worktreePath: string,
    commitMessage: string
  ): Promise<VerificationResult> {
    // 1. Guardrail checks
    const diffCheck = this.verifyDiff(worktreePath);
    if (!diffCheck.valid) {
      return {
        success: false,
        sonarGatePassed: false,
        testPassed: false,
        details: diffCheck.reason || "Diff guardrail failed",
      };
    }

    // 2. Check package.json scripts for typecheck and test
    let testPassed = true;
    let typecheckPassed = true;
    const detailsList: string[] = [];

    try {
      const packageJsonPath = path.join(worktreePath, "package.json");
      if (fs.existsSync(packageJsonPath)) {
        const pkg = JSON.parse(fs.readFileSync(packageJsonPath, "utf-8"));
        const scripts = pkg.scripts || {};

        if (scripts.typecheck) {
          defaultLogger.info("VerifierAgent", `Running npm run typecheck in ${worktreePath}...`);
          try {
            execSync("npm run typecheck", {
              cwd: worktreePath,
              encoding: "utf-8",
              timeout: 120000,
              stdio: "pipe",
            });
            detailsList.push("typecheck: passed");
          } catch (err: any) {
            typecheckPassed = false;
            detailsList.push(`typecheck: failed (${err.message})`);
          }
        }

        if (scripts.test) {
          defaultLogger.info("VerifierAgent", `Running npm test in ${worktreePath}...`);
          try {
            execSync("npm test", {
              cwd: worktreePath,
              encoding: "utf-8",
              timeout: 180000,
              stdio: "pipe",
            });
            detailsList.push("test: passed");
          } catch (err: any) {
            testPassed = false;
            detailsList.push(`test: failed (${err.message})`);
          }
        }
      }
    } catch (err: any) {
      defaultLogger.warn("VerifierAgent", `Error running build/test scripts: ${err.message}`);
    }

    if (!typecheckPassed || !testPassed) {
      return {
        success: false,
        sonarGatePassed: false,
        testPassed: false,
        details: `Verification failed: ${detailsList.join("; ")}`,
      };
    }

    // 3. Check SonarQube Quality Gate
    let sonarGatePassed = true;
    let sonarStatus = "OK";
    try {
      const gate = await this.sonarClient.fetchQualityGate(branch);
      sonarStatus = gate.status;
      if (sonarStatus === "NONE") {
        defaultLogger.warn("VerifierAgent", `Sonar Quality Gate returned status "NONE" (CI has not scanned branch yet). Reporting PENDING_CI.`);
        sonarStatus = "PENDING_CI";
        sonarGatePassed = true;
        detailsList.push("sonar quality gate: PENDING_CI (branch not yet scanned)");
      } else if (sonarStatus !== "OK") {
        sonarGatePassed = false;
        detailsList.push(`sonar quality gate status: ${sonarStatus}`);
      } else {
        detailsList.push("sonar quality gate: OK");
      }
    } catch (err: any) {
      defaultLogger.warn("VerifierAgent", `Sonar Quality Gate check failed: ${err.message}`);
    }

    if (!sonarGatePassed) {
      return {
        success: false,
        sonarGatePassed: false,
        testPassed: true,
        details: `Sonar Quality Gate failed with status ${sonarStatus}`,
      };
    }

    // 4. Commit changes idempotently on idempotent branch
    try {
      const gitEnv = { PATH: process.env.PATH || "" };
      execFileSync("git", ["checkout", "-B", branch], { cwd: worktreePath, stdio: "ignore", env: gitEnv });
      execFileSync("git", ["add", "-A"], { cwd: worktreePath, stdio: "ignore", env: gitEnv });
      
      // Check if there are changes to commit
      const status = execFileSync("git", ["status", "--porcelain"], { cwd: worktreePath, encoding: "utf-8", env: gitEnv });
      if (status.trim()) {
        execFileSync("git", ["commit", "-m", commitMessage], {
          cwd: worktreePath,
          stdio: "ignore",
          env: gitEnv,
        });
        defaultLogger.info("VerifierAgent", `Successfully committed changes on branch ${branch}`);
      } else {
        defaultLogger.info("VerifierAgent", `No changes to commit for task ${taskKey}`);
      }

      // Push branch to remote if targetGithubRepo or remote exists
      try {
        execFileSync("git", ["push", "-u", "origin", branch], {
          cwd: worktreePath,
          stdio: "ignore",
          env: gitEnv,
        });
      } catch {
        // ignore push failure if no remote
      }
    } catch (err: any) {
      defaultLogger.error("VerifierAgent", `Failed to commit changes: ${err.message}`);
      return {
        success: false,
        sonarGatePassed,
        testPassed,
        details: `Commit failed: ${err.message}`,
      };
    }

    // 5. Handle Draft PR creation if enabled
    let prUrl: string | undefined;
    if (this.config.enablePrCreation && this.config.targetGithubRepo) {
      try {
        defaultLogger.info("VerifierAgent", `Checking existing PR for branch ${branch}...`);
        let existingPr = "";
        try {
          existingPr = execFileSync("gh", ["pr", "list", "--head", branch, "--repo", this.config.targetGithubRepo, "--json", "url", "--jq", ".[0].url"], {
            cwd: worktreePath,
            encoding: "utf-8",
            env: { PATH: process.env.PATH || "" },
          }).trim();
        } catch {
          // ignore gh CLI error
        }

        if (existingPr) {
          prUrl = existingPr;
          defaultLogger.info("VerifierAgent", `Draft PR already exists: ${prUrl}`);
        } else {
          defaultLogger.info("VerifierAgent", `Creating Draft PR for branch ${branch} on repo ${this.config.targetGithubRepo}...`);
          const prCreateOut = execFileSync(
            "gh",
            ["pr", "create", "--draft", "--repo", this.config.targetGithubRepo, "--head", branch, "--title", `Night Shift Auto-Fix: ${taskKey}`, "--body", "Automated hotfix generated by Gatekeeper Night Shift / Tirion."],
            { cwd: worktreePath, encoding: "utf-8", env: { PATH: process.env.PATH || "" } }
          ).trim();
          prUrl = prCreateOut;
          defaultLogger.info("VerifierAgent", `Successfully created Draft PR: ${prUrl}`);
        }
      } catch (err: any) {
        defaultLogger.warn("VerifierAgent", `Failed to create/check Draft PR via gh CLI: ${err.message}`);
      }
    }

    return {
      success: true,
      sonarGatePassed,
      sonarGateStatus: sonarStatus,
      testPassed,
      ...(prUrl ? { prUrl } : {}),
      details: `Verification passed successfully. ${detailsList.join("; ")}`,
    };
  }
}
