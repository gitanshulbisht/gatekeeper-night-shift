import fs from "node:fs";
import path from "node:path";
import type { ShiftEvent } from "./types.js";

export class Logger {
  private logFilePath: string;
  private jsonlFilePath: string;
  private cycleId: string;

  constructor(cycleId: string = "default-cycle") {
    this.cycleId = cycleId;
    const dateStr = new Date().toISOString().split("T")[0];
    const runsDir = path.resolve("runs");
    if (!fs.existsSync(runsDir)) {
      fs.mkdirSync(runsDir, { recursive: true });
    }
    this.logFilePath = path.join(runsDir, `night-shift-${dateStr}.log`);
    this.jsonlFilePath = path.join(runsDir, "events.jsonl");
  }

  public setCycleId(cycleId: string): void {
    this.cycleId = cycleId;
  }

  public log(step: string, message: string, metadata?: Record<string, unknown>): void {
    const timestamp = new Date().toISOString();
    const pid = process.pid;

    // Human-readable line
    const humanLine = `[${timestamp}] [PID ${pid}] [Cycle: ${this.cycleId}] [${step}] ${message}${
      metadata ? " " + JSON.stringify(metadata) : ""
    }\n`;

    try {
      fs.appendFileSync(this.logFilePath, humanLine, "utf-8");
    } catch {
      // fallback
    }

    // JSONL line
    const event: ShiftEvent = {
      timestamp,
      pid,
      cycleId: this.cycleId,
      step,
      message,
      ...(metadata ? { metadata } : {}),
    };

    try {
      fs.appendFileSync(this.jsonlFilePath, JSON.stringify(event) + "\n", "utf-8");
    } catch {
      // fallback
    }

    // Also output to console for immediate visibility
    console.log(`[${step}] ${message}`);
  }

  public info(step: string, message: string, metadata?: Record<string, unknown>): void {
    this.log(step, message, metadata);
  }

  public warn(step: string, message: string, metadata?: Record<string, unknown>): void {
    this.log(`WARN:${step}`, message, metadata);
  }

  public error(step: string, message: string, metadata?: Record<string, unknown>): void {
    this.log(`ERROR:${step}`, message, metadata);
  }
}

export const defaultLogger = new Logger();
