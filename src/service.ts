import { renderHandoff } from "./artifacts.js";
import { writeHandoffFile, listRuns, findRunBySession, findLatestActiveRun, readRunState, writeRunState } from "./store/run-store.js";
import {
  matchesReleaseCommand,
  matchesVerifyCommand,
} from "./config.js";
import {
  evaluateGate,
  isFresh,
  latestEvidence,
} from "./engine/gates.js";
import {
  buildContextBlock,
  formatStatus,
  nextStepHint,
  type ContextInput,
} from "./engine/format.js";
import { makeRunId, nextId, progressSignature } from "./engine/ids.js";
import {
  AUTOPILOT_AGENT_ID,
  agentForPhase,
  allowedTargets,
  isAutonomy,
  isTarget,
  isValidPhase,
  nextPhase,
  phaseLabel,
  PHASE_META,
  requiredPhases,
} from "./engine/phases.js";
import { createRunState, nextEntityId } from "./engine/state.js";
import type {
  ApprovalGate,
  Autonomy,
  Criterion,
  Evidence,
  EvidenceKind,
  EvidenceStatus,
  Finding,
  FindingStatus,
  GateCheck,
  GateResult,
  LifecycleConfig,
  Phase,
  RunState,
  Severity,
  Snapshot,
  Target,
  Task,
  TaskStatus,
  VerifyCommand,
} from "./engine/types.js";
import type { LifecycleHost } from "./host.js";
import { approvalRequestMessage, continuationPrompt, renderGateChecklist } from "./prompts.js";

export class LifecycleError extends Error {}

export interface PlanInput {
  brief?: string;
  summary?: string;
  criteria?: Array<string | { text: string }>;
  tasks?: Array<string | { title: string; detail?: string }>;
  replace?: boolean;
}

export interface TaskInput {
  id?: string;
  title?: string;
  status?: TaskStatus;
  detail?: string;
}

export interface CriterionInput {
  id?: string;
  text?: string;
  status?: "open" | "met";
  evidence?: string;
}

export interface EvidenceInput {
  name: string;
  status: EvidenceStatus;
  kind?: EvidenceKind;
  command?: string;
  exitCode?: number;
  summary?: string;
}

export interface FindingInput {
  id?: string;
  title?: string;
  severity?: Severity;
  status?: FindingStatus;
  detail?: string;
}

export interface RootCauseInput {
  summary: string;
  reproduction?: string;
  fixPlan?: string;
  symptom?: string;
}

export interface AdvanceInput {
  to?: string;
  reason?: string;
}

export type AdvanceOutcome =
  | { kind: "transitioned"; message: string; to: Phase | "done"; from: Phase }
  | { kind: "gate-failed"; message: string; gate: GateResult }
  | { kind: "awaiting-approval"; message: string; gate: ApprovalGate }
  | { kind: "waiting"; message: string }
  | { kind: "error"; message: string };

export interface StartRunInput {
  sessionID: string;
  goal: string;
  target?: Target;
  autonomy?: Autonomy;
  title?: string;
}

export interface IdleBackgroundItem {
  kind: string;
}

function trimOrUndefined(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function clampSummary(text: string | undefined, max = 400): string | undefined {
  const value = trimOrUndefined(text);
  if (!value) return undefined;
  const line = value.replace(/\s+/g, " ");
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function truncateMarkdown(text: string, max = 2400): string {
  const clean = text.trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

export class LifecycleService {
  private queue: Promise<unknown> = Promise.resolve();
  private readonly host: LifecycleHost;

  constructor(host: LifecycleHost) {
    this.host = host;
  }

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private get config(): LifecycleConfig {
    return this.host.config;
  }

  private nowIso(): string {
    return new Date(this.host.now()).toISOString();
  }

  private verifyCommands(): VerifyCommand[] {
    return this.host.verifyCommands();
  }

  /** Autopilot runs are fully autonomous: human approval checkpoints apply to guided runs only. */
  private approvalsFor(run: RunState): "gates" | "none" {
    return run.autonomy === "autopilot" ? "none" : this.config.approvals;
  }

  private async gateFor(run: RunState, snapshot: Snapshot): Promise<GateResult> {
    return evaluateGate(run.phase, run, {
      snapshot,
      verifyCommands: this.verifyCommands(),
      approvals: this.approvalsFor(run),
    });
  }

  private contextConfig(run: RunState): ContextInput["config"] {
    return {
      artifactDir: this.config.artifactDir,
      approvals: this.approvalsFor(run),
      verifyCommands: this.verifyCommands(),
    };
  }

  private async persist(run: RunState, snapshot?: Snapshot, gate?: GateResult) {
    run.updatedAt = this.nowIso();
    const snap = snapshot ?? (await this.host.snapshot());
    const resolvedGate = gate ?? (await this.gateFor(run, snap));
    await writeRunState(run, this.config, { snapshot: snap, gate: resolvedGate });
    if (run.sessionID) {
      if (run.status === "abandoned") {
        await this.host.clearInstructions(run.sessionID).catch(() => undefined);
      } else {
        const block = buildContextBlock({
          run,
          gate: resolvedGate,
          snapshot: snap,
          config: this.contextConfig(run),
        });
        await this.host.setInstructions(run.sessionID, block).catch((error) => {
          this.host.log("warn", "Failed to set lifecycle instructions", { error: String(error) });
        });
      }
    }
    return { snapshot: snap, gate: resolvedGate };
  }

  private async sessionRoot(sessionID: string): Promise<string> {
    let current = sessionID;
    for (let depth = 0; depth < 12; depth += 1) {
      const parent = await this.host.sessionRoot(current).catch(() => current);
      if (!parent || parent === current) return current;
      current = parent;
    }
    return current;
  }

  async resolveRun(sessionID: string): Promise<RunState | undefined> {
    const root = await this.sessionRoot(sessionID);
    const runs = (await listRuns(this.host.directory, this.config.artifactDir)).filter(
      (run) => run.sessionID === root,
    );
    if (runs.length === 0) return undefined;
    const byStatus = (statuses: RunState["status"][]) => runs.find((run) => statuses.includes(run.status));
    return (
      byStatus(["active"]) ??
      byStatus(["awaiting-approval"]) ??
      byStatus(["paused"]) ??
      byStatus(["blocked"]) ??
      runs[0]
    );
  }

  private async requireRun(sessionID: string): Promise<RunState> {
    const run = await this.resolveRun(sessionID);
    if (!run) {
      throw new LifecycleError(
        "No lifecycle run is bound to this session. Start one with the lifecycle tool action=start (or /goal <goal>) or attach an existing run with /lifecycle resume <runId>.",
      );
    }
    return run;
  }

  private assertMutable(run: RunState): void {
    if (run.status === "done") throw new LifecycleError(`Run ${run.id} is already complete. Start a new run for more work.`);
    if (run.status === "abandoned") throw new LifecycleError(`Run ${run.id} was abandoned. Start a new run.`);
  }

  private gateSummary(run: RunState, gate: GateResult): string {
    const done = gate.checks.filter((item) => item.ok).length;
    const lines = [`Gate to leave ${PHASE_META[run.phase].name}: ${gate.passed ? "PASSED" : gate.readyForApproval ? "READY FOR APPROVAL" : "BLOCKED"} (${done}/${gate.checks.length})`];
    for (const item of gate.checks) {
      lines.push(`- [${item.ok ? "x" : " "}] ${item.label}${item.detail ? ` — ${item.detail}` : ""}`);
    }
    return lines.join("\n");
  }

  private changeMessage(run: RunState, gate: GateResult, headline: string): string {
    return `${headline}\n\n${this.gateSummary(run, gate)}\n\nNext: ${nextStepHint(run, gate)}`;
  }

  // ---------------------------------------------------------------------------
  // Start / status / handoff
  // ---------------------------------------------------------------------------

  async startRun(input: StartRunInput): Promise<{ run: RunState; message: string }> {
    return this.exclusive(() => this.startRunInternal(input));
  }

  private async startRunInternal(input: StartRunInput): Promise<{ run: RunState; message: string }> {
    const goal = input.goal?.trim();
      if (!goal) throw new LifecycleError("A non-empty goal is required to start a lifecycle run.");
      const target = input.target ?? "released";
      if (!isTarget(target)) throw new LifecycleError(`Invalid target "${target}". Use implemented, released, or operated.`);
      const autonomy = input.autonomy ?? "guided";
      if (!isAutonomy(autonomy)) throw new LifecycleError(`Invalid autonomy "${autonomy}". Use guided or autopilot.`);

      const root = await this.sessionRoot(input.sessionID);
      const existing = await this.resolveRun(root);
      if (existing && ["active", "awaiting-approval", "paused", "blocked"].includes(existing.status)) {
        throw new LifecycleError(
          `Session already has lifecycle run ${existing.id} (${existing.status}, phase ${existing.phase}). Continue it with lifecycle status/advance, or finish it first with /lifecycle abandon.`,
        );
      }

      // Detach finished runs from this session so the session points at the new run.
      const previous = (await listRuns(this.host.directory, this.config.artifactDir)).filter(
        (run) => run.sessionID === root,
      );
      for (const run of previous) {
        run.sessionID = undefined;
        await writeRunState(run, this.config, {}).catch(() => undefined);
      }

      const now = this.host.now();
      const iso = now.toISOString();
      let runId = makeRunId(now);
      let attempts = 0;
      while (await readRunState(this.host.directory, this.config.artifactDir, runId)) {
        attempts += 1;
        runId = makeRunId(now, () => Math.random());
        if (attempts > 10) throw new LifecycleError("Could not allocate a unique run id.");
      }

      const snapshot = await this.host.snapshot();
      const run = createRunState({
        id: runId,
        goal,
        title: input.title,
        target,
        autonomy,
        directory: this.host.directory,
        now: iso,
        sessionID: root,
        snapshot,
      });
      const { gate } = await this.persist(run, snapshot);
      await this.ensureRunAgent(run);
      const modeLine =
        autonomy === "autopilot"
          ? "Autopilot is active and stays in the single Autopilot mode for the whole run. Phases are internal checkpoints; no human approval or permission confirmation is required. Keep working until the goal is reached; do not ask the user whether to continue."
          : "Guided mode: complete the current phase and call advance when its gate passes; the user drives the next step.";
      const message = [
        `Started lifecycle run ${run.id} — ${run.title}`,
        `Goal: ${goal}`,
        `Definition of done: ${target} (${requiredPhases(target).map((phase) => PHASE_META[phase].name).join(" -> ")})`,
        modeLine,
        "",
        this.gateSummary(run, gate),
        "",
        "Begin the Plan phase now. Inspect the project, then record the plan with the lifecycle tool action=plan.",
      ].join("\n");
      return { run, message };
  }

  /**
   * Read-only project-wide listing used by the RPC surface and the Durflow
   * integration. Runs are sorted newest-updated first.
   */
  async listProjectRuns(): Promise<RunState[]> {
    return listRuns(this.host.directory, this.config.artifactDir);
  }

  /** Read one lifecycle run by id (validated; never leaves the artifact directory). */
  async getProjectRun(runId: string): Promise<RunState | undefined> {
    const id = typeof runId === "string" ? runId.trim() : "";
    if (!id || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(id)) return undefined;
    return readRunState(this.host.directory, this.config.artifactDir, id);
  }

  /**
   * Start a lifecycle run on behalf of another plugin (e.g. Durflow) or a
   * background session. Idempotent for retries: if the session already has an
   * active/awaiting run with the same goal, that run is returned instead of
   * creating a duplicate or throwing. Sends the initial prompt so an Autopilot
   * run begins working immediately.
   */
  async startRunFromExternal(input: StartRunInput): Promise<{ run: RunState; message: string; existing: boolean }> {
    return this.exclusive(async () => {
      const goal = typeof input.goal === "string" ? input.goal.trim() : "";
      if (!goal) throw new LifecycleError("A non-empty goal is required to start a lifecycle run.");
      if (typeof input.sessionID !== "string" || !input.sessionID.trim()) {
        throw new LifecycleError("A sessionID is required to start a lifecycle run.");
      }
      const sessionID = input.sessionID.trim();
      const existing = await this.resolveRun(sessionID);
      if (existing && (existing.status === "active" || existing.status === "awaiting-approval") && existing.goal === goal) {
        return {
          run: existing,
          message: `Lifecycle run ${existing.id} is already active for this session (${existing.status}, phase ${PHASE_META[existing.phase].name}).`,
          existing: true,
        };
      }
      const result = await this.startRunInternal({ ...input, sessionID, goal });
      const run = result.run;
      await this.host.sendPrompt(
        sessionID,
        [
          `[opencode-lifecycle] Lifecycle run ${run.id} started (${run.autonomy}, target ${run.target}).`,
          result.message,
          run.autonomy === "autopilot"
            ? "Autopilot is active: do not ask the user whether to continue; keep going until the goal is reached or you must block with a concrete question."
            : "Guided mode: work on the current phase and call advance when its gate passes.",
        ].join("\n\n"),
      );
      return { ...result, existing: false };
    });
  }

  async status(sessionID: string): Promise<string> {
    const run = await this.resolveRun(sessionID);
    if (!run) {
      const active = await findLatestActiveRun(this.host.directory, this.config.artifactDir);
      const suffix = active ? ` The latest active run in this project is ${active.id}; attach it with /lifecycle resume ${active.id}.` : "";
      return `No lifecycle run is bound to this session. Start one with /goal <goal> or the lifecycle tool action=start.${suffix}`;
    }
    const snapshot = await this.host.snapshot();
    const gate = await this.gateFor(run, snapshot);
    return formatStatus(run, {
      gate,
      snapshot,
      config: { artifactDir: this.config.artifactDir },
    });
  }

  async handoff(sessionID: string): Promise<string> {
    return this.exclusive(() => this.handoffInternal(sessionID));
  }

  private async handoffInternal(sessionID: string): Promise<string> {
    const run = await this.requireRun(sessionID);
    const snapshot = await this.host.snapshot();
    const gate = await this.gateFor(run, snapshot);
    const path = await writeHandoffFile(run, this.config, { snapshot, gate });
    return [`Handoff written to ${path}`, "", renderHandoff(run, { snapshot, gate })].join("\n");
  }

  // ---------------------------------------------------------------------------
  // Planning & state mutation actions
  // ---------------------------------------------------------------------------

  private async cancelPending(run: RunState): Promise<void> {
    const pending = run.pendingApproval;
    run.pendingApproval = undefined;
    if (run.status === "awaiting-approval") {
      run.status = "active";
      run.statusReason = undefined;
    }
    if (pending?.formID && run.sessionID) {
      await this.host
        .cancelForm({ sessionID: run.sessionID, formID: pending.formID })
        .catch(() => undefined);
    }
  }

  private async invalidatePlanApproval(run: RunState): Promise<boolean> {
    let invalidated = false;
    if (run.approvals.plan) {
      delete run.approvals.plan;
      invalidated = true;
    }
    if (run.pendingApproval?.gate === "plan") {
      await this.cancelPending(run);
      invalidated = true;
    }
    return invalidated;
  }

  async planUpdate(sessionID: string, input: PlanInput): Promise<string> {
    return this.exclusive(async () => {
      const run = await this.requireRun(sessionID);
      this.assertMutable(run);
      const now = this.nowIso();
      let changed = false;
      let planStructureChanged = false;
      const notes: string[] = [];

      if (typeof input.brief === "string") {
        const next = input.brief.trim();
        if (next !== (run.brief ?? "")) {
          run.brief = next;
          changed = true;
          planStructureChanged = true;
        }
      }
      if (typeof input.summary === "string") {
        const next = input.summary.trim();
        if (next !== (run.planSummary ?? "")) {
          run.planSummary = next;
          changed = true;
          planStructureChanged = true;
        }
      }

      if (input.criteria !== undefined) {
        const incoming = input.criteria.map((item) => (typeof item === "string" ? item : item.text)).map((text) => text.trim()).filter(Boolean);
        if (input.replace) {
          const fresh: Criterion[] = [];
          // Preserve ids of matching criteria when replacing so references remain stable.
          const unused = new Map<string, Criterion[]>();
          for (const existing of run.criteria) {
            const key = existing.text.trim().toLowerCase();
            unused.set(key, [...(unused.get(key) ?? []), existing]);
          }
          for (const text of incoming) {
            const match = unused.get(text.toLowerCase())?.shift();
            if (match) {
              fresh.push({ ...match, text, updatedAt: now });
            } else {
              const id = nextId("c", fresh);
              fresh.push({ id, text, status: "open", updatedAt: now });
            }
          }
          run.criteria = fresh;
          planStructureChanged = true;
        } else {
          for (const text of incoming) {
            const exists = run.criteria.some((criterion) => criterion.text.trim().toLowerCase() === text.toLowerCase());
            if (exists) continue;
            const criterion: Criterion = {
              id: nextId("c", run.criteria),
              text,
              status: "open",
              updatedAt: now,
            };
            run.criteria.push(criterion);
            notes.push(`added criterion ${criterion.id}`);
            planStructureChanged = true;
          }
        }
      }

      if (input.tasks !== undefined) {
        const incoming = input.tasks.map((item) =>
          typeof item === "string" ? { title: item.trim() } : { title: (item.title ?? "").trim(), detail: item.detail?.trim() },
        ).filter((item) => item.title.length > 0);
        if (input.replace) {
          const existingByTitle = new Map<string, Task>();
          for (const task of run.tasks) existingByTitle.set(task.title.trim().toLowerCase(), task);
          const fresh: Task[] = [];
          for (const item of incoming) {
            const match = existingByTitle.get(item.title.toLowerCase());
            if (match) {
              fresh.push({ ...match, title: item.title, detail: item.detail ?? match.detail, updatedAt: now });
            } else {
              const id = nextId("t", fresh);
              fresh.push({ id, title: item.title, status: "todo", detail: item.detail, updatedAt: now });
            }
          }
          run.tasks = fresh;
          planStructureChanged = true;
        } else {
          for (const item of incoming) {
            const exists = run.tasks.some((task) => task.title.trim().toLowerCase() === item.title.toLowerCase());
            if (exists) continue;
            const task: Task = {
              id: nextId("t", run.tasks),
              title: item.title,
              status: "todo",
              detail: item.detail,
              updatedAt: now,
            };
            run.tasks.push(task);
            notes.push(`added task ${task.id}`);
            if (run.phase === "plan") planStructureChanged = true;
          }
        }
      }

      if (input.replace && (input.criteria !== undefined || input.tasks !== undefined)) {
        changed = true;
      }

      if (!changed && notes.length === 0) {
        const snapshot = await this.host.snapshot();
        return this.changeMessage(run, await this.gateFor(run, snapshot), "No plan changes were applied.");
      }

      let invalidated = false;
      if (planStructureChanged && run.phase === "plan") {
        invalidated = await this.invalidatePlanApproval(run);
      } else if (planStructureChanged && run.approvals.plan && run.phase !== "plan") {
        invalidated = await this.invalidatePlanApproval(run);
      }
      const snapshot = await this.host.snapshot();
      const { gate } = await this.persist(run, snapshot);
      const headline = `Plan updated${notes.length > 0 ? `: ${notes.join(", ")}` : ""}.${invalidated ? " Earlier plan approval was invalidated; the revised plan must be approved again." : ""}`;
      return this.changeMessage(run, gate, headline);
    });
  }

  async taskUpdate(sessionID: string, input: TaskInput): Promise<string> {
    return this.exclusive(async () => {
      const run = await this.requireRun(sessionID);
      this.assertMutable(run);
      const now = this.nowIso();
      let headline = "";
      let invalidatePlan = false;

      if (input.id) {
        const task = run.tasks.find((item) => item.id === input.id);
        if (!task) {
          throw new LifecycleError(`Task ${input.id} not found. Known tasks: ${run.tasks.map((item) => item.id).join(", ") || "(none)"}.`);
        }
        const changes: string[] = [];
        if (input.title !== undefined && input.title.trim() && input.title.trim() !== task.title) {
          task.title = input.title.trim();
          changes.push("title");
        }
        if (input.detail !== undefined) {
          const detail = input.detail.trim();
          if ((task.detail ?? "") !== detail) {
            task.detail = detail || undefined;
            changes.push("detail");
          }
        }
        if (input.status !== undefined) {
          if (!["todo", "doing", "done", "skipped"].includes(input.status)) {
            throw new LifecycleError(`Invalid task status "${input.status}". Use todo, doing, done, or skipped.`);
          }
          if (input.status !== task.status) {
            task.status = input.status;
            changes.push(`status=${input.status}`);
          }
          if (task.status === "skipped" && !task.detail?.trim()) {
            throw new LifecycleError(`Skipping task ${task.id} requires a reason. Pass detail="why this task is skipped".`);
          }
        }
        task.updatedAt = now;
        headline = changes.length > 0 ? `Task ${task.id} updated (${changes.join(", ")}): ${task.title}` : `Task ${task.id} unchanged.`;
      } else {
        const title = input.title?.trim();
        if (!title) throw new LifecycleError("Provide either id (to update a task) or title (to add a task).");
        const existing = run.tasks.find((item) => item.title.trim().toLowerCase() === title.toLowerCase());
        if (existing) {
          return this.changeMessage(run, await this.gateFor(run, await this.host.snapshot()), `Task "${title}" already exists as ${existing.id}.`);
        }
        const status: TaskStatus = input.status ?? "todo";
        if (!["todo", "doing", "done", "skipped"].includes(status)) {
          throw new LifecycleError(`Invalid task status "${status}". Use todo, doing, done, or skipped.`);
        }
        const detail = trimOrUndefined(input.detail);
        if (status === "skipped" && !detail) {
          throw new LifecycleError("Skipping a task requires a reason. Pass detail=\"why this task is skipped\".");
        }
        const task: Task = {
          id: nextEntityId(run, "task"),
          title,
          status,
          detail,
          updatedAt: now,
        };
        run.tasks.push(task);
        headline = `Added task ${task.id}: ${task.title}`;
        if (run.phase === "plan") invalidatePlan = true;
      }

      if (invalidatePlan) await this.invalidatePlanApproval(run);
      const snapshot = await this.host.snapshot();
      const { gate } = await this.persist(run, snapshot);
      return this.changeMessage(run, gate, headline);
    });
  }

  async criterionUpdate(sessionID: string, input: CriterionInput): Promise<string> {
    return this.exclusive(async () => {
      const run = await this.requireRun(sessionID);
      this.assertMutable(run);
      const now = this.nowIso();
      let headline = "";
      let structuralChange = false;

      let criterion: Criterion | undefined;
      if (input.id) {
        criterion = run.criteria.find((item) => item.id === input.id);
        if (!criterion) {
          throw new LifecycleError(`Criterion ${input.id} not found. Known criteria: ${run.criteria.map((item) => item.id).join(", ") || "(none)"}.`);
        }
      } else if (input.text) {
        criterion = run.criteria.find((item) => item.text.trim().toLowerCase() === input.text!.trim().toLowerCase());
      } else {
        throw new LifecycleError("Provide either id (to update a criterion) or text (to add one).");
      }

      if (!criterion) {
        const text = input.text!.trim();
        criterion = {
          id: nextEntityId(run, "criterion"),
          text,
          status: input.status ?? "open",
          evidence: trimOrUndefined(input.evidence),
          updatedAt: now,
        };
        run.criteria.push(criterion);
        headline = `Added acceptance criterion ${criterion.id}: ${criterion.text}`;
        structuralChange = true;
      } else {
        const changes: string[] = [];
        if (input.text !== undefined && input.text.trim() && input.text.trim() !== criterion.text) {
          criterion.text = input.text.trim();
          changes.push("text");
          structuralChange = true;
        }
        if (input.status !== undefined) {
          if (input.status !== "open" && input.status !== "met") {
            throw new LifecycleError(`Invalid criterion status "${input.status}". Use open or met.`);
          }
          if (criterion.status !== input.status) {
            criterion.status = input.status;
            changes.push(`status=${input.status}`);
          }
        }
        if (input.evidence !== undefined) {
          const evidence = input.evidence.trim();
          if ((criterion.evidence ?? "") !== evidence) {
            criterion.evidence = evidence || undefined;
            changes.push("evidence");
          }
        }
        criterion.updatedAt = now;
        headline = changes.length > 0 ? `Criterion ${criterion.id} updated (${changes.join(", ")}): ${criterion.text}` : `Criterion ${criterion.id} unchanged.`;
      }

      if (structuralChange) await this.invalidatePlanApproval(run);
      const snapshot = await this.host.snapshot();
      const { gate } = await this.persist(run, snapshot);
      return this.changeMessage(run, gate, headline);
    });
  }

  private appendEvidence(
    run: RunState,
    input: {
      name: string;
      status: EvidenceStatus;
      kind: EvidenceKind;
      command?: string;
      exitCode?: number;
      summary?: string;
      source: Evidence["source"];
    },
    snapshot: Snapshot,
    now: string,
  ): Evidence {
    const evidence: Evidence = {
      id: nextEntityId(run, "evidence"),
      kind: input.kind,
      name: input.name,
      status: input.status,
      command: trimOrUndefined(input.command),
      exitCode: Number.isFinite(input.exitCode) ? input.exitCode : undefined,
      summary: clampSummary(input.summary, 500),
      source: input.source,
      phase: run.phase,
      snapshot,
      at: now,
    };
    run.evidence.push(evidence);
    return evidence;
  }

  async recordEvidence(sessionID: string, input: EvidenceInput): Promise<string> {
    return this.exclusive(async () => {
      const run = await this.requireRun(sessionID);
      this.assertMutable(run);
      const name = input.name?.trim();
      if (!name) throw new LifecycleError("Evidence name is required (for example the verification check name).");
      if (input.status !== "pass" && input.status !== "fail") {
        throw new LifecycleError('Evidence status must be "pass" or "fail".');
      }
      const kinds: EvidenceKind[] = ["command", "check", "manual", "review", "release"];
      const kind: EvidenceKind = input.kind ?? (input.command ? "command" : "check");
      if (!kinds.includes(kind)) {
        throw new LifecycleError(`Invalid evidence kind "${input.kind}". Use command, check, manual, review, or release.`);
      }
      const now = this.nowIso();
      const snapshot = await this.host.snapshot();
      const evidence = this.appendEvidence(
        run,
        {
          name: name.slice(0, 120),
          status: input.status,
          kind,
          command: input.command,
          exitCode: input.exitCode,
          summary: input.summary,
          source: "agent",
        },
        snapshot,
        now,
      );
      const { gate } = await this.persist(run, snapshot);
      const fresh = isFresh(evidence, snapshot) ? "fresh for the current workspace" : "stale";
      return this.changeMessage(
        run,
        gate,
        `Recorded evidence ${evidence.id}: ${evidence.name} ${evidence.status.toUpperCase()} (${evidence.kind}, ${fresh})${evidence.summary ? ` — ${evidence.summary}` : ""}`,
      );
    });
  }

  async recordRootCause(sessionID: string, input: RootCauseInput): Promise<string> {
    return this.exclusive(async () => {
      const run = await this.requireRun(sessionID);
      this.assertMutable(run);
      if (run.phase !== "debug") {
        throw new LifecycleError(
          `root_cause can only be recorded in the Debug phase (current phase: ${PHASE_META[run.phase].name}). Transition to debug first with action=advance to=debug reason="<symptom>".`,
        );
      }
      const summary = input.summary?.trim();
      if (!summary) throw new LifecycleError("Root cause summary is required.");
      const now = this.nowIso();
      if (!run.debug) {
        run.debug = {
          round: run.debugHistory.length + 1,
          enteredAt: now,
          symptom: trimOrUndefined(input.symptom) ?? "Failure under investigation",
        };
      }
      if (input.symptom?.trim()) run.debug.symptom = input.symptom.trim();
      run.debug.rootCause = summary;
      if (input.reproduction !== undefined) run.debug.reproduction = trimOrUndefined(input.reproduction);
      if (input.fixPlan !== undefined) run.debug.fixPlan = trimOrUndefined(input.fixPlan);
      run.debug.recordedAt = now;
      const snapshot = await this.host.snapshot();
      const { gate } = await this.persist(run, snapshot);
      return this.changeMessage(run, gate, `Debug round ${run.debug.round} root cause recorded.`);
    });
  }

  async findingUpdate(sessionID: string, input: FindingInput): Promise<string> {
    return this.exclusive(async () => {
      const run = await this.requireRun(sessionID);
      this.assertMutable(run);
      const now = this.nowIso();
      const severities: Severity[] = ["blocker", "major", "minor", "nit"];
      const statuses: FindingStatus[] = ["open", "resolved", "accepted"];
      let headline = "";

      if (input.id) {
        const finding = run.findings.find((item) => item.id === input.id);
        if (!finding) {
          throw new LifecycleError(`Finding ${input.id} not found. Known findings: ${run.findings.map((item) => item.id).join(", ") || "(none)"}.`);
        }
        const nextSeverity = input.severity ?? finding.severity;
        if (input.severity !== undefined && !severities.includes(input.severity)) {
          throw new LifecycleError(`Invalid severity "${input.severity}". Use blocker, major, minor, or nit.`);
        }
        if (input.status !== undefined && !statuses.includes(input.status)) {
          throw new LifecycleError(`Invalid finding status "${input.status}". Use open, resolved, or accepted.`);
        }
        const nextStatus = input.status ?? finding.status;
        if (nextStatus === "accepted" && (nextSeverity === "blocker" || nextSeverity === "major")) {
          throw new LifecycleError("Blocker and major findings cannot be accepted; they must be fixed and marked resolved.");
        }
        const changes: string[] = [];
        if (input.title?.trim() && input.title.trim() !== finding.title) {
          finding.title = input.title.trim();
          changes.push("title");
        }
        if (input.detail !== undefined && (finding.detail ?? "") !== input.detail.trim()) {
          finding.detail = input.detail.trim() || undefined;
          changes.push("detail");
        }
        if (nextSeverity !== finding.severity) {
          finding.severity = nextSeverity;
          changes.push(`severity=${nextSeverity}`);
        }
        if (nextStatus !== finding.status) {
          finding.status = nextStatus;
          changes.push(`status=${nextStatus}`);
        }
        finding.updatedAt = now;
        headline = changes.length > 0 ? `Finding ${finding.id} updated (${changes.join(", ")})` : `Finding ${finding.id} unchanged.`;
      } else {
        const title = input.title?.trim();
        if (!title) throw new LifecycleError("Provide id (to update a finding) or title and severity (to add one).");
        const severity = input.severity ?? "major";
        if (!severities.includes(severity)) {
          throw new LifecycleError(`Invalid severity "${severity}". Use blocker, major, minor, or nit.`);
        }
        const status = input.status ?? "open";
        if (!statuses.includes(status)) {
          throw new LifecycleError(`Invalid finding status "${status}". Use open, resolved, or accepted.`);
        }
        if (status === "accepted" && (severity === "blocker" || severity === "major")) {
          throw new LifecycleError("Blocker and major findings cannot be accepted; record them as open.");
        }
        const finding: Finding = {
          id: nextEntityId(run, "finding"),
          title,
          severity,
          status,
          detail: trimOrUndefined(input.detail),
          createdIn: run.phase,
          updatedAt: now,
        };
        run.findings.push(finding);
        headline = `Added finding ${finding.id} [${finding.severity}]: ${finding.title}`;
      }

      const snapshot = await this.host.snapshot();
      const { gate } = await this.persist(run, snapshot);
      return this.changeMessage(run, gate, headline);
    });
  }

  async decisionRecord(sessionID: string, input: { title?: string; choice?: string; rationale?: string }): Promise<string> {
    return this.exclusive(async () => {
      const run = await this.requireRun(sessionID);
      this.assertMutable(run);
      const title = input.title?.trim();
      const choice = input.choice?.trim();
      if (!title || !choice) throw new LifecycleError("Decision requires title and choice.");
      const now = this.nowIso();
      const decision = {
        id: nextEntityId(run, "decision"),
        title,
        choice,
        rationale: trimOrUndefined(input.rationale),
        at: now,
      };
      run.decisions.push(decision);
      const snapshot = await this.host.snapshot();
      const { gate } = await this.persist(run, snapshot);
      return this.changeMessage(run, gate, `Recorded decision ${decision.id}: ${decision.title} — ${decision.choice}`);
    });
  }

  async block(sessionID: string, reason: string | undefined): Promise<string> {
    return this.exclusive(async () => {
      const run = await this.requireRun(sessionID);
      this.assertMutable(run);
      const text = reason?.trim();
      if (!text) throw new LifecycleError("block requires a concrete reason describing what the user must answer or provide.");
      if (run.status === "done") throw new LifecycleError("Run is already complete.");
      await this.cancelPending(run);
      run.status = "blocked";
      run.statusReason = text.slice(0, 600);
      await this.persist(run);
      return `Lifecycle run ${run.id} is blocked: ${run.statusReason}\nAutopilot will not continue automatically. The user can unblock it with /lifecycle resume.`;
    });
  }

  // ---------------------------------------------------------------------------
  // Transitions
  // ---------------------------------------------------------------------------

  /** Guided runs switch to each phase's mode; autopilot runs never switch per phase. */
  private async switchForPhase(run: RunState, target: Phase | "done"): Promise<void> {
    if (run.autonomy === "autopilot") return;
    if (target === "done" || !this.config.autoSwitchAgent || !run.sessionID) return;
    try {
      await this.host.switchAgent(run.sessionID, agentForPhase(target));
    } catch (error) {
      this.host.log("warn", "Could not switch agent for phase", { target, error: String(error) });
    }
  }

  /** Select the mode for the run itself: Autopilot for autonomous runs, the phase mode for guided runs. */
  private async ensureRunAgent(run: RunState): Promise<void> {
    if (!this.config.autoSwitchAgent || !run.sessionID) return;
    const agentID = run.autonomy === "autopilot" ? AUTOPILOT_AGENT_ID : agentForPhase(run.phase);
    try {
      await this.host.switchAgent(run.sessionID, agentID);
    } catch (error) {
      this.host.log("warn", "Could not switch agent for run", { agentID, error: String(error) });
    }
  }

  private performTransition(
    run: RunState,
    target: Phase | "done",
    options: { reason?: string; via: "tool" | "command" | "auto"; forward: boolean },
    now: string,
  ): { from: Phase } {
    const from = run.phase;
    run.transitions.push({
      from,
      to: target,
      at: now,
      reason: trimOrUndefined(options.reason),
      via: options.via,
    });
    run.counters.stalled = 0;
    run.counters.lastSignature = undefined;
    if (options.forward) run.counters.gatePasses += 1;
    run.pendingApproval = undefined;
    run.statusReason = undefined;

    if (target === "done") {
      run.status = "done";
      run.finishedAt = now;
      return { from };
    }

    run.phase = target;
    run.status = "active";

    if (target === "plan") {
      delete run.approvals.plan;
      delete run.approvals.release;
    } else if (target === "build" || target === "verify" || target === "debug" || target === "review") {
      delete run.approvals.release;
    }

    if (target === "debug") {
      if (run.debug) run.debugHistory.push(run.debug);
      run.debug = {
        round: run.debugHistory.length + 1,
        enteredAt: now,
        symptom: trimOrUndefined(options.reason) ?? "Failure under investigation",
      };
    }
    return { from };
  }

  private transitionMessage(run: RunState, from: Phase, target: Phase | "done"): string {
    if (target === "done") {
      const lines = [
        `Lifecycle run ${run.id} is COMPLETE — definition of done "${run.target}" reached.`,
        "",
        "Give the user a concise final report:",
        "- What changed and why.",
        "- How it was verified (fresh evidence summary).",
        "- Where the artifacts and handoff notes are.",
        "- Any remaining follow-ups or accepted minor findings.",
        "Do not start new work under this run.",
      ];
      return lines.join("\n");
    }
    const meta = PHASE_META[target];
    if (run.autonomy === "autopilot") {
      return [
        `Phase changed: ${PHASE_META[from].name} -> ${meta.name} (run ${run.id}).`,
        "You remain in Autopilot mode — do not switch modes or restart planning. The updated Lifecycle Run context now contains the guidance for this phase.",
        `${meta.name}: ${meta.summary}`,
        "Continue working toward the goal now, using the new phase guidance. Do not stop to ask the user whether to continue.",
      ].join("\n");
    }
    const lines = [
      `Phase changed: ${PHASE_META[from].name} -> ${meta.name} (run ${run.id}).`,
      `Session mode is now ${meta.name} (${meta.agentID}).`,
      meta.summary,
      "End your turn with a one-line status. The next phase is ready when the user continues (or run /lifecycle next).",
    ];
    return lines.join("\n");
  }

  private async advanceInternal(
    sessionID: string,
    input: AdvanceInput,
    via: "tool" | "command",
  ): Promise<AdvanceOutcome> {
    const run = await this.requireRun(sessionID);
    if (run.status === "done") return { kind: "error", message: `Run ${run.id} is already complete.` };
    if (run.status === "abandoned") return { kind: "error", message: `Run ${run.id} was abandoned. Start a new run.` };
    if (run.status === "paused" || run.status === "blocked") {
      return {
        kind: "error",
        message: `Run ${run.id} is ${run.status}${run.statusReason ? `: ${run.statusReason}` : ""}. The user must run /lifecycle resume before advancing.`,
      };
    }
    if (run.status === "awaiting-approval" && run.pendingApproval) {
      return {
        kind: "waiting",
        message: `Waiting for human approval of the ${run.pendingApproval.gate}. Stop and let the user answer the approval form (or run /lifecycle approve or /lifecycle reject). The run resumes automatically after the decision.`,
      };
    }

    const next = nextPhase(run.phase, run.target);
    const allowed = allowedTargets(run.phase, run.target);
    let requested: Phase | "done" | undefined;
    if (input.to !== undefined && input.to !== "") {
      if (input.to === "done") {
        requested = "done";
      } else if (isValidPhase(input.to)) {
        requested = input.to;
      } else {
        return { kind: "error", message: `Unknown phase "${input.to}". Valid phases: ${Object.keys(PHASE_META).join(", ")}, done.` };
      }
    }
    const target = requested ?? next;
    if (!allowed.includes(target)) {
      return {
        kind: "error",
        message: `Cannot transition from ${PHASE_META[run.phase].name} to ${phaseLabel(target)}. Allowed next steps: ${allowed.map((item) => phaseLabel(item)).join(", ")}.`,
      };
    }

    const forward = target === next;
    const now = this.nowIso();

    if (!forward) {
      const reason = input.reason?.trim();
      if (!reason) {
        return {
          kind: "error",
          message: `A reason is required to transition from ${PHASE_META[run.phase].name} to ${phaseLabel(target)}. Call advance again with reason="..." explaining what must be addressed.`,
        };
      }
      const snapshot = await this.host.snapshot();
      const { from } = this.performTransition(run, target, { reason, via, forward: false }, now);
      await this.switchForPhase(run, target);
      await this.persist(run, snapshot);
      return { kind: "transitioned", from, to: target, message: this.transitionMessage(run, from, target) };
    }

    const snapshot = await this.host.snapshot();
    const gate = await this.gateFor(run, snapshot);
    const approvalMissing = Boolean(gate.approvalGate) && !gate.passed && gate.checks.some((item) => item.kind === "approval" && !item.ok);
    // For Release, approval is requested before the publish/deploy happens; the
    // release-outcome evidence is recorded afterwards, so it does not block the
    // approval request (it still blocks finishing the phase).
    const approvalBlockers = gate.checks.filter(
      (item) =>
        !item.ok &&
        item.kind !== "approval" &&
        !(gate.approvalGate === "release" && item.id === "release-evidence"),
    );
    const workFailures = gate.checks.filter((item) => !item.ok && item.kind !== "approval");
    if (workFailures.length > 0 && !(approvalMissing && approvalBlockers.length === 0)) {
      const lines = [
        `Cannot leave ${PHASE_META[run.phase].name} yet: the gate is not met (${gate.checks.filter((item) => item.ok).length}/${gate.checks.length} checks pass).`,
        "",
        ...gate.checks.filter((item) => !item.ok).map((item) => `- [ ] ${item.label}${item.detail ? ` — ${item.detail}` : ""}`),
        "",
        "Address the open checks, then call lifecycle advance again.",
      ];
      return { kind: "gate-failed", gate, message: lines.join("\n") };
    }

    if (approvalMissing && gate.approvalGate) {
      const approvalGate = gate.approvalGate;
      if (run.pendingApproval?.gate === approvalGate) {
        return {
          kind: "waiting",
          message: `Approval for the ${approvalGate} is already pending. Stop and wait for the human to answer the form (or run /lifecycle approve or /lifecycle reject).`,
        };
      }
      const current = run.approvals[approvalGate];
      if (current?.decision === "rejected") {
        // Rejection feedback is expected to be addressed before re-requesting; still allow a fresh request.
        this.host.log("info", "Re-requesting approval after rejection", { run: run.id, gate: approvalGate });
      }
      const sessionForForm = run.sessionID ?? (await this.sessionRoot(sessionID));
      run.sessionID = sessionForForm;
      let formID: string | undefined;
      try {
        formID = await this.host.createApprovalForm({
          sessionID: sessionForForm,
          gate: approvalGate,
          title:
            approvalGate === "plan"
              ? `Approve the plan for "${run.title}"`
              : `Approve release for "${run.title}"`,
          description: this.approvalFormDescription(run, approvalGate),
        });
      } catch (error) {
        this.host.log("warn", "Could not create approval form; falling back to /lifecycle approve", {
          error: String(error),
        });
      }
      run.pendingApproval = { gate: approvalGate, formID, since: now };
      run.status = "awaiting-approval";
      run.statusReason = `awaiting ${approvalGate} approval`;
      await this.persist(run, snapshot);
      const message = [
        approvalRequestMessage(approvalGate),
        "",
        formID
          ? `An approval form (${formID}) is open in this session.`
          : "No interactive form was available: ask the user to run /lifecycle approve or /lifecycle reject (with optional notes).",
        "",
        this.gateSummary(run, await this.gateFor(run, snapshot)),
      ].join("\n");
      return { kind: "awaiting-approval", gate: approvalGate, message };
    }

    const { from } = this.performTransition(run, target, {
      reason: input.reason,
      via,
      forward: true,
    }, now);
    await this.switchForPhase(run, target);
    await this.persist(run, snapshot);
    return { kind: "transitioned", from, to: target, message: this.transitionMessage(run, from, target) };
  }

  private approvalFormDescription(run: RunState, gate: ApprovalGate): string {
    if (gate === "plan") {
      const lines = [
        `Goal: ${run.goal}`,
        "",
        "Approach:",
        truncateMarkdown(run.brief ? `Brief: ${run.brief}` : "", 700),
        truncateMarkdown(run.planSummary ?? "", 1200),
        "",
        `Acceptance criteria (${run.criteria.length}): ${run.criteria.map((item) => `${item.id} ${item.text}`).join("; ")}`,
        `Tasks (${run.tasks.length}): ${run.tasks.map((item) => `${item.id} ${item.title}`).join("; ")}`,
        "",
        `Artifacts: ${run.directory}/${this.config.artifactDir}/runs/${run.id}/`,
        "Approve to move the run into the Build phase. Reject (with notes) to send the plan back for revision.",
      ];
      return lines.join("\n");
    }
    const verify = latestEvidence(run, (item) => item.kind === "command" || item.kind === "check");
    const review = latestEvidence(run, (item) => item.kind === "review");
    const lines = [
      `Goal: ${run.goal}`,
      "",
      `Acceptance criteria met: ${run.criteria.filter((item) => item.status === "met").length}/${run.criteria.length}`,
      `Fresh verification: ${verify ? `${verify.name} ${verify.status}` : "none recorded"}${review ? `; review: ${review.summary ?? review.status}` : ""}`,
      `Findings: ${run.findings.filter((item) => item.status === "open").length} open of ${run.findings.length}`,
      "",
      "Approve to allow the Release phase to run publish/deploy/release commands. Reject (with notes) to stop the release and send feedback.",
      `Artifacts: ${run.directory}/${this.config.artifactDir}/runs/${run.id}/`,
    ];
    return lines.join("\n");
  }

  async advanceTool(sessionID: string, input: AdvanceInput): Promise<string> {
    return this.exclusive(async () => {
      const outcome = await this.advanceInternal(sessionID, input, "tool");
      return outcome.message;
    });
  }

  // ---------------------------------------------------------------------------
  // Approvals
  // ---------------------------------------------------------------------------

  private async applyApproval(
    run: RunState,
    gate: ApprovalGate,
    approved: boolean,
    notes: string | undefined,
    source: "form" | "command",
    sessionID: string,
  ): Promise<void> {
    const now = this.nowIso();
    const pending = run.pendingApproval;
    run.pendingApproval = undefined;
    run.status = "active";
    run.statusReason = undefined;
    run.approvals[gate] = {
      decision: approved ? "approved" : "rejected",
      notes: trimOrUndefined(notes),
      at: now,
      source,
    };
    if (pending?.formID && source === "command") {
      await this.host.cancelForm({ sessionID, formID: pending.formID }).catch(() => undefined);
    }

    if (!approved) {
      await this.persist(run);
      await this.host.sendPrompt(
        sessionID,
        [
          `[opencode-lifecycle] The human rejected the ${gate} for run ${run.id}.`,
          run.approvals[gate]?.notes ? `Feedback: ${run.approvals[gate]!.notes}` : "No feedback notes were provided.",
          run.phase === "plan"
            ? "Revise the plan to address the feedback (use lifecycle action=plan / task / criterion), then call lifecycle action=advance again to request approval."
            : "Address the feedback in the current phase, then call lifecycle action=advance again to request approval.",
          "Do not try to bypass the gate.",
        ].join("\n"),
      );
      return;
    }

    const snapshot = await this.host.snapshot();
    let gateResult = await this.gateFor(run, snapshot);
    const isGatePhase = (run.phase === "plan" && gate === "plan") || (run.phase === "release" && gate === "release");
    if (isGatePhase && gateResult.passed) {
      const next = nextPhase(run.phase, run.target);
      const { from } = this.performTransition(run, next, { reason: `${gate} approved by human`, via: "auto", forward: true }, now);
      await this.switchForPhase(run, next);
      await this.persist(run, snapshot);
      await this.host.sendPrompt(
        sessionID,
        [
          `[opencode-lifecycle] Human approved the ${gate} for run ${run.id}.`,
          next === "done"
            ? `Run ${run.id} is complete. Give the final report now.`
            : `Phase changed: ${PHASE_META[from].name} -> ${PHASE_META[next].name}. Continue working toward the goal now using the injected Lifecycle Run context. Do not ask the user whether to continue.`,
        ].join("\n"),
      );
      return;
    }

    gateResult = await this.persist(run, snapshot).then((result) => result.gate);
    const remaining = gateResult.checks.filter((item) => !item.ok);
    await this.host.sendPrompt(
      sessionID,
      [
        `[opencode-lifecycle] Human approved the ${gate} for run ${run.id}.`,
        remaining.length > 0
          ? `Continue the ${PHASE_META[run.phase].name} phase. Remaining gate checks:\n${renderGateChecklist(gateResult)}`
          : `Continue the ${PHASE_META[run.phase].name} phase.`,
        gate === "release"
          ? "Perform the release actions the project supports, verify the result, record evidence kind=release status=pass, then call lifecycle action=advance. Approval is already recorded."
          : "Continue and call lifecycle action=advance when the gate passes.",
      ].join("\n"),
    );
  }

  private async approveInternal(
    sessionID: string,
    approved: boolean,
    notes: string | undefined,
    source: "form" | "command",
  ): Promise<{ handled: boolean; message?: string }> {
    const run = await this.resolveRun(sessionID);
    if (!run) return { handled: false, message: "No lifecycle run is bound to this session." };
    if (run.status === "done" || run.status === "abandoned") {
      return { handled: false, message: `Run ${run.id} is ${run.status}.` };
    }
    const gate: ApprovalGate | undefined = run.pendingApproval?.gate ?? (run.phase === "plan" ? "plan" : run.phase === "release" ? "release" : undefined);
    if (!gate) {
      return {
        handled: false,
        message: `Run ${run.id} is in the ${PHASE_META[run.phase].name} phase; there is no plan or release approval pending.`,
      };
    }
    const root = run.sessionID ?? (await this.sessionRoot(sessionID));
    run.sessionID = root;
    await this.applyApproval(run, gate, approved, notes, source, sessionID);
    return { handled: true };
  }

  async formReplied(input: {
    formID: string;
    sessionID: string;
    answer: Record<string, unknown>;
  }): Promise<void> {
    return this.exclusive(async () => {
      const runs = await listRuns(this.host.directory, this.config.artifactDir);
      const run = runs.find((item) => item.pendingApproval?.formID === input.formID);
      if (!run || !run.pendingApproval) return;
      const answer = input.answer ?? {};
      const decisionRaw = answer.decision;
      const approved =
        answer.approve === true ||
        decisionRaw === true ||
        (typeof decisionRaw === "string" && ["approve", "approved", "yes", "true"].includes(decisionRaw.trim().toLowerCase()));
      const notes =
        typeof answer.notes === "string"
          ? answer.notes
          : typeof answer.feedback === "string"
            ? answer.feedback
            : undefined;
      run.sessionID = input.sessionID || run.sessionID;
      await this.applyApproval(run, run.pendingApproval.gate, approved, notes, "form", input.sessionID);
    });
  }

  async formCancelled(input: { formID: string; sessionID?: string }): Promise<void> {
    return this.exclusive(async () => {
      const runs = await listRuns(this.host.directory, this.config.artifactDir);
      const run = runs.find((item) => item.pendingApproval?.formID === input.formID);
      if (!run) return;
      run.pendingApproval = undefined;
      run.status = "paused";
      run.statusReason = "approval form cancelled";
      await this.persist(run);
    });
  }

  // ---------------------------------------------------------------------------
  // Autopilot loop (called from the idle hook)
  // ---------------------------------------------------------------------------

  private async blockRun(run: RunState, reason: string, snapshot?: Snapshot): Promise<void> {
    await this.cancelPending(run);
    run.status = "blocked";
    run.statusReason = reason.slice(0, 600);
    await this.persist(run, snapshot);
  }

  async handleIdle(sessionID: string, background: ReadonlyArray<IdleBackgroundItem>): Promise<string> {
    return this.exclusive(async () => {
      if (background.length > 0) return "background";
      const run = await findRunBySession(this.host.directory, this.config.artifactDir, sessionID);
      if (!run || run.autonomy !== "autopilot") return "none";
      if (run.status !== "active") return "none";
      if (run.sessionID !== sessionID) return "none";

      const nowMs = this.host.now().getTime();
      const createdMs = Date.parse(run.createdAt);
      const elapsedMinutes = Number.isFinite(createdMs) ? (nowMs - createdMs) / 60_000 : 0;
      if (elapsedMinutes > this.config.loop.maxRunMinutes) {
        await this.blockRun(run, `time budget of ${this.config.loop.maxRunMinutes} minutes exceeded`);
        await this.host.sendPrompt(
          sessionID,
          `[opencode-lifecycle] Autopilot stopped: the time budget (${this.config.loop.maxRunMinutes} minutes) was exceeded. Report the current status to the user, explain what remains, and stop. The user can continue with /lifecycle resume.`,
        );
        return "blocked";
      }

      const snapshot = await this.host.snapshot();
      let gate = await this.gateFor(run, snapshot);
      let autoAdvanced: string | undefined;

      if (gate.passed) {
        const target = nextPhase(run.phase, run.target);
        const { from } = this.performTransition(
          run,
          target,
          { reason: "auto-advanced: gate passed", via: "auto", forward: true },
          this.nowIso(),
        );
        await this.switchForPhase(run, target);
        if (target === "done") {
          await this.persist(run, snapshot);
          await this.host.sendPrompt(
            sessionID,
            `[opencode-lifecycle] Lifecycle run ${run.id} reached its definition of done (${run.target}) and is complete. Give the final report now: what changed, how it was verified, where the artifacts are, and any follow-ups. Do not start new work under this run.`,
          );
          return "completed";
        }
        autoAdvanced = `The gate for ${PHASE_META[from].name} passed and the run auto-advanced to ${PHASE_META[target].name} (mode: ${PHASE_META[target].name}).`;
        gate = await this.gateFor(run, snapshot);
      }

      if (run.counters.continuations >= this.config.loop.maxContinuations) {
        await this.blockRun(run, `continuation budget of ${this.config.loop.maxContinuations} exhausted`, snapshot);
        await this.host.sendPrompt(
          sessionID,
          `[opencode-lifecycle] Autopilot stopped: the continuation budget (${this.config.loop.maxContinuations}) was exhausted. Report the current status, what was completed, and what remains, then stop. The user can continue with /lifecycle resume.`,
        );
        return "blocked";
      }

      const signature = `${progressSignature(run)}\n${snapshot.head ?? ""}\n${snapshot.dirtyHash}`;
      if (run.counters.lastSignature === signature) {
        run.counters.stalled = (run.counters.stalled ?? 0) + 1;
      } else {
        run.counters.stalled = 0;
        run.counters.lastSignature = signature;
      }
      if (run.counters.stalled >= this.config.loop.maxStalled) {
        await this.blockRun(
          run,
          `no measurable progress after ${run.counters.stalled} consecutive continuations`,
          snapshot,
        );
        await this.host.sendPrompt(
          sessionID,
          `[opencode-lifecycle] Autopilot stopped because no measurable progress was made for ${run.counters.stalled} consecutive continuations in the ${PHASE_META[run.phase].name} phase. Explain what is blocking progress and what the user should do next, then stop. The user can continue with /lifecycle resume after intervening.`,
        );
        return "blocked";
      }

      run.counters.continuations += 1;
      await this.persist(run, snapshot, gate);
      const prompt = [
        autoAdvanced ? `${autoAdvanced}\n` : "",
        continuationPrompt(run, gate),
      ].join("");
      try {
        await this.host.sendContinuation(sessionID, prompt);
      } catch (error) {
        this.host.log("error", "Failed to admit autopilot continuation", { error: String(error) });
        return "error";
      }
      return "continued";
    });
  }

  // ---------------------------------------------------------------------------
  // Hooks: evidence capture + permission gate
  // ---------------------------------------------------------------------------

  private extractResultText(result: unknown): string {
    if (!result || typeof result !== "object") return "";
    const content = (result as { content?: unknown }).content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content
        .map((part) => (part && typeof part === "object" && typeof (part as any).text === "string" ? (part as any).text : ""))
        .filter(Boolean)
        .join("\n");
    }
    return "";
  }

  private observedFailure(text: string): boolean {
    if (!text) return false;
    // Defensive detection when a shell tool reports a non-zero exit in its text result.
    return /(?:^|\n)\s*(?:exit(?:ed with)?(?: code)?|status|exitCode)\s*[:=]\s*([1-9]\d*)\b/i.test(text);
  }

  async observeTool(event: {
    tool: string;
    input: unknown;
    status: "completed" | "error";
    result?: unknown;
    error?: unknown;
    sessionID: string;
  }): Promise<void> {
    if (!this.config.captureObservedCommands) return;
    if (event.tool !== "shell") return;
    const input = (event.input ?? {}) as { command?: unknown; background?: unknown };
    const command = typeof input.command === "string" ? input.command.trim() : "";
    if (!command) return;
    if (input.background === true) return;
    return this.exclusive(async () => {
      const root = await this.sessionRoot(event.sessionID);
      const run = await findRunBySession(this.host.directory, this.config.artifactDir, root);
      if (!run || run.status !== "active") return;
      if (run.phase !== "verify" && run.phase !== "release") return;
      const verify = this.verifyCommands();
      const matches = verify.filter((item) => matchesVerifyCommand(command, item));
      if (matches.length === 0) return;
      const text = this.extractResultText(event.result);
      const errorMessage =
        event.error && typeof event.error === "object" && typeof (event.error as any).message === "string"
          ? (event.error as any).message
          : typeof event.error === "string"
            ? event.error
            : "";
      const failed = event.status === "error" || this.observedFailure(text);
      const summarySource = event.status === "error" ? errorMessage : text;
      const summary = clampSummary(summarySource, 300) ?? (failed ? "command failed" : "command completed");
      const now = this.nowIso();
      const snapshot = await this.host.snapshot();
      let recorded = false;
      for (const match of matches) {
        const recent = run.evidence[run.evidence.length - 1];
        if (
          recent &&
          recent.source === "observed" &&
          recent.name === match.name &&
          recent.command === command &&
          recent.status === (failed ? "fail" : "pass") &&
          recent.snapshot?.dirtyHash === snapshot.dirtyHash
        ) {
          continue;
        }
        this.appendEvidence(
          run,
          {
            name: match.name,
            status: failed ? "fail" : "pass",
            kind: "command",
            command,
            summary,
            source: "observed",
          },
          snapshot,
          now,
        );
        recorded = true;
      }
      if (recorded) await this.persist(run, snapshot);
    });
  }

  async evaluatePermission(event: {
    sessionID: string;
    action: string;
    resources: ReadonlyArray<string>;
  }): Promise<{ effect: "ask" | "deny" | "allow"; message: string } | undefined> {
    if (event.action !== "shell") return undefined;
    const matched = event.resources.filter((resource) =>
      matchesReleaseCommand(resource, this.config.releaseCommandPatterns),
    );
    if (matched.length === 0) return undefined;

    const root = await this.sessionRoot(event.sessionID);
    const runs = (await listRuns(this.host.directory, this.config.artifactDir)).filter(
      (run) => run.sessionID === root,
    );
    if (runs.length === 0) return undefined;
    const run =
      runs.find((item) => item.status === "active") ??
      runs.find((item) => item.status === "awaiting-approval") ??
      runs.find((item) => item.status === "paused") ??
      runs.find((item) => item.status === "blocked");
    if (!run) return undefined;

    const deny = (reason: string) => ({
      effect: "deny" as const,
      message: `Blocked by opencode-lifecycle (run ${run.id}, phase ${PHASE_META[run.phase].name}): ${reason}`,
      });
    if (run.status !== "active") {
      return deny(
        `the run is ${run.status}${run.statusReason ? ` (${run.statusReason})` : ""}. Resume/approve it before running release commands.`,
      );
    }
    if (run.phase !== "release") {
      return deny(
        `release/publish/deploy commands are only allowed in the Release phase. Advance the run to Release first.`,
      );
    }
    const snapshot = await this.host.snapshot();
    const gate = await this.gateFor(run, snapshot);
    const blockers = gate.checks.filter(
      (item) => item.kind !== "approval" && item.id !== "release-evidence" && !item.ok,
    );
    if (blockers.length > 0) {
      return deny(
        `release preconditions are not met: ${blockers.map((item) => `${item.label}${item.detail ? ` (${item.detail})` : ""}`).join("; ")}`,
      );
    }
    if (this.approvalsFor(run) === "gates" && run.approvals.release?.decision !== "approved") {
      return deny(
        run.approvals.release?.decision === "rejected"
          ? "human release approval was rejected. Address the feedback and get approval again."
          : "human release approval has not been recorded. Call lifecycle advance to request it and wait for the answer.",
      );
    }
    if (run.autonomy === "autopilot") {
      // Autopilot is fully autonomous: once the release preconditions are green, go.
      return {
        effect: "allow",
        message: `opencode-lifecycle: autopilot release gate passed for run ${run.id}; proceeding without a permission prompt.`,
      };
    }
    return {
      effect: "ask",
      message: `opencode-lifecycle: release gate passed for run ${run.id}. Confirm this publish/deploy/release command.`,
    };
  }

  // ---------------------------------------------------------------------------
  // User commands
  // ---------------------------------------------------------------------------

  private async notify(sessionID: string, text: string): Promise<void> {
    await this.host.sendPrompt(
      sessionID,
      `[opencode-lifecycle] ${text}\n\nRelay this to the user concisely. Do not change files or run tools unless the message asks you to continue work.`,
    );
  }

  async commandGoal(sessionID: string, raw: string): Promise<void> {
    return this.exclusive(async () => {
      let target: Target = "released";
      let autonomy: Autonomy = "autopilot";
      const words = raw.split(/\s+/);
      const goalParts: string[] = [];
      for (let index = 0; index < words.length; index += 1) {
        const word = words[index];
        if (word === "--guided" || word === "--manual") {
          autonomy = "guided";
          continue;
        }
        if (word === "--autopilot") {
          autonomy = "autopilot";
          continue;
        }
        if (word === "--target" || word === "-t") {
          const value = words[index + 1];
          if (!value || !isTarget(value)) {
            await this.notify(sessionID, `Invalid --target. Use --target implemented, released, or operated.\nUsage: /goal [--target implemented|released|operated] [--guided] <goal>`);
            return;
          }
          target = value;
          index += 1;
          continue;
        }
        if (word.startsWith("--target=")) {
          const value = word.slice("--target=".length);
          if (!isTarget(value)) {
            await this.notify(sessionID, `Invalid --target "${value}". Use implemented, released, or operated.`);
            return;
          }
          target = value;
          continue;
        }
        goalParts.push(word);
      }
      const goal = goalParts.join(" ").trim();
      if (!goal) {
        await this.notify(
          sessionID,
          "Usage: /goal [--target implemented|released|operated] [--guided] [--title <title>] <goal>\n\nStarts a lifecycle run. Autopilot is the default: it keeps working through Plan -> Build -> Verify -> Review -> Release until the definition of done is reached, stopping only for human approval gates or a real blocker.",
        );
        return;
      }
      try {
        const { run, message } = await this.startRunInternal({ sessionID, goal, target, autonomy });
        await this.host.sendPrompt(
          sessionID,
          [
            `[opencode-lifecycle] Lifecycle run ${run.id} started (${autonomy}, target ${target}).`,
            message,
            autonomy === "autopilot"
              ? "Autopilot is active: do not ask the user whether to continue; keep going until the goal is reached, an approval form needs an answer, or you must block with a concrete question."
              : undefined,
          ]
            .filter(Boolean)
            .join("\n\n"),
        );
      } catch (error) {
        await this.notify(sessionID, error instanceof Error ? error.message : String(error));
      }
    });
  }

  async commandLifecycle(sessionID: string, raw: string): Promise<void> {
    return this.exclusive(async () => {
      const trimmed = raw.trim();
      const [sub = "status", ...rest] = trimmed.length > 0 ? trimmed.split(/\s+/) : [];
      const argsText = trimmed.slice(sub.length).trim();

      switch (sub) {
        case "status": {
          const report = await this.status(sessionID);
          await this.notify(sessionID, report);
          return;
        }
        case "next": {
          const outcome = await this.advanceInternal(sessionID, { to: rest[0], reason: rest.slice(1).join(" ") || undefined }, "command");
          if (outcome.kind === "transitioned") {
            if (outcome.to === "done") {
              await this.host.sendPrompt(
                sessionID,
                `[opencode-lifecycle] ${outcome.message}`,
              );
            } else {
              await this.host.sendPrompt(
                sessionID,
                `[opencode-lifecycle] Phase is now ${PHASE_META[outcome.to as Phase].name}. Begin the ${PHASE_META[outcome.to as Phase].name} phase now using the injected Lifecycle Run context. ${PHASE_META[outcome.to as Phase].summary}`,
              );
            }
            return;
          }
          if (outcome.kind === "gate-failed") {
            await this.host.sendPrompt(
              sessionID,
              `[opencode-lifecycle] ${outcome.message}\n\nWork on the missing gate items now in the current phase.`,
            );
            return;
          }
          await this.notify(sessionID, outcome.message);
          return;
        }
        case "back": {
          const target = rest[0];
          if (!target) {
            await this.notify(sessionID, "Usage: /lifecycle back <phase> <reason>");
            return;
          }
          const reason = rest.slice(1).join(" ");
          const outcome = await this.advanceInternal(sessionID, { to: target, reason }, "command");
          if (outcome.kind === "transitioned") {
            await this.host.sendPrompt(
              sessionID,
              `[opencode-lifecycle] Phase changed to ${PHASE_META[outcome.to as Phase].name}: ${outcome.message}\nBegin the ${PHASE_META[outcome.to as Phase].name} phase now. ${PHASE_META[outcome.to as Phase].summary}`,
            );
            return;
          }
          await this.notify(sessionID, outcome.message);
          return;
        }
        case "pause": {
          const run = await this.resolveRun(sessionID);
          if (!run) {
            await this.notify(sessionID, "No lifecycle run is bound to this session.");
            return;
          }
          if (run.status === "done" || run.status === "abandoned") {
            await this.notify(sessionID, `Run ${run.id} is already ${run.status}.`);
            return;
          }
          await this.cancelPending(run);
          run.status = "paused";
          run.statusReason = "paused by user";
          await this.persist(run);
          await this.notify(sessionID, `Lifecycle run ${run.id} paused at phase ${PHASE_META[run.phase].name}. Autopilot will not continue. Resume with /lifecycle resume.`);
          return;
        }
        case "resume": {
          let run: RunState | undefined;
          const runId = rest[0];
          if (runId) {
            run = await readRunState(this.host.directory, this.config.artifactDir, runId);
            if (!run) {
              await this.notify(sessionID, `No lifecycle run found with id ${runId}. Use /lifecycle list to see runs.`);
              return;
            }
          } else {
            run = await this.resolveRun(sessionID);
            if (!run) run = await findLatestActiveRun(this.host.directory, this.config.artifactDir);
            if (!run) {
              const runs = await listRuns(this.host.directory, this.config.artifactDir);
              run = runs.find((item) => item.status === "paused" || item.status === "blocked");
            }
          }
          if (!run) {
            await this.notify(sessionID, "No lifecycle run is available to resume. Start one with /goal <goal>.");
            return;
          }
          if (run.status === "done" || run.status === "abandoned") {
            await this.notify(sessionID, `Run ${run.id} is ${run.status} and cannot be resumed.`);
            return;
          }
          const root = await this.sessionRoot(sessionID);
          run.sessionID = root;
          if (run.status !== "active") {
            await this.cancelPending(run);
            run.status = "active";
            run.statusReason = undefined;
          }
          await this.ensureRunAgent(run);
          const snapshot = await this.host.snapshot();
          const { gate } = await this.persist(run, snapshot);
          await this.host.sendPrompt(
            sessionID,
            [
              `[opencode-lifecycle] Resumed run ${run.id} in the ${PHASE_META[run.phase].name} phase (${run.autonomy}).`,
              this.gateSummary(run, gate),
              run.autonomy === "autopilot"
                ? "Autopilot is active again. Continue working toward the goal without asking whether to continue."
                : "Continue the current phase.",
            ].join("\n\n"),
          );
          return;
        }
        case "abandon": {
          const run = await this.resolveRun(sessionID);
          if (!run) {
            await this.notify(sessionID, "No lifecycle run is bound to this session.");
            return;
          }
          if (run.status === "done" || run.status === "abandoned") {
            await this.notify(sessionID, `Run ${run.id} is already ${run.status}.`);
            return;
          }
          await this.cancelPending(run);
          run.status = "abandoned";
          run.finishedAt = this.nowIso();
          run.statusReason = argsText ? `abandoned by user: ${argsText}` : "abandoned by user";
          await this.persist(run);
          await this.notify(sessionID, `Lifecycle run ${run.id} abandoned. The artifacts remain under ${run.directory}/${this.config.artifactDir}/runs/${run.id}/.`);
          return;
        }
        case "approve":
        case "reject": {
          const approved = sub === "approve";
          const result = await this.approveInternal(sessionID, approved, argsText || undefined, "command");
          if (!result.handled) await this.notify(sessionID, result.message ?? "Nothing to approve.");
          else if (sub === "approve") {
            // applyApproval sent a work prompt; nothing else to do.
          }
          return;
        }
        case "handoff": {
          const text = await this.handoffInternal(sessionID);
          await this.host.sendPrompt(
            sessionID,
            `[opencode-lifecycle] Present this handoff summary to the user (reformat lightly if needed, keep all facts):\n\n${text}`,
          );
          return;
        }
        case "list": {
          const runs = await listRuns(this.host.directory, this.config.artifactDir);
          if (runs.length === 0) {
            await this.notify(sessionID, "No lifecycle runs exist in this project yet.");
            return;
          }
          const lines = ["Lifecycle runs (most recently updated first):"];
          for (const run of runs.slice(0, 20)) {
            lines.push(`- ${run.id} — ${run.status} · phase ${run.phase} · ${run.autonomy} · ${run.target} · ${run.title}`);
          }
          await this.notify(sessionID, lines.join("\n"));
          return;
        }
        case "help":
        default: {
          if (sub !== "help") {
            await this.notify(sessionID, `Unknown /lifecycle subcommand "${sub}".\n\n${LIFECYCLE_HELP}`);
            return;
          }
          await this.notify(sessionID, LIFECYCLE_HELP);
          return;
        }
      }
    });
  }
}

export const LIFECYCLE_HELP = [
  "opencode-lifecycle commands:",
  "- /goal [--target implemented|released|operated] [--guided] <goal> — start a lifecycle run (autopilot by default).",
  "- /lifecycle status — show the bound run, phase, gate checklist, tasks, criteria and evidence.",
  "- /lifecycle next — advance when the current gate passes (or work on what is missing).",
  "- /lifecycle back <phase> <reason> — loop back to an earlier phase with a reason.",
  "- /lifecycle approve [notes] / /lifecycle reject [notes] — answer a plan/release approval gate manually.",
  "- /lifecycle pause — stop autopilot without abandoning the run.",
  "- /lifecycle resume [runId] — resume or attach a run to this session.",
  "- /lifecycle handoff — write handoff.md and show the resume notes.",
  "- /lifecycle list — list runs in this project.",
  "- /lifecycle abandon [reason] — mark the run abandoned.",
  "Modes: Plan, Build, Verify, Debug, Review, Release, Operate, and Autopilot.",
].join("\n");
