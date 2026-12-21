/**
 * Pure lifecycle domain types. This module has no OpenCode or filesystem
 * dependencies so the state machine can be unit tested in isolation.
 */

export const PHASES = ["plan", "build", "verify", "debug", "review", "release", "operate"] as const;
export type Phase = (typeof PHASES)[number];

export const TARGETS = ["implemented", "released", "operated"] as const;
export type Target = (typeof TARGETS)[number];

export const AUTONOMIES = ["guided", "autopilot"] as const;
export type Autonomy = (typeof AUTONOMIES)[number];

export type RunStatus = "active" | "awaiting-approval" | "paused" | "blocked" | "done" | "abandoned";

export type CriterionStatus = "open" | "met";
export type TaskStatus = "todo" | "doing" | "done" | "skipped";
export type EvidenceStatus = "pass" | "fail";
export type EvidenceKind = "command" | "check" | "manual" | "review" | "release";
export type Severity = "blocker" | "major" | "minor" | "nit";
export type FindingStatus = "open" | "resolved" | "accepted";
export type ApprovalGate = "plan" | "release";

export interface Snapshot {
  /** Git HEAD commit, when the workspace is a git repository with a commit. */
  head?: string;
  /** Hash of the working tree (tracked + untracked changes), excluding lifecycle artifacts. */
  dirtyHash: string;
  /** ISO timestamp when the snapshot was captured. */
  at: string;
}

export interface Criterion {
  id: string;
  text: string;
  status: CriterionStatus;
  evidence?: string;
  updatedAt: string;
}

export interface Task {
  id: string;
  title: string;
  status: TaskStatus;
  detail?: string;
  criterionIDs?: string[];
  updatedAt: string;
}

export interface Evidence {
  id: string;
  kind: EvidenceKind;
  name: string;
  status: EvidenceStatus;
  command?: string;
  exitCode?: number;
  summary?: string;
  source: "agent" | "observed" | "user";
  phase: Phase;
  snapshot?: Snapshot;
  at: string;
}

export interface Finding {
  id: string;
  title: string;
  severity: Severity;
  status: FindingStatus;
  detail?: string;
  createdIn: Phase;
  updatedAt: string;
}

export interface Decision {
  id: string;
  title: string;
  choice: string;
  rationale?: string;
  at: string;
}

export interface Approval {
  decision: "approved" | "rejected";
  notes?: string;
  at: string;
  source: "form" | "command";
}

export interface PendingApproval {
  gate: ApprovalGate;
  formID?: string;
  since: string;
}

export interface Transition {
  from: Phase;
  to: Phase | "done";
  at: string;
  reason?: string;
  via: "tool" | "command" | "auto";
}

export interface DebugRound {
  round: number;
  enteredAt: string;
  symptom: string;
  rootCause?: string;
  reproduction?: string;
  fixPlan?: string;
  recordedAt?: string;
}

export interface RunCounters {
  continuations: number;
  stalled: number;
  gatePasses: number;
  lastSignature?: string;
}

export interface RunState {
  version: 1;
  id: string;
  title: string;
  goal: string;
  target: Target;
  autonomy: Autonomy;
  status: RunStatus;
  statusReason?: string;
  phase: Phase;
  /** Absolute project directory this run belongs to. */
  directory: string;
  /** Root session currently bound to this run. */
  sessionID?: string;
  brief?: string;
  planSummary?: string;
  createdAt: string;
  updatedAt: string;
  approvals: Partial<Record<ApprovalGate, Approval>>;
  pendingApproval?: PendingApproval;
  criteria: Criterion[];
  tasks: Task[];
  evidence: Evidence[];
  findings: Finding[];
  decisions: Decision[];
  debug?: DebugRound;
  debugHistory: DebugRound[];
  transitions: Transition[];
  counters: RunCounters;
  finishedAt?: string;
}

export interface VerifyCommand {
  name: string;
  command: string;
}

/** Resolved plugin configuration (see config.ts for loading and defaults). */
export interface LifecycleConfig {
  artifactDir: string;
  approvals: "gates" | "none";
  autoSwitchAgent: boolean;
  verifyCommands: VerifyCommand[] | "auto";
  captureObservedCommands: boolean;
  releaseCommandPatterns: string[];
  loop: {
    maxContinuations: number;
    maxStalled: number;
    maxRunMinutes: number;
  };
}

export interface GateCheck {
  id: string;
  label: string;
  ok: boolean;
  detail?: string;
  kind: "work" | "approval" | "evidence";
}

export interface GateResult {
  phase: Phase;
  passed: boolean;
  checks: GateCheck[];
  /** Set when this phase has a human approval gate. */
  approvalGate?: ApprovalGate;
  /** True when every check except the human approval check passes. */
  readyForApproval: boolean;
}

export interface GateContext {
  snapshot: Snapshot;
  verifyCommands: VerifyCommand[];
  approvals: "gates" | "none";
}
