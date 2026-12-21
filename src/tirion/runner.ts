import fs from "node:fs";
import path from "node:path";
import {
  SubagentSupervisor,
  createShellSubagentProfile,
  FileSubagentSessionStore,
  LocalSandbox,
} from "@future-agi/omega-core";
import { defaultLogger } from "../logger.js";
import type { FixAttemptResult, NightShiftConfig } from "../types.js";

export type TirionCommandOverride = (
  bin: string,
  args: string[],
  opts: { cwd: string; env: Record<string, string> }
) => { stdout: string; stderr?: string; status: number };

const RETRYABLE_EXIT_CODE = 75;
const MAX_ATTEMPTS = 3; // initial + 2 retries on exit code 75

export function parseTirionJsonOutput(
  stdout: string,
  fallbackExitCode: number,
  fallbackError: string
): {
  sessionId?: string;
  outcome: string;
  exitCode: number;
  inputTokens: number;
  outputTokens: number;
  estimatedUsdMicros: number;
  summary: string;
} {
  let sessionId: string | undefined;
  let outcome = fallbackExitCode === 0 ? "completed" : "failed";
  let exitCode = fallbackExitCode;
  let inputTokens = 0;
  let outputTokens = 0;
  let estimatedUsdMicros = 0;
  let summary = stdout.trim() || fallbackError || "Tirion execution finished";

  const firstBrace = stdout.indexOf("{");
  const lastBrace = stdout.lastIndexOf("}");
  if (firstBrace === -1 || lastBrace <= firstBrace) {
    return { sessionId, outcome, exitCode, inputTokens, outputTokens, estimatedUsdMicros, summary };
  }

  try {
    const parsed = JSON.parse(stdout.slice(firstBrace, lastBrace + 1)) as Record<string, unknown>;
    if (typeof parsed.session_id === "string") sessionId = parsed.session_id;
    else if (typeof parsed.sessionId === "string") sessionId = parsed.sessionId;

    const rawOutcome = parsed.outcome;
    if (typeof rawOutcome === "string") {
      outcome = rawOutcome;
    } else if (typeof rawOutcome === "object" && rawOutcome !== null) {
      const obj = rawOutcome as Record<string, unknown>;
      if (typeof obj.status === "string") outcome = obj.status;
      else if (typeof obj.ok === "boolean") outcome = obj.ok ? "completed" : "failed";
    }

    if (typeof parsed.exit_code === "number") exitCode = parsed.exit_code;
    if (typeof parsed.final_text === "string" && parsed.final_text.trim()) {
      summary = parsed.final_text.trim();
    } else if (typeof parsed.error === "string" && parsed.error.trim()) {
      summary = parsed.error.trim();
    }

    const usage = parsed.usage as Record<string, unknown> | undefined;
    const usageSession = (usage?.session as Record<string, unknown> | undefined) ?? usage;
    if (usageSession) {
      if (typeof usageSession.input_tokens === "number") inputTokens = usageSession.input_tokens;
      if (typeof usageSession.output_tokens === "number") outputTokens = usageSession.output_tokens;
      if (typeof usageSession.estimated_usd_micros === "number") {
        estimatedUsdMicros = usageSession.estimated_usd_micros;
      }
    }
    if (estimatedUsdMicros === 0 && typeof parsed.estimated_usd_micros === "number") {
      estimatedUsdMicros = parsed.estimated_usd_micros;
    }
  } catch {
    // Non-JSON stdout falls back to raw summary text
  }

  return { sessionId, outcome, exitCode, inputTokens, outputTokens, estimatedUsdMicros, summary };
}

export async function runTirionFix(
  config: NightShiftConfig,
  worktreePath: string,
  prompt: string,
  commandOverride?: TirionCommandOverride
): Promise<FixAttemptResult> {
  const startTime = Date.now();
  const bin = config.tirionBin || "tirion";
  const timeoutSecs = config.tirionTimeoutSeconds || 300;
  const resolvedWorktree = path.resolve(worktreePath);

  // Never pass --settings; Tirion reads TIRION_SETTINGS_PATH from env
  const args = [
    "--prompt",
    prompt,
    "--format",
    "result-json",
    "--timeout",
    String(timeoutSecs),
    "--cd",
    resolvedWorktree,
    "--access",
    "workspace",
    "--prompt-permission-mode",
    "fail-on-ask",
  ];

  const profileEnv: Record<string, string> = {};
  if (config.tirionSettingsPath) {
    profileEnv.TIRION_SETTINGS_PATH = config.tirionSettingsPath;
  }

  const overrideEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) overrideEnv[k] = v;
  }
  if (config.tirionSettingsPath) {
    overrideEnv.TIRION_SETTINGS_PATH = config.tirionSettingsPath;
  }

  const sessionStorePath = path.resolve(".nightshift", "state", "tirion-sessions.json");
  fs.mkdirSync(path.dirname(sessionStorePath), { recursive: true });

  let lastExitCode = 1;
  let lastStdout = "";
  let lastError = "";

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      defaultLogger.info(
        "TirionRunner",
        `Running headless Tirion via Omega SubagentSupervisor (attempt ${attempt}/${MAX_ATTEMPTS}) in ${resolvedWorktree}`
      );

      if (commandOverride) {
        const res = commandOverride(bin, args, { cwd: resolvedWorktree, env: overrideEnv });
        lastExitCode = res.status;
        lastStdout = res.stdout;
        lastError = res.stderr || "";
      } else {
        const secretEnv = [
          "GEMINI_API_KEY",
          "GOOGLE_API_KEY",
          "OPENAI_API_KEY",
          "ANTHROPIC_API_KEY",
        ].filter((k) => Boolean(process.env[k]?.trim()));
        if (config.tirionSettingsPath?.trim()) {
          secretEnv.push("TIRION_SETTINGS_PATH");
        }

        const sandbox = new LocalSandbox({
          mode: "local",
          root: resolvedWorktree,
          tempDirectory: "private",
          inheritEnv: false,
          secretEnv,
        });
        const store = new FileSubagentSessionStore(sessionStorePath);
        const supervisor = new SubagentSupervisor({
          store,
          supervisorId: "gatekeeper-night-shift",
        });

        try {
          const profile = createShellSubagentProfile({
            id: "tirion-fixer",
            name: "Tirion Fixer Subagent",
            command: bin,
            args,
            env: profileEnv,
            timeoutMs: timeoutSecs * 1000,
          });

          const started = await supervisor.start({
            profile,
            task: prompt,
            sandbox,
            timeoutMs: timeoutSecs * 1000,
          });
          const finished = await supervisor.wait(started.id);
          const result = finished.result;

          lastExitCode = result?.exitCode ?? (finished.status === "succeeded" ? 0 : 1);
          lastStdout = result?.stdout ?? "";
          lastError = result?.stderr || finished.error || "";
        } finally {
          supervisor.dispose();
        }
      }

      if (lastExitCode === RETRYABLE_EXIT_CODE && attempt < MAX_ATTEMPTS) {
        defaultLogger.warn(
          "TirionRunner",
          `Tirion exited with code ${RETRYABLE_EXIT_CODE} (transient provider loss). Retrying...`
        );
        await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
        continue;
      }

      break;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      lastExitCode = 1;
      lastError = msg;
      break;
    }
  }

  const parsed = parseTirionJsonOutput(lastStdout, lastExitCode, lastError);
  const ok = parsed.exitCode === 0 && parsed.outcome !== "failed";

  return {
    ok,
    sessionId: parsed.sessionId,
    outcome: parsed.outcome,
    exitCode: parsed.exitCode,
    durationMs: Date.now() - startTime,
    inputTokens: parsed.inputTokens,
    outputTokens: parsed.outputTokens,
    estimatedUsdMicros: parsed.estimatedUsdMicros,
    summary: parsed.summary,
    ...(lastError && !ok ? { error: lastError } : {}),
  };
}
