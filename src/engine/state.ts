import { nextId } from "./ids.js";
import type { Autonomy, RunState, Snapshot, Target } from "./types.js";

export interface CreateRunInput {
  id: string;
  goal: string;
  title?: string;
  target: Target;
  autonomy: Autonomy;
  directory: string;
  now: string;
  sessionID?: string;
  snapshot?: Snapshot;
}

export function createRunState(input: CreateRunInput): RunState {
  const goal = input.goal.trim();
  return {
    version: 1,
    id: input.id,
    title: (input.title?.trim() || deriveTitle(goal)),
    goal,
    target: input.target,
    autonomy: input.autonomy,
    status: "active",
    phase: "plan",
    directory: input.directory,
    sessionID: input.sessionID,
    createdAt: input.now,
    updatedAt: input.now,
    approvals: {},
    criteria: [],
    tasks: [],
    evidence: [],
    findings: [],
    decisions: [],
    debugHistory: [],
    transitions: [],
    counters: { continuations: 0, stalled: 0, gatePasses: 0 },
  };
}

export function deriveTitle(goal: string, max = 72): string {
  const line = goal.trim().split(/\r?\n/)[0]?.trim() ?? "";
  if (!line) return "Untitled lifecycle run";
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

export function nextEntityId(run: RunState, kind: "criterion" | "task" | "evidence" | "finding" | "decision"): string {
  switch (kind) {
    case "criterion":
      return nextId("c", run.criteria);
    case "task":
      return nextId("t", run.tasks);
    case "evidence":
      return nextId("e", run.evidence);
    case "finding":
      return nextId("f", run.findings);
    case "decision":
      return nextId("d", run.decisions);
  }
}

export function touch(run: RunState, now: string): void {
  run.updatedAt = now;
}

export function activeRunStatus(run: RunState): boolean {
  return run.status === "active" || run.status === "awaiting-approval";
}
