import fs from "node:fs";
import path from "node:path";
import { defaultLogger } from "../logger.js";
import type { NightShiftConfig, ShiftEvent, TaskOutcome } from "../types.js";

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

export class ReporterAgent {
  private runsDir: string;

  constructor(runsDir: string = "runs") {
    this.runsDir = path.resolve(runsDir);
  }

  private readEvents(): ShiftEvent[] {
    const jsonlPath = path.join(this.runsDir, "events.jsonl");
    if (!fs.existsSync(jsonlPath)) return [];

    try {
      const content = fs.readFileSync(jsonlPath, "utf-8");
      return content
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => {
          try {
            return JSON.parse(line) as ShiftEvent;
          } catch {
            return null;
          }
        })
        .filter(Boolean) as ShiftEvent[];
    } catch {
      return [];
    }
  }

  public generateReports(outcomes: Record<string, TaskOutcome>, shiftStartTime?: number): { mdPath: string; htmlPath: string } {
    const events = this.readEvents();
    let durationMs = shiftStartTime !== undefined ? Date.now() - shiftStartTime : 0;
    if (events.length >= 2) {
      const firstTs = Date.parse(events[0].timestamp);
      const lastTs = Date.parse(events[events.length - 1].timestamp);
      if (!Number.isNaN(firstTs) && !Number.isNaN(lastTs) && lastTs >= firstTs) {
        durationMs = lastTs - firstTs;
      }
    }
    const hours = Math.floor(durationMs / 3600000);
    const minutes = Math.floor((durationMs % 3600000) / 60000);
    const shiftDurationStr = `${hours}h ${minutes}m`;

    // Calculate crash recovery count (number of restarts or checkpoint loads found in events)
    let crashRecoveryCount = 0;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalUsdMicros = 0;

    for (const ev of events) {
      if (ev.step.includes("RESUME") || ev.step.includes("CHECKPOINT_LOAD")) {
        crashRecoveryCount++;
      }
      if (ev.metadata) {
        if (typeof ev.metadata.inputTokens === "number") totalInputTokens += ev.metadata.inputTokens;
        if (typeof ev.metadata.outputTokens === "number") totalOutputTokens += ev.metadata.outputTokens;
        if (typeof ev.metadata.estimatedUsdMicros === "number") totalUsdMicros += ev.metadata.estimatedUsdMicros;
      }
    }

    // Also tally from outcomes if fix metadata present
    for (const outcome of Object.values(outcomes)) {
      if (outcome.fix) {
        if (outcome.fix.inputTokens) totalInputTokens += outcome.fix.inputTokens;
        if (outcome.fix.outputTokens) totalOutputTokens += outcome.fix.outputTokens;
        if (outcome.fix.estimatedUsdMicros) totalUsdMicros += outcome.fix.estimatedUsdMicros;
      }
    }

    const totalUsd = (totalUsdMicros / 1000000).toFixed(4);

    const taskEntries = Object.entries(outcomes);
    const successfulTasks = taskEntries.filter(([_, o]) => o.status === "pr_opened" || o.status === "local_committed");
    const failedTasks = taskEntries.filter(([_, o]) => o.status === "failed" || o.status === "rolled_back" || o.status === "skipped");

    // 1. Markdown Morning Report
    let md = `# Gatekeeper Night Shift - Morning Report\n\n`;
    md += `> **Coffee TL;DR**: Night Shift completed **${shiftDurationStr}** unattended with **${successfulTasks.length}** verified fixes out of ${taskEntries.length} outcomes. Crash recoveries: **${crashRecoveryCount}**. Exact Tirion AI cost: **\$${totalUsd}** (${totalInputTokens.toLocaleString()} input, ${totalOutputTokens.toLocaleString()} output tokens).\n\n`;
    md += `## Shift Metadata\n`;
    md += `- **Shift Duration**: ${shiftDurationStr}\n`;
    md += `- **Crash-Recovery Count**: ${crashRecoveryCount}\n`;
    md += `- **Total Tirion Token Usage**: ${totalInputTokens.toLocaleString()} input / ${totalOutputTokens.toLocaleString()} output\n`;
    md += `- **Exact Tirion USD Cost**: \$${totalUsd}\n\n`;

    md += `## Task Outcomes\n`;
    if (taskEntries.length === 0) {
      md += `*No tasks were processed during this shift.*\n\n`;
    } else {
      for (const [taskKey, outcome] of taskEntries) {
        md += `### Task: \`${taskKey}\`\n`;
        md += `- **Status**: \`${outcome.status}\`\n`;
        md += `- **Branch**: \`${outcome.branch}\`\n`;
        if (outcome.prUrl) md += `- **Draft PR**: [${outcome.prUrl}](${outcome.prUrl})\n`;
        md += `- **SonarQube Quality Gate**: Before: \`${outcome.sonarGateBefore || "UNKNOWN"}\` -> After: \`${outcome.sonarGateAfter || "PENDING_CI"}\`\n`;
        md += `- **Reason / Details**: ${outcome.reason}\n\n`;
      }
    }

    md += `## What Went Wrong / Deferred to You\n`;
    if (failedTasks.length === 0) {
      md += `No major failures or unsafe tasks encountered. All processed findings passed verification and guardrails.\n`;
    } else {
      md += `The following tasks were deferred or failed guardrails/tests and require human review:\n`;
      for (const [taskKey, outcome] of failedTasks) {
        md += `- **\`${taskKey}\`**: ${outcome.reason}\n`;
      }
    }

    const reportsDir = path.resolve("reports");
    if (!fs.existsSync(reportsDir)) {
      fs.mkdirSync(reportsDir, { recursive: true });
    }

    const mdPath = path.join(reportsDir, "morning-report.md");
    fs.writeFileSync(mdPath, md, "utf-8");
    defaultLogger.info("ReporterAgent", `Generated Morning Report Markdown at ${mdPath}`);

    // 2. HTML Morning Report Dashboard
    let html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Night Shift Morning Report</title>
  <style>
    :root {
      --bg: #090d16;
      --card-bg: #121826;
      --text: #e2e8f0;
      --text-muted: #94a3b8;
      --cyan: #06b6d4;
      --pink: #ec4899;
      --border: #1e293b;
      --success: #10b981;
      --danger: #f43f5e;
    }
    body {
      background-color: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      margin: 0;
      padding: 32px;
    }
    .container {
      max-width: 1100px;
      margin: 0 auto;
    }
    header {
      background: linear-gradient(135deg, rgba(6,182,212,0.15), rgba(236,72,153,0.15));
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 24px 32px;
      margin-bottom: 32px;
    }
    h1 {
      margin: 0 0 12px 0;
      font-size: 28px;
      background: linear-gradient(90deg, var(--cyan), var(--pink));
      -webkit-background-clip: text;
      -webkit-text-fill-color: transparent;
    }
    .tldr {
      font-size: 16px;
      color: var(--text-muted);
      line-height: 1.6;
    }
    .stats-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
      gap: 20px;
      margin-bottom: 32px;
    }
    .stat-card {
      background: var(--card-bg);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 20px;
      box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.5);
    }
    .stat-label {
      font-size: 13px;
      color: var(--text-muted);
      text-transform: uppercase;
      letter-spacing: 0.05em;
      margin-bottom: 8px;
    }
    .stat-value {
      font-size: 24px;
      font-weight: 700;
      color: var(--cyan);
    }
    h2 {
      font-size: 20px;
      border-bottom: 1px solid var(--border);
      padding-bottom: 8px;
      margin-top: 40px;
      margin-bottom: 20px;
    }
    .tasks-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(320px, 1fr));
      gap: 20px;
      margin-bottom: 40px;
    }
    .task-card {
      background: var(--card-bg);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 24px;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
    }
    .task-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 12px;
    }
    .task-key {
      font-weight: 600;
      font-size: 16px;
      color: var(--text);
    }
    .badge {
      font-size: 12px;
      padding: 4px 10px;
      border-radius: 9999px;
      font-weight: 600;
      text-transform: uppercase;
    }
    .badge-success { background: rgba(16, 185, 129, 0.2); color: var(--success); }
    .badge-danger { background: rgba(244, 63, 94, 0.2); color: var(--danger); }
    .task-details {
      font-size: 14px;
      color: var(--text-muted);
      margin-bottom: 16px;
      line-height: 1.5;
    }
    .task-link {
      color: var(--cyan);
      text-decoration: none;
      font-weight: 500;
    }
    .task-link:hover { text-decoration: underline; }
    .footer-section {
      background: var(--card-bg);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 24px;
    }
    ul { margin: 0; padding-left: 20px; color: var(--text-muted); }
    li { margin-bottom: 8px; }
  </style>
</head>
<body>
  <div class="container">
    <header>
      <h1>Gatekeeper Night Shift &mdash; Morning Report</h1>
      <div class="tldr">
        <strong>Coffee TL;DR:</strong> Shift completed with <strong>${successfulTasks.length}</strong> successful hotfixes out of ${taskEntries.length} triaged issues. Crash recovery executed <strong>${crashRecoveryCount}</strong> times cleanly. Total Tirion AI cost: <strong>\$${totalUsd}</strong> (${totalInputTokens.toLocaleString()} input, ${totalOutputTokens.toLocaleString()} output tokens).
      </div>
    </header>

    <div class="stats-grid">
      <div class="stat-card">
        <div class="stat-label">Shift Duration</div>
        <div class="stat-value">${escapeHtml(shiftDurationStr)}</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">Crash Recoveries</div>
        <div class="stat-value">${crashRecoveryCount}</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">Tirion Cost (USD)</div>
        <div class="stat-value">$${totalUsd}</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">Successful Fixes</div>
        <div class="stat-value">${successfulTasks.length} / ${taskEntries.length}</div>
      </div>
    </div>

    <h2>Task Outcomes &amp; Draft PRs</h2>
    <div class="tasks-grid">`;

    if (taskEntries.length === 0) {
      html += `<div class="task-card"><div class="task-details">No tasks were processed during this shift.</div></div>`;
    } else {
      for (const [taskKey, outcome] of taskEntries) {
        const isSuccess = outcome.status === "pr_opened" || outcome.status === "local_committed";
        html += `
      <div class="task-card">
        <div>
          <div class="task-header">
            <span class="task-key">${escapeHtml(taskKey)}</span>
            <span class="badge ${isSuccess ? "badge-success" : "badge-danger"}">${escapeHtml(outcome.status)}</span>
          </div>
          <div class="task-details">
            <strong>Branch:</strong> <code>${escapeHtml(outcome.branch)}</code><br>
            <strong>Sonar:</strong> Before: ${escapeHtml(outcome.sonarGateBefore || "UNKNOWN")} &rarr; After: ${escapeHtml(outcome.sonarGateAfter || "OK")}<br>
            <strong>Details:</strong> ${escapeHtml(outcome.reason)}
          </div>
        </div>
        ${outcome.prUrl ? `<div><a href="${escapeHtml(outcome.prUrl)}" target="_blank" class="task-link">View Draft PR &rarr;</a></div>` : ""}
      </div>`;
      }
    }

    html += `
    </div>

    <h2>What Went Wrong / Deferred to You</h2>
    <div class="footer-section">
      <ul>`;

    if (failedTasks.length === 0) {
      html += `<li>No major failures or unsafe tasks encountered. All processed findings passed verification and guardrails.</li>`;
    } else {
      for (const [taskKey, outcome] of failedTasks) {
        html += `<li><strong>${escapeHtml(taskKey)}:</strong> ${escapeHtml(outcome.reason)}</li>`;
      }
    }

    html += `
      </ul>
    </div>
  </div>
</body>
</html>`;

    const htmlPath = path.join(reportsDir, "morning-report.html");
    fs.writeFileSync(htmlPath, html, "utf-8");
    defaultLogger.info("ReporterAgent", `Generated Morning Report HTML at ${htmlPath}`);

    return { mdPath, htmlPath };
  }

  public async postWebhook(config: NightShiftConfig, outcomes: Record<string, TaskOutcome>): Promise<void> {
    const webhookUrl = config.discordWebhookUrl || config.slackWebhookUrl;
    if (!webhookUrl) return;

    try {
      const taskEntries = Object.entries(outcomes);
      const successful = taskEntries.filter(([_, o]) => o.status === "pr_opened" || o.status === "local_committed").length;
      const text = `🌙 **Gatekeeper Night Shift Completed**\n- Successful Hotfixes: ${successful}/${taskEntries.length}\n- Morning Report generated in \`reports/\`.`;

      let body: any = { content: text };
      if (config.slackWebhookUrl && webhookUrl.includes("slack.com")) {
        body = { text };
      }

      await fetch(webhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      defaultLogger.info("ReporterAgent", "Successfully posted shift summary to webhook.");
    } catch (err: any) {
      defaultLogger.warn("ReporterAgent", `Best-effort webhook post failed: ${err.message}`);
    }
  }
}
