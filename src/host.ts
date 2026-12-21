import type { Snapshot, VerifyCommand, LifecycleConfig, ApprovalGate } from "./engine/types.js";

export type HostLogLevel = "debug" | "info" | "warn" | "error";

/**
 * Everything the lifecycle service needs from its environment. The OpenCode adapter
 * implements this over the plugin context; tests implement it with in-memory fakes.
 */
export interface LifecycleHost {
  /** Project directory that owns lifecycle artifacts and the workspace snapshot. */
  readonly directory: string;
  readonly config: LifecycleConfig;
  now(): Date;
  snapshot(): Promise<Snapshot>;
  /** Root ancestor of a session (the session itself when it has no parent). */
  sessionRoot(sessionID: string): Promise<string>;
  switchAgent(sessionID: string, agentID: string): Promise<void>;
  /** Replace the `<context key="lifecycle">` session instruction entry. */
  setInstructions(sessionID: string, value: string): Promise<void>;
  clearInstructions(sessionID: string): Promise<void>;
  createApprovalForm(input: {
    sessionID: string;
    gate: ApprovalGate;
    title: string;
    description: string;
  }): Promise<string | undefined>;
  cancelForm(input: { sessionID: string; formID: string }): Promise<void>;
  /** Start or queue a regular user-style prompt on the session. */
  sendPrompt(sessionID: string, text: string): Promise<void>;
  /** Admit a synthetic continuation from inside the idle hook. */
  sendContinuation(sessionID: string, text: string): Promise<void>;
  verifyCommands(): VerifyCommand[];
  log(level: HostLogLevel, message: string, meta?: Record<string, unknown>): void;
}
