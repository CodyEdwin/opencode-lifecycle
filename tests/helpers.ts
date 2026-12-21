import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { DEFAULT_CONFIG } from "../src/config.js";
import type {
  ApprovalGate,
  LifecycleConfig,
  Snapshot,
  VerifyCommand,
} from "../src/engine/types.js";
import type { LifecycleHost, HostLogLevel } from "../src/host.js";

export function tempDir(prefix = "opencode-lifecycle-test-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function git(dir: string, args: string[]): string {
  return execFileSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
}

export function initGitProject(dir = tempDir("opencode-lifecycle-git-")): string {
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.name", "Test"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  writeFileSync(join(dir, "README.md"), "# Demo\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-q", "-m", "initial"]);
  return dir;
}

export interface FakeForm {
  id: string;
  sessionID: string;
  gate: ApprovalGate;
  title: string;
  description: string;
}

export interface FakeHostOptions {
  directory?: string;
  config?: Partial<Omit<LifecycleConfig, "loop">> & { loop?: Partial<LifecycleConfig["loop"]> };
  verifyCommands?: VerifyCommand[];
  now?: Date;
}

/** In-memory host for exercising LifecycleService without OpenCode. */
export class FakeHost implements LifecycleHost {
  readonly directory: string;
  readonly config: LifecycleConfig;
  snap: Snapshot;
  currentTime: Date;
  readonly switched: Array<{ sessionID: string; agentID: string }> = [];
  readonly instructions = new Map<string, string>();
  readonly clearedInstructions: string[] = [];
  readonly forms: FakeForm[] = [];
  readonly cancelledForms: Array<{ sessionID: string; formID: string }> = [];
  readonly prompts: Array<{ sessionID: string; text: string }> = [];
  readonly continuations: Array<{ sessionID: string; text: string }> = [];
  readonly logs: Array<{ level: HostLogLevel; message: string; meta?: Record<string, unknown> }> = [];
  readonly parents = new Map<string, string>();
  private verifyList: VerifyCommand[];
  private formCounter = 0;
  private snapshotCounter = 1;
  createFormError: Error | undefined;

  constructor(options: FakeHostOptions = {}) {
    this.directory = options.directory ?? tempDir();
    this.config = {
      ...DEFAULT_CONFIG,
      ...options.config,
      loop: { ...DEFAULT_CONFIG.loop, ...(options.config?.loop ?? {}) },
    };
    this.currentTime = options.now ?? new Date("2026-01-01T00:00:00.000Z");
    this.verifyList = options.verifyCommands ?? [];
    this.snap = { head: "head1", dirtyHash: "dirty1", at: this.currentTime.toISOString() };
  }

  now(): Date {
    return new Date(this.currentTime.getTime());
  }

  advanceClock(ms: number): void {
    this.currentTime = new Date(this.currentTime.getTime() + ms);
  }

  setVerifyCommands(commands: VerifyCommand[]): void {
    this.verifyList = commands;
  }

  verifyCommands(): VerifyCommand[] {
    return this.verifyList;
  }

  async snapshot(): Promise<Snapshot> {
    return { ...this.snap, at: this.now().toISOString() };
  }

  /** Simulate a workspace edit that makes earlier evidence stale. */
  bumpDirty(hash?: string): void {
    this.snapshotCounter += 1;
    this.snap = {
      ...this.snap,
      dirtyHash: hash ?? `dirty${this.snapshotCounter}`,
      at: this.now().toISOString(),
    };
  }

  bumpHead(hash?: string): void {
    this.snapshotCounter += 1;
    this.snap = {
      ...this.snap,
      head: hash ?? `head${this.snapshotCounter}`,
      dirtyHash: `clean${this.snapshotCounter}`,
      at: this.now().toISOString(),
    };
  }

  setParent(child: string, parent: string): void {
    this.parents.set(child, parent);
  }

  async sessionRoot(sessionID: string): Promise<string> {
    let current = sessionID;
    for (let depth = 0; depth < 12; depth += 1) {
      const parent = this.parents.get(current);
      if (!parent || parent === current) return current;
      current = parent;
    }
    return current;
  }

  async switchAgent(sessionID: string, agentID: string): Promise<void> {
    this.switched.push({ sessionID, agentID });
  }

  async setInstructions(sessionID: string, value: string): Promise<void> {
    this.instructions.set(sessionID, value);
  }

  async clearInstructions(sessionID: string): Promise<void> {
    this.instructions.delete(sessionID);
    this.clearedInstructions.push(sessionID);
  }

  async createApprovalForm(input: {
    sessionID: string;
    gate: ApprovalGate;
    title: string;
    description: string;
  }): Promise<string | undefined> {
    if (this.createFormError) throw this.createFormError;
    this.formCounter += 1;
    const id = `form-${this.formCounter}`;
    this.forms.push({ id, ...input });
    return id;
  }

  async cancelForm(input: { sessionID: string; formID: string }): Promise<void> {
    this.cancelledForms.push(input);
  }

  async sendPrompt(sessionID: string, text: string): Promise<void> {
    this.prompts.push({ sessionID, text });
  }

  async sendContinuation(sessionID: string, text: string): Promise<void> {
    this.continuations.push({ sessionID, text });
  }

  log(level: HostLogLevel, message: string, meta?: Record<string, unknown>): void {
    this.logs.push({ level, message, meta });
  }

  lastPrompt(): string {
    return this.prompts[this.prompts.length - 1]?.text ?? "";
  }

  lastContinuation(): string {
    return this.continuations[this.continuations.length - 1]?.text ?? "";
  }
}
