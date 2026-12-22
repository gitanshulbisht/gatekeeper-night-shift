import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { Finding } from "../types.js";
import { SonarClient } from "../sonar/client.js";
import { defaultLogger } from "../logger.js";
import { resolveTrustedBin } from "../exec.js";

export class ScoutAgent {
  private sonarClient: SonarClient;
  private targetRepoPath: string;

  constructor(sonarClient: SonarClient, targetRepoPath: string = ".") {
    this.sonarClient = sonarClient;
    this.targetRepoPath = targetRepoPath;
  }

  public async collectFindings(): Promise<Finding[]> {
    const findings: Finding[] = [];

    // 1. Collect from SonarQube Cloud API
    try {
      defaultLogger.info("ScoutAgent", "Fetching open issues from SonarQube Cloud...");
      const sonarIssues = await this.sonarClient.fetchOpenIssues(100);
      findings.push(...sonarIssues);
      defaultLogger.info("ScoutAgent", `Collected ${sonarIssues.length} issues from SonarQube.`);
    } catch (err: any) {
      defaultLogger.error("ScoutAgent", `Error collecting SonarQube findings: ${err.message}`);
    }

    // 2. Optional npm audit findings
    try {
      const packageJsonPath = path.join(this.targetRepoPath, "package.json");
      if (fs.existsSync(packageJsonPath)) {
        defaultLogger.info("ScoutAgent", "Running npm audit to check vulnerabilities...");
        const npmBin = resolveTrustedBin("npm");
        const auditOutput = execFileSync(npmBin, ["audit", "--json"], {
          cwd: this.targetRepoPath,
          encoding: "utf-8",
          stdio: ["ignore", "pipe", "ignore"],
        });
        const auditData = JSON.parse(auditOutput);
        const vulnerabilities = auditData.vulnerabilities || {};
        for (const [name, vuln] of Object.entries(vulnerabilities) as [string, any][]) {
          findings.push({
            id: `npm-audit-${name}`,
            source: "npm-audit",
            kind: "VULNERABILITY",
            severity: (vuln.severity || "HIGH").toUpperCase() as any,
            rule: `npm-audit-${name}`,
            filePath: "package.json",
            message: `Dependency vulnerability in ${name}: ${vuln.severity}`,
            effort: 15,
          });
        }
        defaultLogger.info("ScoutAgent", `Collected audit vulnerabilities.`);
      }
    } catch (err: any) {
      // npm audit returns non-zero exit code if vulnerabilities found, so stdout still holds json
      try {
        if (err.stdout) {
          const auditData = JSON.parse(err.stdout);
          const vulnerabilities = auditData.vulnerabilities || {};
          for (const [name, vuln] of Object.entries(vulnerabilities) as [string, any][]) {
            findings.push({
              id: `npm-audit-${name}`,
              source: "npm-audit",
              kind: "VULNERABILITY",
              severity: (vuln.severity || "HIGH").toUpperCase() as any,
              rule: `npm-audit-${name}`,
              filePath: "package.json",
              message: `Dependency vulnerability in ${name}: ${vuln.severity}`,
              effort: 15,
            });
          }
        }
      } catch {
        defaultLogger.warn("ScoutAgent", "Could not parse npm audit output.");
      }
    }

    defaultLogger.info("ScoutAgent", `Total findings collected: ${findings.length}`);
    return findings;
  }
}
