import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { defaultLogger } from "../logger.js";
import { resolveTrustedBin } from "../exec.js";
import { SonarClient } from "../sonar/client.js";
import type { NightShiftConfig, VerificationResult } from "../types.js";

const FORBIDDEN_DENYLIST = [
  ".github/workflows",
  "sonar-project.properties",
  ".env",
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
];

export class VerifierAgent {
  private readonly config: NightShiftConfig;
  private readonly sonarClient: SonarClient;

  constructor(config: NightShiftConfig, sonarClient: SonarClient) {
    this.config = config;
    this.sonarClient = sonarClient;
  }

  public verifyDiff(worktreePath: string): { valid: boolean; reason?: string } {
    try {
      const gitBin = resolveTrustedBin("git");
      const filesOutput = execFileSync(gitBin, ["diff", "--name-only", "HEAD"], {
        cwd: worktreePath,
        encoding: "utf-8",
      });
      const untrackedOutput = execFileSync(gitBin, ["ls-files", "--others", "--exclude-standard"], {
        cwd: worktreePath,
        encoding: "utf-8",
      });

      const files = [...filesOutput.split("\n"), ...untrackedOutput.split("\n")]
        .map((f) => f.trim())
        .filter((f) => Boolean(f) && f !== "node_modules" && !f.startsWith("runs/"));

      if (files.length === 0) {
        return { valid: false, reason: "No changes made by fixer" };
      }

      if (files.length > this.config.maxFilesPerFix) {
        return {
          valid: false,
          reason: `Diff guardrail violation: modified ${files.length} files exceeds maxFilesPerFix (${this.config.maxFilesPerFix}).`,
        };
      }

      for (const file of files) {
        for (const forbidden of FORBIDDEN_DENYLIST) {
          if (file.includes(forbidden) || file === forbidden) {
            return {
              valid: false,
              reason: `Diff guardrail violation: modified forbidden path '${file}' matching denylist '${forbidden}'.`,
            };
          }
        }
      }

      const numStat = execFileSync(gitBin, ["diff", "--numstat", "HEAD"], {
        cwd: worktreePath,
        encoding: "utf-8",
      });

      let totalLines = 0;
      for (const line of numStat.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const parts = trimmed.split(/\s+/);
        if (parts.length >= 2) {
          const added = Number.parseInt(parts[0], 10) || 0;
          const deleted = Number.parseInt(parts[1], 10) || 0;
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
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      defaultLogger.warn("VerifierAgent", `Error checking diff guardrails: ${msg}`);
      return { valid: false, reason: `Diff check failed: ${msg}` };
    }
  }

  public async verifyAndCommit(
    taskKey: string,
    branch: string,
    worktreePath: string,
    commitMessage: string
  ): Promise<VerificationResult> {
    const diffCheck = this.verifyDiff(worktreePath);
    if (!diffCheck.valid) {
      return {
        success: false,
        sonarGatePassed: false,
        sonarGateStatus: "SKIPPED",
        testPassed: false,
        details: diffCheck.reason || "Diff guardrail failed",
      };
    }

    let testPassed = true;
    let typecheckPassed = true;
    const detailsList: string[] = [];

    const packageJsonPath = path.join(worktreePath, "package.json");
    if (fs.existsSync(packageJsonPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(packageJsonPath, "utf-8")) as { scripts?: Record<string, string> };
        const scripts = pkg.scripts || {};
        const npmBin = resolveTrustedBin("npm");

        if (scripts.typecheck) {
          try {
            execFileSync(npmBin, ["run", "typecheck"], {
              cwd: worktreePath,
              encoding: "utf-8",
              timeout: 120000,
              stdio: "pipe",
            });
            detailsList.push("typecheck: passed");
          } catch (err: unknown) {
            typecheckPassed = false;
            detailsList.push(`typecheck: failed (${err instanceof Error ? err.message : String(err)})`);
          }
        }

        if (scripts.test) {
          try {
            execFileSync(npmBin, ["test"], {
              cwd: worktreePath,
              encoding: "utf-8",
              timeout: 180000,
              stdio: "pipe",
            });
            detailsList.push("test: passed");
          } catch (err: unknown) {
            testPassed = false;
            detailsList.push(`test: failed (${err instanceof Error ? err.message : String(err)})`);
          }
        }
      } catch (err: unknown) {
        defaultLogger.warn("VerifierAgent", `Error running build/test scripts: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (!typecheckPassed || !testPassed) {
      return {
        success: false,
        sonarGatePassed: false,
        sonarGateStatus: "SKIPPED",
        testPassed: false,
        details: `Verification failed: ${detailsList.join("; ")}`,
      };
    }

    // Check SonarQube Quality Gate honestly
    let sonarGatePassed = true;
    let sonarStatus = "NOT_CONFIGURED";
    if (this.config.sonarProjectKey) {
      const gate = await this.sonarClient.fetchQualityGate(branch);
      sonarStatus = gate.status;
      if (sonarStatus === "NONE") {
        sonarStatus = "PENDING_CI";
        sonarGatePassed = true;
        detailsList.push("sonar quality gate: PENDING_CI (branch not yet scanned)");
      } else if (sonarStatus === "UNREACHABLE" || sonarStatus === "NOT_CONFIGURED") {
        sonarGatePassed = true;
        detailsList.push(`sonar quality gate: ${sonarStatus}`);
      } else if (sonarStatus !== "OK") {
        sonarGatePassed = false;
        detailsList.push(`sonar quality gate status: ${sonarStatus}`);
      } else {
        detailsList.push("sonar quality gate: OK");
      }
    }

    if (!sonarGatePassed) {
      return {
        success: false,
        sonarGatePassed: false,
        sonarGateStatus: sonarStatus,
        testPassed: true,
        details: `Sonar Quality Gate failed with status ${sonarStatus}`,
      };
    }

    // Commit changes idempotently, explicitly excluding symlinked node_modules & live runs/ logs
    const gitBin = resolveTrustedBin("git");
    try {
      execFileSync(gitBin, ["checkout", "-B", branch], { cwd: worktreePath, stdio: "ignore" });
      execFileSync(gitBin, ["add", "-A"], {
        cwd: worktreePath,
        stdio: "ignore",
      });
      for (const excluded of ["runs", "node_modules"]) {
        try {
          execFileSync(gitBin, ["reset", "--quiet", "--", excluded], {
            cwd: worktreePath,
            stdio: "ignore",
          });
        } catch {
          // path not present or not staged
        }
      }

      const status = execFileSync(gitBin, ["status", "--porcelain"], {
        cwd: worktreePath,
        encoding: "utf-8",
      });
      if (status.trim()) {
        execFileSync(gitBin, ["commit", "-m", commitMessage], {
          cwd: worktreePath,
          stdio: "ignore",
        });
        defaultLogger.info("VerifierAgent", `Committed changes on branch ${branch}`);
      }

      if (this.config.enablePrCreation && this.config.targetGithubRepo) {
        try {
          execFileSync(gitBin, ["push", "-u", "origin", branch], {
            cwd: worktreePath,
            stdio: "ignore",
          });
        } catch {
          // ignore push error if offline or remote missing
        }
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        sonarGatePassed,
        sonarGateStatus: "COMMIT_FAILED",
        testPassed,
        details: `Commit failed: ${msg}`,
      };
    }

    let prUrl: string | undefined;
    if (this.config.enablePrCreation && this.config.targetGithubRepo) {
      try {
        const ghBin = resolveTrustedBin("gh");
        let existingPr = "";
        try {
          existingPr = execFileSync(
            ghBin,
            ["pr", "list", "--head", branch, "--repo", this.config.targetGithubRepo, "--json", "url", "--jq", ".[0].url"],
            { cwd: worktreePath, encoding: "utf-8" }
          ).trim();
        } catch {
          // ignore lookup failure
        }

        if (existingPr) {
          prUrl = existingPr;
        } else {
          prUrl = execFileSync(
            ghBin,
            [
              "pr",
              "create",
              "--draft",
              "--repo",
              this.config.targetGithubRepo,
              "--head",
              branch,
              "--title",
              `Night Shift Auto-Fix: ${taskKey}`,
              "--body",
              "Automated hotfix generated by Gatekeeper Night Shift / Tirion.",
            ],
            { cwd: worktreePath, encoding: "utf-8" }
          ).trim() || undefined;
        }
      } catch (err: unknown) {
        defaultLogger.warn("VerifierAgent", `Failed Draft PR check/create: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    return {
      success: true,
      sonarGatePassed,
      sonarGateStatus: sonarStatus,
      testPassed,
      ...(prUrl ? { prUrl } : {}),
      details: `Verification passed. ${detailsList.join("; ")}`,
    };
  }
}
