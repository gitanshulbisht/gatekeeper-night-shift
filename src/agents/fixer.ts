import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { defaultLogger } from "../logger.js";
import { resolveTrustedBin } from "../exec.js";
import { runTirionFix } from "../tirion/runner.js";
import type { FixAttemptResult, NightShiftConfig } from "../types.js";

export class FixerAgent {
  private readonly config: NightShiftConfig;

  constructor(config: NightShiftConfig) {
    this.config = config;
  }

  public getWorktreePath(taskKey: string): string {
    const sanitized = taskKey.replaceAll(/[^a-zA-Z0-9_-]/g, "_");
    return path.resolve(this.config.targetRepoPath, ".nightshift", "worktrees", sanitized);
  }

  public getBranchName(taskKey: string): string {
    const sanitized = taskKey.replaceAll(/[^a-zA-Z0-9_-]/g, "_");
    return `nightshift/${sanitized}`;
  }

  public async setupWorktree(taskKey: string): Promise<string> {
    const worktreePath = this.getWorktreePath(taskKey);
    const branch = this.getBranchName(taskKey);
    const parentDir = path.dirname(worktreePath);
    const gitBin = resolveTrustedBin("git");

    if (!fs.existsSync(parentDir)) {
      fs.mkdirSync(parentDir, { recursive: true });
    }

    try {
      if (fs.existsSync(worktreePath)) {
        defaultLogger.info("FixerAgent", `Worktree already exists at ${worktreePath}. Reusing...`);
        return worktreePath;
      }

      let branchExists = false;
      try {
        const branches = execFileSync(gitBin, ["branch", "--list", branch], {
          cwd: this.config.targetRepoPath,
          encoding: "utf-8",
        });
        branchExists = branches.includes(branch);
      } catch {
        // ignore branch lookup errors
      }

      if (branchExists) {
        defaultLogger.info("FixerAgent", `Branch ${branch} already exists. Creating worktree pointing to it...`);
        execFileSync(gitBin, ["worktree", "add", worktreePath, branch], {
          cwd: this.config.targetRepoPath,
          stdio: "inherit",
        });
      } else {
        defaultLogger.info("FixerAgent", `Creating new worktree and branch ${branch} at ${worktreePath}...`);
        execFileSync(gitBin, ["worktree", "add", "-b", branch, worktreePath, "HEAD"], {
          cwd: this.config.targetRepoPath,
          stdio: "inherit",
        });
      }

      const srcModules = path.resolve(this.config.targetRepoPath, "node_modules");
      const dstModules = path.join(worktreePath, "node_modules");
      if (fs.existsSync(srcModules) && !fs.existsSync(dstModules)) {
        fs.symlinkSync(srcModules, dstModules, "dir");
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      defaultLogger.error("FixerAgent", `Failed to setup worktree for ${taskKey}: ${msg}`);
      throw err;
    }

    return worktreePath;
  }

  public async runFix(
    taskKey: string,
    prompt: string
  ): Promise<{ worktreePath: string; branch: string; result: FixAttemptResult }> {
    const worktreePath = await this.setupWorktree(taskKey);
    const branch = this.getBranchName(taskKey);
    const result = await runTirionFix(this.config, worktreePath, prompt);
    return { worktreePath, branch, result };
  }

  public cleanupWorktree(taskKey: string, rollBack = false): void {
    const worktreePath = this.getWorktreePath(taskKey);
    const branch = this.getBranchName(taskKey);
    const gitBin = resolveTrustedBin("git");

    try {
      defaultLogger.info(
        "FixerAgent",
        rollBack
          ? `Rolling back worktree and branch for ${taskKey}...`
          : `Removing worktree reference for ${taskKey}...`
      );
      try {
        execFileSync(gitBin, ["worktree", "remove", "--force", worktreePath], {
          cwd: this.config.targetRepoPath,
          stdio: "ignore",
        });
      } catch {
        // ignore missing worktree
      }
      if (rollBack) {
        try {
          execFileSync(gitBin, ["branch", "-D", branch], {
            cwd: this.config.targetRepoPath,
            stdio: "ignore",
          });
        } catch {
          // ignore missing branch
        }
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      defaultLogger.warn("FixerAgent", `Error cleaning up worktree ${taskKey}: ${msg}`);
    }
  }
}
