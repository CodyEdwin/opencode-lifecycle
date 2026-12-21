import type { LifecycleConfig } from "./engine/types.js";
import { AUTOPILOT_AGENT_ID, AUTOPILOT_AGENT_NAME, PHASE_META } from "./engine/phases.js";
import { AGENT_PROMPTS } from "./prompts.js";

export interface PermissionRule {
  action: string;
  resource: string;
  effect: "allow" | "ask" | "deny";
}

export interface ModeDefinition {
  id: string;
  name: string;
  mode: "primary" | "subagent" | "all";
  color: string;
  description: string;
  instructions: string;
  permissions: PermissionRule[];
  /** When true the agent gets a single allow-all rule (no env-read or release prompts). */
  fullAccess?: boolean;
}

function releaseGuards(config: LifecycleConfig): PermissionRule[] {
  return config.releaseCommandPatterns.map((pattern) => ({
    action: "shell",
    resource: pattern,
    effect: "ask" as const,
  }));
}

/** Custom lifecycle modes. Plan and Build reuse OpenCode's built-in agents. */
export function modeDefinitions(config: LifecycleConfig): ModeDefinition[] {
  return [
    {
      id: "lifecycle-verify",
      name: "Verify",
      mode: "all",
      color: "#d29922",
      description:
        "Lifecycle Verify mode: independently run the project's checks, record fresh evidence, and route failures to Debug without editing source.",
      instructions: AGENT_PROMPTS.verify,
      permissions: [
        { action: "edit", resource: "*", effect: "deny" },
        { action: "subagent", resource: "*", effect: "deny" },
      ],
    },
    {
      id: "lifecycle-debug",
      name: "Debug",
      mode: "all",
      color: "#f85149",
      description:
        "Lifecycle Debug mode: reproduce failures, isolate the root cause with evidence, record a fix plan, and hand the fix to Build.",
      instructions: AGENT_PROMPTS.debug,
      permissions: [],
    },
    {
      id: "lifecycle-review",
      name: "Review",
      mode: "all",
      color: "#bc8cff",
      description:
        "Lifecycle Review mode: read-only review of the diff against the plan for correctness, security, tests and maintainability, with triaged findings.",
      instructions: AGENT_PROMPTS.review,
      permissions: [
        { action: "edit", resource: "*", effect: "deny" },
      ],
    },
    {
      id: "lifecycle-release",
      name: "Release",
      mode: "all",
      color: "#39c5cf",
      description:
        "Lifecycle Release mode: finalize docs/version, pass the release gate and human approval, publish or deploy when supported, verify the result and record it.",
      instructions: AGENT_PROMPTS.release,
      permissions: [...releaseGuards(config)],
    },
    {
      id: "lifecycle-operate",
      name: "Operate",
      mode: "all",
      color: "#db6d28",
      description:
        "Lifecycle Operate mode: confirm the released result in operation, record health checks and capture follow-up work for the next run.",
      instructions: AGENT_PROMPTS.operate,
      permissions: [
        { action: "edit", resource: "*", effect: "deny" },
      ],
    },
    {
      id: AUTOPILOT_AGENT_ID,
      name: AUTOPILOT_AGENT_NAME,
      mode: "primary",
      color: "#ff7b72",
      description:
        "Lifecycle Autopilot mode: one autonomous agent that drives the whole lifecycle (Plan, Build, Verify, Debug, Review, Release, Operate) itself until the definition of done is reached — no mode switching, no approval forms, no permission prompts.",
      instructions: AGENT_PROMPTS.autopilot,
      permissions: [],
      fullAccess: true,
    },
  ];
}

/** Stable metadata exposed for tests and documentation. */
export const BUILTIN_PHASE_AGENT_IDS = ["plan", "build"] as const;

export function phaseAgentRoster(): Array<{ phase: keyof typeof PHASE_META; agentID: string; name: string }> {
  return (Object.keys(PHASE_META) as Array<keyof typeof PHASE_META>).map((phase) => ({
    phase,
    agentID: PHASE_META[phase].agentID,
    name: PHASE_META[phase].name,
  }));
}
