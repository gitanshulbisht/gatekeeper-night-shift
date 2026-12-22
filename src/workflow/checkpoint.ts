import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { RunCheckpoint } from "../types.js";
import { defaultLogger } from "../logger.js";

export class CheckpointManager {
  private stateDir: string;
  private checkpointPath: string;
  private dbPath: string;
  private db?: DatabaseSync;

  constructor(baseDir: string = ".nightshift") {
    this.stateDir = path.resolve(baseDir, "state");
    this.checkpointPath = path.join(this.stateDir, "active-run.checkpoint.json");
    this.dbPath = path.join(this.stateDir, "state.sqlite");
    this.ensureDir();
    this.initDb();
  }

  private ensureDir(): void {
    if (!fs.existsSync(this.stateDir)) {
      fs.mkdirSync(this.stateDir, { recursive: true });
    }
  }

  private initDb(): void {
    try {
      this.db = new DatabaseSync(this.dbPath);
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS completed_tasks (
          task_key TEXT PRIMARY KEY,
          completed_at TEXT NOT NULL,
          outcome TEXT
        );
      `);
    } catch (err: any) {
      defaultLogger.error("CheckpointManager", `Failed to initialize sqlite db: ${err.message}`);
    }
  }

  public saveCheckpoint(checkpoint: RunCheckpoint): void {
    try {
      checkpoint.updatedAt = new Date().toISOString();
      const tempPath = `${this.checkpointPath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tempPath, JSON.stringify(checkpoint, null, 2), "utf-8");
      fs.renameSync(tempPath, this.checkpointPath);
    } catch (err: any) {
      defaultLogger.error("CheckpointManager", `Failed to save checkpoint: ${err.message}`);
    }
  }

  public loadCheckpoint(): RunCheckpoint | null {
    try {
      if (fs.existsSync(this.checkpointPath)) {
        const content = fs.readFileSync(this.checkpointPath, "utf-8");
        return JSON.parse(content) as RunCheckpoint;
      }
    } catch (err: any) {
      defaultLogger.error("CheckpointManager", `Failed to load checkpoint: ${err.message}`);
    }
    return null;
  }

  public markTaskCompleted(taskKey: string, outcomeStr: string): void {
    try {
      if (this.db) {
        const stmt = this.db.prepare(
          `INSERT OR REPLACE INTO completed_tasks (task_key, completed_at, outcome) VALUES (?, ?, ?)`
        );
        stmt.run(taskKey, new Date().toISOString(), outcomeStr);
      }
    } catch (err: any) {
      defaultLogger.error("CheckpointManager", `Failed to mark task completed in SQLite: ${err.message}`);
    }
  }

  public isTaskCompleted(taskKey: string): boolean {
    try {
      if (this.db) {
        const stmt = this.db.prepare(`SELECT 1 FROM completed_tasks WHERE task_key = ?`);
        const row = stmt.get(taskKey);
        return !!row;
      }
    } catch (err: any) {
      defaultLogger.error("CheckpointManager", `Failed to check task completion in SQLite: ${err.message}`);
    }
    return false;
  }

  public getCompletedTaskKeys(): string[] {
    try {
      if (this.db) {
        const stmt = this.db.prepare(`SELECT task_key FROM completed_tasks`);
        const rows = stmt.all() as { task_key: string }[];
        return rows.map((r) => r.task_key);
      }
    } catch (err: any) {
      defaultLogger.error("CheckpointManager", `Failed to get completed task keys: ${err.message}`);
    }
    return [];
  }

  public getAllCompletedOutcomes(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    try {
      if (!this.db) return out;
      const rows = this.db
        .prepare(`SELECT task_key, outcome FROM completed_tasks ORDER BY completed_at ASC`)
        .all() as { task_key: string; outcome?: string }[];
      for (const r of rows) {
        if (!r.outcome) continue;
        try {
          out[r.task_key] = JSON.parse(r.outcome) as unknown;
        } catch {
          // skip malformed row
        }
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      defaultLogger.error("CheckpointManager", `Failed to read completed outcomes: ${msg}`);
    }
    return out;
  }
}
