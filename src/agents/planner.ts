import type { Finding, TriageDecision } from "../types.js";
import { defaultLogger } from "../logger.js";

export class PlannerAgent {
  private maxTasksPerCycle: number;

  constructor(maxTasksPerCycle: number = 3) {
    this.maxTasksPerCycle = maxTasksPerCycle;
  }

  public triageFindings(findings: Finding[]): TriageDecision[] {
    const decisions: TriageDecision[] = [];

    for (const finding of findings) {
      const filePath = finding.filePath;
      let safe = true;
      let reason = "Finding is in safe source code file.";
      let score = 50;

      // Explicitly defer unsafe paths
      if (
        filePath.startsWith(".github/workflows/") ||
        filePath === "sonar-project.properties" ||
        filePath === ".env" ||
        filePath.includes("auth") ||
        filePath.includes("secret") ||
        (filePath === "package-lock.json" && finding.source === "npm-audit" && finding.severity === "LOW")
      ) {
        safe = false;
        score = 0;
        reason = `Explicitly deferred: path '${filePath}' is protected or unsafe for automated hotfixes.`;
      } else {
        // Score based on severity and source
        if (finding.severity === "BLOCKER" || finding.severity === "CRITICAL" || finding.severity === "HIGH") {
          score += 40;
        } else if (finding.severity === "MAJOR") {
          score += 20;
        }

        if (finding.source === "sonarqube") {
          score += 10;
        } else if (finding.source === "npm-audit") {
          score += 15;
        }
      }

      decisions.push({
        finding,
        safe,
        score,
        reason,
        plan: safe ? `Fix issue ${finding.rule} in ${filePath} at line ${finding.line || 1}` : undefined,
      });
    }

    // Sort decisions: safe first, then highest score descending
    decisions.sort((a, b) => {
      if (a.safe !== b.safe) {
        return a.safe ? -1 : 1;
      }
      return b.score - a.score;
    });

    // Bound to maxTasksPerCycle for safe decisions
    let safeCount = 0;
    const boundedDecisions: TriageDecision[] = [];
    for (const dec of decisions) {
      if (dec.safe) {
        if (safeCount < this.maxTasksPerCycle) {
          safeCount++;
          boundedDecisions.push(dec);
        } else {
          boundedDecisions.push({
            ...dec,
            safe: false,
            reason: `Deferred to next cycle: exceeded MAX_TASKS_PER_CYCLE limit (${this.maxTasksPerCycle}).`,
            plan: undefined,
          });
        }
      } else {
        boundedDecisions.push(dec);
      }
    }

    defaultLogger.info(
      "PlannerAgent",
      `Triaged ${findings.length} findings: ${safeCount} selected for fixing, remainder deferred or unsafe.`
    );

    return boundedDecisions;
  }
}
