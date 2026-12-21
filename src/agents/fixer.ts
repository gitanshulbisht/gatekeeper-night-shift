import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { defaultLogger } from "../logger.js";
import { runTirionFix } from "../tirion/runner.js";
import type { FixAttemptResult, NightShiftConfig } from "../types.js";

export class FixerAgent {
  private config: NightShiftConfig;

  constructor(config: NightShiftConfig) {
    this.config = config;
  }

  public getWorktreePath(taskKey: string): string {
    const sanitized = taskKey.replace(/[^a-zA-Z0-9_-]/g, "_");
    return path.resolve(this.config.targetRepoPath, ".nightshift", "worktrees", sanitized);
  }

  public getBranchName(taskKey: string): string {
    const sanitized = taskKey.replace(/[^a-zA-Z0-9_-]/g, "_");
    return `nightshift/${sanitized}`;
  }

  public async setupWorktree(taskKey: string): Promise<string> {
    const worktreePath = this.getWorktreePath(taskKey);
    const branch = this.getBranchName(taskKey);
    const parentDir = path.dirname(worktreePath);

    if (!fs.existsSync(parentDir)) {
      fs.mkdirSync(parentDir, { recursive: true });
    }

    try {
      // Check if worktree already exists
      if (fs.existsSync(worktreePath)) {
        defaultLogger.info("FixerAgent", `Worktree already exists at ${worktreePath}. Reusing...`);
        return worktreePath;
      }

      // Check if branch already exists in repo
      let branchExists = false;
      try {
        const branches = execSync("git branch --list " + branch, {
          cwd: this.config.targetRepoPath,
          encoding: "utf-8",
        });
        branchExists = branches.includes(branch);
      } catch {
        // ignore
      }

      if (branchExists) {
        defaultLogger.info("FixerAgent", `Branch ${branch} already exists. Creating worktree pointing to it...`);
        execSync(`git worktree add "${worktreePath}" "${branch}"`, {
          cwd: this.config.targetRepoPath,
          stdio: "inherit",
        });
      } else {
        defaultLogger.info("FixerAgent", `Creating new worktree and branch ${branch} at ${worktreePath}...`);
        execSync(`git worktree add -b "${branch}" "${worktreePath}" HEAD`, {
          cwd: this.config.targetRepoPath,
          stdio: "inherit",
        });
      }
      // Link node_modules from repo root so typecheck/tests run cleanly inside worktree
      const srcModules = path.resolve(this.config.targetRepoPath, "node_modules");
      const dstModules = path.join(worktreePath, "node_modules");
      if (fs.existsSync(srcModules) && !fs.existsSync(dstModules)) {
        fs.symlinkSync(srcModules, dstModules, "dir");
      }
    } catch (err: any) {
      defaultLogger.error("FixerAgent", `Failed to setup worktree for ${taskKey}: ${err.message}`);
      throw err;
    }

    return worktreePath;
  }

  public async runFix(taskKey: string, prompt: string): Promise<{ worktreePath: string; branch: string; result: FixAttemptResult }> {
    const worktreePath = await this.setupWorktree(taskKey);
    const branch = this.getBranchName(taskKey);

    const result = await runTirionFix(this.config, worktreePath, prompt);

    return {
      worktreePath,
      branch,
      result,
    };
  }

  public cleanupWorktree(taskKey: string, rollBack: boolean = false): void {
    const worktreePath = this.getWorktreePath(taskKey);
    const branch = this.getBranchName(taskKey);

    try {
      if (rollBack) {
        defaultLogger.info("FixerAgent", `Rolling back worktree and branch for ${taskKey}...`);
        try {
          execSync(`git worktree remove --force "${worktreePath}"`, {
            cwd: this.config.targetRepoPath,
            stdio: "ignore",
          });
        } catch {
          // ignore
        }
        try {
          execSync(`git branch -D "${branch}"`, {
            cwd: this.config.targetRepoPath,
            stdio: "ignore",
          });
        } catch {
          // ignore
        }
      } else {
        defaultLogger.info("FixerAgent", `Removing worktree reference for ${taskKey}...`);
        try {
          execSync(`git worktree remove --force "${worktreePath}"`, {
            cwd: this.config.targetRepoPath,
            stdio: "ignore",
          });
        } catch {
          // ignore
        }
      }
    } catch (err: any) {
      defaultLogger.warn("FixerAgent", `Error cleaning up worktree ${taskKey}: ${err.message}`);
    }
  }
}
