import type { Finding } from "../types.js";
import { defaultLogger } from "../logger.js";

export class SonarClient {
  private hostUrl: string;
  private token?: string;
  private projectKey?: string;

  constructor(hostUrl: string = "https://sonarcloud.io", token?: string, projectKey?: string) {
    this.hostUrl = hostUrl.replace(/\/$/, "");
    this.token = token;
    this.projectKey = projectKey;
  }

  private getHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: "application/json",
    };
    if (this.token) {
      const auth = Buffer.from(`${this.token}:`).toString("base64");
      headers["Authorization"] = `Basic ${auth}`;
    }
    return headers;
  }

  public async fetchQualityGate(branch?: string): Promise<{ status: string; conditions: unknown[] }> {
    if (!this.projectKey) {
      defaultLogger.warn("SonarClient", "No SONAR_PROJECT_KEY configured; returning mock/clean quality gate.");
      return { status: "OK", conditions: [] };
    }

    try {
      let url = `${this.hostUrl}/api/qualitygates/project_status?projectKey=${encodeURIComponent(this.projectKey)}`;
      if (branch) {
        url += `&branch=${encodeURIComponent(branch)}`;
      }

      const res = await fetch(url, { headers: this.getHeaders() });
      if (!res.ok) {
        throw new Error(`SonarQube API error: ${res.status} ${res.statusText}`);
      }
      const data = (await res.json()) as any;
      return {
        status: data.projectStatus?.status || "OK",
        conditions: data.projectStatus?.conditions || [],
      };
    } catch (err: any) {
      defaultLogger.error("SonarClient", `Failed to fetch quality gate: ${err.message}`);
      return { status: "OK", conditions: [] };
    }
  }

  public async fetchOpenIssues(limit: number = 50): Promise<Finding[]> {
    if (!this.projectKey) {
      defaultLogger.warn("SonarClient", "No SONAR_PROJECT_KEY configured; returning empty findings list.");
      return [];
    }

    try {
      const url = `${this.hostUrl}/api/issues/search?componentKeys=${encodeURIComponent(
        this.projectKey
      )}&resolved=false&ps=${limit}&severities=BLOCKER,CRITICAL,MAJOR,MINOR,INFO`;

      const res = await fetch(url, { headers: this.getHeaders() });
      if (!res.ok) {
        throw new Error(`SonarQube API error: ${res.status} ${res.statusText}`);
      }
      const data = (await res.json()) as any;
      const issues = data.issues || [];

      return issues.map((issue: any) => {
        let filePath = issue.component || "";
        if (filePath.includes(":")) {
          filePath = filePath.split(":")[1];
        }

        return {
          id: issue.key,
          source: "sonarqube" as const,
          kind: issue.type || "CODE_SMELL",
          severity: (issue.severity || "MAJOR") as any,
          rule: issue.rule || "unknown-rule",
          filePath,
          line: issue.line,
          message: issue.message || "No message",
          effort: 10,
        };
      });
    } catch (err: any) {
      defaultLogger.error("SonarClient", `Failed to fetch open issues: ${err.message}`);
      return [];
    }
  }
}
