import type { Autonomy, Phase, Target } from "./types.js";

export interface PhaseMeta {
  id: Phase;
  name: string;
  /** OpenCode agent id used while this phase is active. plan/build reuse built-ins. */
  agentID: string;
  color: string;
  summary: string;
}

export const PHASE_META: Record<Phase, PhaseMeta> = {
  plan: {
    id: "plan",
    name: "Plan",
    agentID: "plan",
    color: "#6b8afd",
    summary: "Clarify the goal, define acceptance criteria and tasks, and get the plan approved.",
  },
  build: {
    id: "build",
    name: "Build",
    agentID: "build",
    color: "#3fb950",
    summary: "Implement the planned tasks in small verified slices and keep the task board current.",
  },
  verify: {
    id: "verify",
    name: "Verify",
    agentID: "lifecycle-verify",
    color: "#d29922",
    summary: "Independently run the project's verification commands and record fresh passing evidence.",
  },
  debug: {
    id: "debug",
    name: "Debug",
    agentID: "lifecycle-debug",
    color: "#f85149",
    summary: "Reproduce the failure, isolate the root cause, and define the fix before returning to Build.",
  },
  review: {
    id: "review",
    name: "Review",
    agentID: "lifecycle-review",
    color: "#bc8cff",
    summary: "Review the result against the plan for correctness, security, tests, and maintainability.",
  },
  release: {
    id: "release",
    name: "Release",
    agentID: "lifecycle-release",
    color: "#39c5cf",
    summary: "Finalize docs and versioning, pass the release gate, publish or deploy with approval, and verify it.",
  },
  operate: {
    id: "operate",
    name: "Operate",
    agentID: "lifecycle-operate",
    color: "#db6d28",
    summary: "Confirm the released result in operation and capture follow-up work for the next run.",
  },
};

export const AUTOPILOT_AGENT_ID = "lifecycle-autopilot";
export const AUTOPILOT_AGENT_NAME = "Autopilot";

/** Phases required for each definition of done, in their normal order. Debug is an off-lane loop. */
export function requiredPhases(target: Target): Phase[] {
  switch (target) {
    case "implemented":
      return ["plan", "build", "verify", "review"];
    case "released":
      return ["plan", "build", "verify", "review", "release"];
    case "operated":
      return ["plan", "build", "verify", "review", "release", "operate"];
  }
}

export function isPhaseAllowedForTarget(phase: Phase, target: Target): boolean {
  if (phase === "debug") return true;
  return requiredPhases(target).includes(phase);
}

/** The next phase when advancing without an explicit target, or "done" when this was the last required phase. */
export function nextPhase(phase: Phase, target: Target): Phase | "done" {
  if (phase === "debug") return "build";
  const sequence = requiredPhases(target);
  const index = sequence.indexOf(phase);
  if (index < 0) return "build";
  return sequence[index + 1] ?? "done";
}

/** Explicit transitions that do not skip a gate. Forward edges are immediate next; backward edges loop. */
export function allowedTargets(phase: Phase, target: Target): Array<Phase | "done"> {
  const next = nextPhase(phase, target);
  const targets: Array<Phase | "done"> = [next];
  const sequence = requiredPhases(target);
  const index = sequence.indexOf(phase);

  const add = (candidate: Phase | "done") => {
    if (!targets.includes(candidate)) targets.push(candidate);
  };

  // Loops and replanning are always allowed (subject to the current phase gate passing,
  // or for debug/replan transitions: a reason is required).
  add("debug");
  add("plan");

  if (phase !== "build" && phase !== "debug") add("build");
  if (index > 0) {
    // Re-entering earlier gated phases.
    for (const earlier of sequence.slice(0, index)) {
      if (earlier !== "plan" && earlier !== "build") add(earlier);
    }
  }
  return targets.filter((t) => {
    if (t === "debug") return phase !== "debug";
    if (t === "plan") return phase !== "plan";
    return isPhaseAllowedForTarget(t as Phase, target) || t === "done";
  });
}

export function isDebugTransition(phase: Phase, to: Phase | "done"): boolean {
  return to === "debug" && phase !== "debug";
}

export function isBackwardTransition(phase: Phase, to: Phase | "done", target: Target): boolean {
  if (to === "done") return false;
  if (to === "debug") return true;
  const order = requiredPhases(target);
  if (to === "plan") return phase !== "plan";
  const fromIndex = order.indexOf(phase);
  const toIndex = order.indexOf(to);
  if (phase === "debug") return to !== "build";
  if (fromIndex < 0 || toIndex < 0) return true;
  return toIndex <= fromIndex;
}

export function agentForPhase(phase: Phase): string {
  return PHASE_META[phase].agentID;
}

export function phaseLabel(phase: Phase | "done"): string {
  return phase === "done" ? "Done" : PHASE_META[phase].name;
}

export function isValidPhase(value: unknown): value is Phase {
  return typeof value === "string" && (Object.keys(PHASE_META) as string[]).includes(value);
}

export function isTarget(value: unknown): value is Target {
  return value === "implemented" || value === "released" || value === "operated";
}

export function isAutonomy(value: unknown): value is Autonomy {
  return value === "guided" || value === "autopilot";
}
