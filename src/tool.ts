import { log } from "./logger.js";
import { LIFECYCLE_HELP, LifecycleError, type LifecycleService } from "./service.js";

export const lifecycleToolDescription = (): string =>
  [
    "Drive an OpenCode Lifecycle run: a durable, gated software delivery workflow with phases",
    "Plan -> Build -> Verify -> (Debug loop) -> Review -> Release -> Operate -> Done.",
    "State and human-readable artifacts live under .opencode/lifecycle/runs/<runId>/ (state.json, plan.md, tasks.md, evidence, review.md, handoff.md).",
    "",
    "Always start with action=status to see the current run, phase, gate checklist and next step.",
    "",
    "Actions:",
    "- status: show the run bound to this session, current phase, gate checklist, tasks, criteria and evidence.",
    "- start: begin a new run (goal required; target=implemented|released|operated, default released; autonomy=guided|autopilot; title optional).",
    "- plan: record/refresh the plan. Fields: brief, summary (approach), criteria (string[]), tasks ({title, detail?}[] or string[]), replace (boolean, replaces lists instead of appending).",
    "- task: add a task (title, detail?) or update one (id, status=todo|doing|done|skipped, detail, title). Skipping requires detail (reason).",
    "- criterion: add a criterion (text) or update one (id or text, status=open|met, evidence).",
    "- evidence: record a verification/review/release result. Fields: name, status=pass|fail, kind=command|check|manual|review|release, command?, exitCode?, summary?. Evidence is only valid for the current workspace snapshot; later edits make it stale.",
    "- root_cause: during Debug, record the diagnosis: summary (root cause), reproduction, fixPlan, symptom?.",
    "- finding: add a review finding (title, severity=blocker|major|minor|nit, detail?) or update one (id, status=open|resolved|accepted, severity, detail, title). Blocker/major findings cannot be accepted.",
    "- decision: record a decision (title, choice, rationale?).",
    "- advance: attempt to leave the current phase. Without `to` it moves forward when the gate passes. `to` may be an allowed next phase (e.g. to=debug or to=build to loop back), which requires `reason`. Leaving Plan/Release forward may open a human approval form; then stop and wait.",
    "- block: stop the run with status=blocked when a concrete answer or action from the user is required (reason required). Autopilot will not continue until /lifecycle resume.",
    "- handoff: write handoff.md and return a resume summary for the next session.",
    "",
    "Rules: use this tool for every state change; never edit the lifecycle artifact files directly. Only record evidence you actually observed. In autopilot, never ask the user whether to continue; keep advancing until done, awaiting approval, or blocked.",
  ].join("\n");

export const lifecycleToolInput = {
  type: "object",
  properties: {
    action: {
      type: "string",
      enum: [
        "status",
        "start",
        "plan",
        "task",
        "criterion",
        "evidence",
        "root_cause",
        "finding",
        "decision",
        "advance",
        "block",
        "handoff",
      ],
      description: "Lifecycle action to perform.",
    },
    goal: { type: "string", description: "action=start: the outcome the user wants to achieve." },
    target: {
      type: "string",
      enum: ["implemented", "released", "operated"],
      description: "action=start: definition of done. implemented = plan/build/verify/review; released = also release; operated = also operate.",
    },
    autonomy: {
      type: "string",
      enum: ["guided", "autopilot"],
      description: "action=start: guided (default) or autopilot (keeps going automatically until the goal is reached).",
    },
    title: { type: "string", description: "action=start: run title; action=task/finding: item title." },
    brief: { type: "string", description: "action=plan: problem, users, constraints and non-goals." },
    summary: { type: "string", description: "action=plan: approach/design summary; action=evidence: result summary; action=root_cause: root cause." },
    criteria: {
      type: "array",
      items: { type: "string" },
      description: "action=plan: acceptance criteria to add (or replace with replace=true).",
    },
    tasks: {
      type: "array",
      items: {
        anyOf: [
          { type: "string" },
          {
            type: "object",
            properties: { title: { type: "string" }, detail: { type: "string" } },
            required: ["title"],
            additionalProperties: false,
          },
        ],
      },
      description: "action=plan: tasks to add (or replace with replace=true).",
    },
    replace: { type: "boolean", description: "action=plan: replace criteria/tasks lists instead of appending." },
    id: { type: "string", description: "action=task/criterion/finding: existing item id to update." },
    status: {
      type: "string",
      description: "Item status: task todo|doing|done|skipped; criterion open|met; evidence pass|fail; finding open|resolved|accepted.",
    },
    detail: { type: "string", description: "action=task/finding: detail text (task skip reason goes here)." },
    text: { type: "string", description: "action=criterion: criterion text." },
    evidence: { type: "string", description: "action=criterion: short evidence reference when marking a criterion met." },
    name: { type: "string", description: "action=evidence: check name, e.g. the required verification name (test, typecheck, lint, build)." },
    kind: {
      type: "string",
      enum: ["command", "check", "manual", "review", "release"],
      description: "action=evidence: evidence kind (default command when command is given, else check).",
    },
    command: { type: "string", description: "action=evidence: exact command that was run." },
    exitCode: { type: "number", description: "action=evidence: exit code of the command." },
    severity: { type: "string", enum: ["blocker", "major", "minor", "nit"], description: "action=finding: severity." },
    reproduction: { type: "string", description: "action=root_cause: exact reproduction steps or failing test." },
    fixPlan: { type: "string", description: "action=root_cause: what Build should change, including the regression test." },
    symptom: { type: "string", description: "action=root_cause: observed failure symptom." },
    choice: { type: "string", description: "action=decision: the chosen option." },
    rationale: { type: "string", description: "action=decision: why this option was chosen." },
    to: { type: "string", description: "action=advance: explicit target phase or done (must be an allowed transition)." },
    reason: { type: "string", description: "action=advance: reason (required for backward/debug/replan loops); action=block: what the user must provide." },
  },
  required: ["action"],
  additionalProperties: false,
} as const;

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export async function dispatchLifecycleTool(
  service: LifecycleService,
  sessionID: string,
  args: Record<string, any>,
): Promise<string> {
  const action = typeof args.action === "string" ? args.action.trim() : "";
  switch (action) {
    case "status":
      return service.status(sessionID);
    case "start": {
      const result = await service.startRun({
        sessionID,
        goal: str(args.goal) ?? "",
        target: args.target,
        autonomy: args.autonomy,
        title: str(args.title),
      });
      return result.message;
    }
    case "plan":
      return service.planUpdate(sessionID, {
        brief: str(args.brief),
        summary: str(args.summary),
        criteria: Array.isArray(args.criteria) ? args.criteria : undefined,
        tasks: Array.isArray(args.tasks) ? args.tasks : undefined,
        replace: args.replace === true,
      });
    case "task":
      return service.taskUpdate(sessionID, {
        id: str(args.id),
        title: str(args.title),
        status: args.status,
        detail: str(args.detail),
      });
    case "criterion":
      return service.criterionUpdate(sessionID, {
        id: str(args.id),
        text: str(args.text),
        status: args.status,
        evidence: str(args.evidence),
      });
    case "evidence":
      return service.recordEvidence(sessionID, {
        name: str(args.name) ?? "",
        status: args.status,
        kind: args.kind,
        command: str(args.command),
        exitCode: num(args.exitCode),
        summary: str(args.summary),
      });
    case "root_cause":
      return service.recordRootCause(sessionID, {
        summary: str(args.summary) ?? "",
        reproduction: str(args.reproduction),
        fixPlan: str(args.fixPlan),
        symptom: str(args.symptom),
      });
    case "finding":
      return service.findingUpdate(sessionID, {
        id: str(args.id),
        title: str(args.title),
        severity: args.severity,
        status: args.status,
        detail: str(args.detail),
      });
    case "decision":
      return service.decisionRecord(sessionID, {
        title: str(args.title),
        choice: str(args.choice),
        rationale: str(args.rationale),
      });
    case "advance":
      return service.advanceTool(sessionID, { to: str(args.to), reason: str(args.reason) });
    case "block":
      return service.block(sessionID, str(args.reason));
    case "handoff":
      return service.handoff(sessionID);
    default:
      return `Error: unknown action "${action}". Valid actions: status, start, plan, task, criterion, evidence, root_cause, finding, decision, advance, block, handoff.\n\n${LIFECYCLE_HELP}`;
  }
}

export function createLifecycleTool(service: LifecycleService) {
  return {
    name: "lifecycle",
    description: lifecycleToolDescription(),
    input: lifecycleToolInput,
    execute: async (args: unknown, context: any) => {
      const input = (args ?? {}) as Record<string, any>;
      const sessionID =
        typeof context?.sessionID === "string"
          ? context.sessionID
          : typeof context?.sessionId === "string"
            ? context.sessionId
            : undefined;
      if (!sessionID) {
        return { content: "Error: lifecycle tool could not determine the session id." };
      }
      try {
        const content = await dispatchLifecycleTool(service, sessionID, input);
        return { content };
      } catch (error) {
        if (error instanceof LifecycleError) {
          return { content: `Error: ${error.message}` };
        }
        log("error", "lifecycle tool failed", {
          action: input.action,
          error: error instanceof Error ? (error.stack ?? error.message) : String(error),
        });
        return { content: `Error: ${error instanceof Error ? error.message : String(error)}` };
      }
    },
  };
}
