import fs from "node:fs";
import path from "node:path";
import type { NightShiftConfig } from "./types.js";

export function loadEnv(envPath: string = ".env"): void {
  try {
    if (fs.existsSync(envPath)) {
      const content = fs.readFileSync(envPath, "utf-8");
      for (const line of content.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const eqIdx = trimmed.indexOf("=");
        if (eqIdx === -1) continue;
        const key = trimmed.slice(0, eqIdx).trim();
        let val = trimmed.slice(eqIdx + 1).trim();
        // Remove surrounding quotes if present
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
          val = val.slice(1, -1);
        }
        if (process.env[key] === undefined) {
          process.env[key] = val;
        }
      }
    }
  } catch {
    // ignore env file errors
  }
}

export function loadConfig(): NightShiftConfig {
  loadEnv();

  const targetRepoPath = process.env.TARGET_REPO_PATH || ".";
  
  // Validate workspace worktree root stays inside repo (never /tmp)
  const resolvedTarget = path.resolve(targetRepoPath);
  if (resolvedTarget.startsWith("/tmp") || resolvedTarget.startsWith("/private/tmp")) {
    throw new Error(`Invalid TARGET_REPO_PATH: worktree root must stay inside repo, never /tmp.`);
  }

  const maxFilesPerFix = Number.parseInt(process.env.MAX_FILES_PER_FIX || "5", 10);
  const maxDiffLines = Number.parseInt(process.env.MAX_DIFF_LINES || "200", 10);
  const maxFixRetries = Number.parseInt(process.env.MAX_FIX_RETRIES || "2", 10);
  const maxTasksPerCycle = Number.parseInt(process.env.MAX_TASKS_PER_CYCLE || "3", 10);
  const cycleIntervalMs = Number.parseInt(process.env.CYCLE_INTERVAL_MS || "900000", 10);
  const shiftDurationHours = Number.parseInt(process.env.SHIFT_DURATION_HOURS || "7", 10);

  const targetGithubRepo = process.env.TARGET_GITHUB_REPO;
  const enablePrCreation = process.env.ENABLE_PR_CREATION === "true";
  const tirionBin = process.env.TIRION_BIN || "tirion";
  const tirionTimeoutSeconds = Number.parseInt(process.env.TIRION_TIMEOUT_SECONDS || "300", 10);
  const tirionSettingsPath = process.env.TIRION_SETTINGS_PATH;
  const discordWebhookUrl = process.env.DISCORD_WEBHOOK_URL;
  const slackWebhookUrl = process.env.SLACK_WEBHOOK_URL;
  const omegaModel = process.env.OMEGA_MODEL || "gemini-3.5-flash-lite";

  return {
    targetRepoPath: resolvedTarget,
    sonarHostUrl: process.env.SONAR_HOST_URL || "https://sonarcloud.io",
    sonarToken: process.env.SONAR_TOKEN,
    sonarProjectKey: process.env.SONAR_PROJECT_KEY,
    maxFilesPerFix: Number.isNaN(maxFilesPerFix) ? 5 : maxFilesPerFix,
    maxDiffLines: Number.isNaN(maxDiffLines) ? 200 : maxDiffLines,
    maxFixRetries: Number.isNaN(maxFixRetries) ? 2 : maxFixRetries,
    maxTasksPerCycle: Number.isNaN(maxTasksPerCycle) ? 3 : maxTasksPerCycle,
    cycleIntervalMs: Number.isNaN(cycleIntervalMs) ? 900000 : cycleIntervalMs,
    shiftDurationHours: Number.isNaN(shiftDurationHours) ? 7 : shiftDurationHours,
    targetGithubRepo,
    enablePrCreation,
    tirionBin,
    tirionTimeoutSeconds: Number.isNaN(tirionTimeoutSeconds) ? 300 : tirionTimeoutSeconds,
    tirionSettingsPath,
    discordWebhookUrl,
    slackWebhookUrl,
    omegaModel,
  };
}
