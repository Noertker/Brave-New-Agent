import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { RunRecord } from "./types.js";

/**
 * Run records persist as JSONL — one RunRecord per line. Append-only so a long
 * eval sweep streams to disk, and any subset can be re-scored later without
 * re-running the (expensive) live conversations.
 */
export function appendRun(path: string, run: RunRecord): void {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, JSON.stringify(run) + "\n");
}

export function loadRuns(path: string): RunRecord[] {
  const text = readFileSync(path, "utf8");
  return text
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => RunRecord.parse(JSON.parse(line)));
}
