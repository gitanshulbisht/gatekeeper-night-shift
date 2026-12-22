import { loadConfig } from "./config.js";
import { defaultLogger } from "./logger.js";
import { NightShiftWorkflow, runDemoCrashWorkflow } from "./workflow/nightshift.js";
import { ReporterAgent } from "./agents/reporter.js";
import { CheckpointManager } from "./workflow/checkpoint.js";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const command = args[0] || "once";
  const config = loadConfig();

  if (command === "once") {
    defaultLogger.info("CLI", "Executing single Night Shift cycle...");
    const workflow = new NightShiftWorkflow(config);
    const outcomes = await workflow.runOnce();
    const reporter = new ReporterAgent("runs");
    reporter.generateReports(outcomes, Date.now());
    await reporter.postWebhook(config, outcomes);
    console.log("Night Shift single cycle completed. Morning Report generated.");
  } else if (command === "shift") {
    defaultLogger.info("CLI", "Executing unattended Night Shift shift...");
    const workflow = new NightShiftWorkflow(config);
    await workflow.runShift();
    console.log("Night Shift shift completed. Morning Report generated.");
  } else if (command === "report") {
    defaultLogger.info("CLI", "Regenerating Morning Report from runs/events.jsonl and state.sqlite...");
    const reporter = new ReporterAgent("runs");
    const checkpointMgr = new CheckpointManager(".nightshift");
    const dbOutcomes = checkpointMgr.getAllCompletedOutcomes();
    const checkpoint = checkpointMgr.loadCheckpoint();
    const outcomes = Object.keys(dbOutcomes).length > 0 ? dbOutcomes : (checkpoint?.outcomes || {});
    reporter.generateReports(outcomes as Record<string, import("./types.js").TaskOutcome>);
    console.log("Morning Report successfully regenerated.");
  } else if (command === "demo-crash") {
    const pauseMs = Number(process.env.DEMO_CRASH_PAUSE_MS || "6000");
    await runDemoCrashWorkflow({ pauseMs });
  } else {
    console.error(`Unknown command: ${command}`);
    console.error("Usage: node dist/index.js [once|shift|report|demo-crash]");
    process.exit(1);
  }
}

main().catch((err: unknown) => {
  console.error("Fatal error in CLI:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
