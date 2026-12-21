import {
  PHASE_META,
  nextPhase,
  phaseLabel,
  requiredPhases,
} from "./phases.js";
import { isFresh } from "./gates.js";
import { PHASE_GUIDANCE, renderGateChecklist } from "../prompts.js";
import type { GateResult, LifecycleConfig, RunState, Snapshot } from "./types.js";

export interface RunView {
  gate?: GateResult;
  snapshot?: Snapshot;
  config?: Pick<LifecycleConfig, "artifactDir">;
}

function oneLine(text: string, max = 200): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

export function phaseChain(run: RunState): string {
  return requiredPhases(run.target)
    .map((phase) => (phase === run.phase ? `[${PHASE_META[phase].name}]` : PHASE_META[phase].name))
    .join(" → ")
    .concat(run.phase === "debug" ? " (debug loop)" : "");
}

export function nextStepHint(run: RunState, gate?: GateResult): string {
  if (run.status === "done") {
    return "The definition of done has been reached. Give the final report and stop.";
  }
  if (run.status === "abandoned") return "This run was abandoned.";
  if (run.status === "paused") return "This run is paused. The user can resume with /lifecycle resume.";
  if (run.status === "blocked") {
    return `This run is blocked${run.statusReason ? `: ${run.statusReason}` : ""}. It will not auto-continue until the user resumes it.`;
  }
  if (run.status === "awaiting-approval" && run.pendingApproval) {
    return `Waiting for human approval of the ${run.pendingApproval.gate}. Stop and let the user answer the form (or run /lifecycle approve).`;
  }
  if (!gate) return "Call lifecycle action=status.";
  const missingWork = gate.checks.filter((item) => !item.ok && item.kind !== "approval");
  if (missingWork.length > 0) {
    const first = missingWork[0];
    return `Complete the open gate checks for ${PHASE_META[run.phase].name}. Next: ${first.label}${first.detail ? ` — ${first.detail}` : ""}`;
  }
  if (gate.approvalGate && !gate.passed) {
    return `${PHASE_META[run.phase].name} is ready. Call lifecycle action=advance to request human approval of the ${gate.approvalGate}.`;
  }
  const next = nextPhase(run.phase, run.target);
  if (next === "done") return "All gate checks pass. Call lifecycle action=advance to complete the run.";
  return `All gate checks pass. Call lifecycle action=advance to move to ${PHASE_META[next].name}.`;
}

export function formatStatus(run: RunState, view: RunView = {}): string {
  const { gate, snapshot, config } = view;
  const lines: string[] = [];
  lines.push(`${run.id} — ${run.title}`);
  lines.push(`Goal: ${oneLine(run.goal, 400)}`);
  lines.push(
    `Target: ${run.target} · Autonomy: ${run.autonomy} · Status: ${run.status}${run.statusReason ? ` (${run.statusReason})` : ""}`,
  );
  lines.push(`Phase: ${PHASE_META[run.phase].name} · ${phaseChain(run)}`);
  if (run.status === "done" && run.finishedAt) lines.push(`Finished: ${run.finishedAt}`);

  const plan = run.approvals.plan;
  const release = run.approvals.release;
  lines.push(
    run.autonomy === "autopilot"
      ? "Approvals: not required (Autopilot runs are fully autonomous)"
      : `Approvals: plan=${plan?.decision ?? "pending"}${plan?.notes ? ` (${oneLine(plan.notes, 80)})` : ""}; release=${release?.decision ?? "pending"}${release?.notes ? ` (${oneLine(release.notes, 80)})` : ""}`,
  );

  if (gate) {
    const done = gate.checks.filter((item) => item.ok).length;
    lines.push("");
    lines.push(
      `Gate to leave ${PHASE_META[run.phase].name}: ${gate.passed ? "PASSED" : gate.readyForApproval ? "READY FOR APPROVAL" : "BLOCKED"} (${done}/${gate.checks.length} checks)`,
    );
    lines.push(renderGateChecklist(gate));
  }

  if (run.tasks.length > 0) {
    const done = run.tasks.filter((task) => task.status === "done").length;
    const skipped = run.tasks.filter((task) => task.status === "skipped").length;
    lines.push("");
    lines.push(`Tasks: ${done}/${run.tasks.length} done${skipped ? `, ${skipped} skipped` : ""}`);
    for (const task of run.tasks) {
      const marker =
        task.status === "done" ? "x" : task.status === "doing" ? "~" : task.status === "skipped" ? "-" : " ";
      lines.push(`  [${marker}] ${task.id} ${oneLine(task.title, 120)} (${task.status})`);
    }
  }

  if (run.criteria.length > 0) {
    const met = run.criteria.filter((criterion) => criterion.status === "met").length;
    lines.push("");
    lines.push(`Acceptance criteria: ${met}/${run.criteria.length} met`);
    for (const criterion of run.criteria) {
      lines.push(`  [${criterion.status === "met" ? "x" : " "}] ${criterion.id} ${oneLine(criterion.text, 160)}`);
    }
  }

  if (run.findings.length > 0) {
    const open = run.findings.filter((finding) => finding.status === "open").length;
    lines.push("");
    lines.push(`Findings: ${open} open of ${run.findings.length}`);
    for (const finding of run.findings) {
      lines.push(
        `  ${finding.id} [${finding.severity}] ${oneLine(finding.title, 120)} — ${finding.status}${finding.detail ? ` (${oneLine(finding.detail, 120)})` : ""}`,
      );
    }
  }

  if (run.debug) {
    lines.push("");
    lines.push(`Debug round ${run.debug.round}: ${oneLine(run.debug.symptom, 200)}`);
    if (run.debug.rootCause) lines.push(`  Root cause: ${oneLine(run.debug.rootCause, 300)}`);
    if (run.debug.reproduction) lines.push(`  Reproduction: ${oneLine(run.debug.reproduction, 240)}`);
    if (run.debug.fixPlan) lines.push(`  Fix plan: ${oneLine(run.debug.fixPlan, 300)}`);
  }

  if (run.evidence.length > 0) {
    const recent = run.evidence.slice(-8);
    lines.push("");
    lines.push(`Evidence (latest ${recent.length} of ${run.evidence.length}):`);
    for (const evidence of recent) {
      const freshness = snapshot ? (isFresh(evidence, snapshot) ? "fresh" : "stale") : "n/a";
      lines.push(
        `  ${evidence.id} ${evidence.status.toUpperCase()} ${evidence.kind}:${evidence.name} [${freshness}]${evidence.summary ? ` — ${oneLine(evidence.summary, 140)}` : ""}`,
      );
    }
  }

  if (run.decisions.length > 0) {
    lines.push("");
    lines.push(`Decisions: ${run.decisions.length} recorded (${run.decisions.slice(-3).map((item) => item.id).join(", ")})`);
  }

  if (config) {
    lines.push("");
    lines.push(`Artifacts: ${run.directory}/${config.artifactDir}/runs/${run.id}/`);
  }
  lines.push("");
  lines.push(`Next: ${nextStepHint(run, gate)}`);
  return lines.join("\n");
}

export interface ContextInput {
  run: RunState;
  gate?: GateResult;
  snapshot?: Snapshot;
  config: Pick<LifecycleConfig, "artifactDir" | "approvals"> & { verifyCommands?: ReadonlyArray<{ name: string; command: string }> };
}

/** Text stored in the session instructions entry `<context key="lifecycle">`. */
export function buildContextBlock(input: ContextInput): string {
  const { run, gate, config } = input;
  const lines: string[] = [];
  lines.push(`# Lifecycle Run ${run.id}`);
  lines.push(`Title: ${run.title}`);
  lines.push(`Goal: ${oneLine(run.goal, 600)}`);
  lines.push(`Definition of done: ${run.target} · Autonomy: ${run.autonomy} · Status: ${run.status}${run.statusReason ? ` (${run.statusReason})` : ""}`);
  lines.push(`Current phase: ${PHASE_META[run.phase].name} (${run.phase}) · ${phaseChain(run)}`);
  lines.push(`Artifacts: ${run.directory}/${config.artifactDir}/runs/${run.id}/`);
  if (config.verifyCommands && config.verifyCommands.length > 0) {
    lines.push(
      `Required verification commands: ${config.verifyCommands.map((item) => `${item.name}=\`${item.command}\``).join(", ")}`,
    );
  }
  lines.push("");
  lines.push("## Phase guidance");
  lines.push(PHASE_GUIDANCE[run.phase]);
  lines.push("");
  lines.push("## Operating rules");
  lines.push(
    "- Use the `lifecycle` tool for every state change (plan, task, criterion, evidence, root_cause, finding, decision, advance, handoff, block). Never edit files under the artifact directory directly; the tool renders them.",
  );
  lines.push(
    "- `advance` without `to` moves forward when this phase's gate passes. Backward/debug/replan transitions (`to=debug|build|plan|...`) require a reason. Never try to skip a gate.",
  );
  lines.push(
    config.approvals === "gates"
      ? "- Human approval is required to leave Plan and Release. Calling advance opens an approval form when everything else is green; stop and wait for the answer."
      : "- Human approvals are disabled in this project; gates are enforced by evidence only.",
  );
  if (run.autonomy === "autopilot") {
    lines.push(
      "- AUTOPILOT: do not ask the user whether to continue. Keep working, record progress, and call advance when the phase gate passes. The engine automatically continues the run until the definition of done is reached, an approval form is waiting, or the run is blocked.",
    );
  } else {
    lines.push(
      "- GUIDED: do the current phase's work and call advance when its gate passes. The run does not auto-continue; the user drives the next step.",
    );
  }
  lines.push(
    "- Evidence only counts for the current workspace snapshot. Any file change makes earlier command/review/release evidence stale and the gate will require it again.",
  );

  if (gate) {
    const done = gate.checks.filter((item) => item.ok).length;
    lines.push("");
    lines.push(`## Gate to leave ${PHASE_META[run.phase].name} (${done}/${gate.checks.length})`);
    lines.push(renderGateChecklist(gate));
  }

  if (run.tasks.length > 0) {
    const open = run.tasks.filter((task) => task.status === "todo" || task.status === "doing");
    lines.push("");
    lines.push(`## Tasks (${run.tasks.filter((task) => task.status === "done").length}/${run.tasks.length} done)`);
    for (const task of run.tasks) {
      const marker =
        task.status === "done" ? "x" : task.status === "doing" ? "~" : task.status === "skipped" ? "-" : " ";
      lines.push(`- [${marker}] ${task.id} ${oneLine(task.title, 160)} (${task.status})${task.detail ? ` — ${oneLine(task.detail, 200)}` : ""}`);
    }
    if (open.length > 0) {
      lines.push(`Next open task: ${open[0].id} ${oneLine(open[0].title, 160)}`);
    }
  }

  if (run.criteria.length > 0) {
    lines.push("");
    lines.push(`## Acceptance criteria (${run.criteria.filter((item) => item.status === "met").length}/${run.criteria.length} met)`);
    for (const criterion of run.criteria) {
      lines.push(
        `- [${criterion.status === "met" ? "x" : " "}] ${criterion.id} ${oneLine(criterion.text, 200)}${criterion.evidence ? ` — evidence: ${oneLine(criterion.evidence, 160)}` : ""}`,
      );
    }
  }

  if (run.findings.length > 0) {
    const open = run.findings.filter((finding) => finding.status === "open");
    if (open.length > 0) {
      lines.push("");
      lines.push("## Open findings");
      for (const finding of open) {
        lines.push(`- ${finding.id} [${finding.severity}] ${oneLine(finding.title, 160)}${finding.detail ? ` — ${oneLine(finding.detail, 240)}` : ""}`);
      }
    }
  }

  if (run.debug) {
    lines.push("");
    lines.push(`## Debug round ${run.debug.round}`);
    lines.push(`- Symptom: ${oneLine(run.debug.symptom, 300)}`);
    if (run.debug.rootCause) lines.push(`- Root cause: ${oneLine(run.debug.rootCause, 400)}`);
    if (run.debug.reproduction) lines.push(`- Reproduction: ${oneLine(run.debug.reproduction, 300)}`);
    if (run.debug.fixPlan) lines.push(`- Fix plan: ${oneLine(run.debug.fixPlan, 400)}`);
  }

  if (run.evidence.length > 0) {
    const recent = run.evidence.slice(-6);
    lines.push("");
    lines.push(`## Recent evidence (${run.evidence.length} total)`);
    for (const evidence of recent) {
      const freshness = input.snapshot ? (isFresh(evidence, input.snapshot) ? "fresh" : "stale") : "n/a";
      lines.push(
        `- ${evidence.id} ${evidence.status.toUpperCase()} ${evidence.kind}:${evidence.name} [${freshness}]${evidence.summary ? ` — ${oneLine(evidence.summary, 180)}` : ""}`,
      );
    }
  }

  lines.push("");
  lines.push(`Next step: ${nextStepHint(run, gate)}`);
  return lines.join("\n");
}

export function compactStatusLine(run: RunState): string {
  return `${run.id} · ${phaseLabel(run.phase)} · ${run.status}`;
}
