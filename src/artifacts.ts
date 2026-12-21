import { isFresh } from "./engine/gates.js";
import { PHASE_META, nextPhase, phaseLabel } from "./engine/phases.js";
import type { GateResult, RunState, Snapshot } from "./engine/types.js";

export interface ArtifactView {
  snapshot?: Snapshot;
  gate?: GateResult;
}

function fence(text: string | undefined): string {
  return text?.trim() ? text.trim() : "_Not recorded yet._";
}

function evidenceTable(run: RunState, snapshot?: Snapshot, filter?: (item: RunState["evidence"][number]) => boolean): string {
  const rows = run.evidence.filter((item) => (filter ? filter(item) : true));
  if (rows.length === 0) return "_No evidence recorded yet._";
  const lines = [
    "| ID | Name | Kind | Result | Fresh | Command / summary | Recorded |",
    "| --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const item of rows) {
    const fresh = snapshot ? (isFresh(item, snapshot) ? "yes" : "stale") : "n/a";
    const detail = [item.command ? `\`${item.command}\`` : "", item.summary ?? ""].filter(Boolean).join(" — ").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
    lines.push(
      `| ${item.id} | ${item.name.replace(/\|/g, "\\|")} | ${item.kind} | ${item.status} | ${fresh} | ${detail || "—"} | ${item.at} |`,
    );
  }
  return lines.join("\n");
}

export function renderBrief(run: RunState): string {
  return [
    `# Brief — ${run.title}`,
    "",
    `- Run: \`${run.id}\``,
    `- Goal: ${run.goal}`,
    `- Definition of done: \`${run.target}\``,
    `- Mode: \`${run.autonomy}\``,
    `- Created: ${run.createdAt}`,
    "",
    "## Problem, constraints and non-goals",
    "",
    fence(run.brief),
    "",
  ].join("\n");
}

export function renderPlan(run: RunState): string {
  const lines = [
    `# Plan — ${run.title}`,
    "",
    `- Run: \`${run.id}\``,
    `- Goal: ${run.goal}`,
    `- Plan approval: ${run.approvals.plan?.decision ?? "pending"}`,
    "",
    "## Approach",
    "",
    fence(run.planSummary),
    "",
    "## Acceptance criteria",
    "",
  ];
  if (run.criteria.length === 0) lines.push("_No acceptance criteria recorded yet._");
  for (const criterion of run.criteria) {
    lines.push(`- [${criterion.status === "met" ? "x" : " "}] **${criterion.id}** ${criterion.text}${criterion.evidence ? ` — evidence: ${criterion.evidence}` : ""}`);
  }
  lines.push("", "## Tasks", "");
  if (run.tasks.length === 0) lines.push("_No tasks recorded yet._");
  for (const task of run.tasks) {
    lines.push(`- [${task.status === "done" ? "x" : " "}] **${task.id}** ${task.title} \`${task.status}\`${task.detail ? ` — ${task.detail}` : ""}`);
  }
  lines.push("");
  return lines.join("\n");
}

export function renderTasks(run: RunState): string {
  const lines = [
    `# Tasks — ${run.title}`,
    "",
    `Run \`${run.id}\` · phase \`${run.phase}\``,
    "",
  ];
  if (run.tasks.length === 0) lines.push("_No tasks recorded yet._");
  for (const task of run.tasks) {
    const marker = task.status === "done" ? "x" : task.status === "doing" ? "~" : task.status === "skipped" ? "-" : " ";
    lines.push(`- [${marker}] **${task.id}** ${task.title} \`${task.status}\`${task.detail ? `\n  - ${task.detail}` : ""}`);
  }
  lines.push("");
  return lines.join("\n");
}

export function renderDecisions(run: RunState): string {
  const lines = [`# Decisions — ${run.title}`, ""];
  if (run.decisions.length === 0) lines.push("_No decisions recorded yet._");
  for (const decision of run.decisions) {
    lines.push(`## ${decision.id}: ${decision.title}`, "", `- Choice: ${decision.choice}`, `- Recorded: ${decision.at}`, "");
    if (decision.rationale?.trim()) lines.push(decision.rationale.trim(), "");
  }
  return lines.join("\n");
}

export function renderVerification(run: RunState, snapshot?: Snapshot): string {
  return [
    `# Verification — ${run.title}`,
    "",
    `Run \`${run.id}\` · phase \`${run.phase}\``,
    "",
    "Evidence is only valid for the workspace snapshot it was recorded on.",
    "",
    evidenceTable(run, snapshot),
    "",
  ].join("\n");
}

export function renderDebug(run: RunState): string {
  const lines = [`# Debug — ${run.title}`, ""];
  if (!run.debug) {
    lines.push("_No debug round recorded yet._");
    lines.push("");
    return lines.join("\n");
  }
  lines.push(`## Round ${run.debug.round}`, "");
  lines.push(`- Entered: ${run.debug.enteredAt}`);
  lines.push(`- Symptom: ${run.debug.symptom}`);
  lines.push(`- Root cause: ${run.debug.rootCause ?? "_not recorded_"}`);
  lines.push(`- Reproduction: ${run.debug.reproduction ?? "_not recorded_"}`);
  lines.push(`- Fix plan: ${run.debug.fixPlan ?? "_not recorded_"}`);
  lines.push("");
  if (run.debugHistory.length > 0) {
    lines.push("## Earlier rounds", "");
    for (const round of run.debugHistory) {
      lines.push(`### Round ${round.round} — ${round.enteredAt}`, "");
      lines.push(`- Symptom: ${round.symptom}`);
      lines.push(`- Root cause: ${round.rootCause ?? "—"}`);
      lines.push(`- Reproduction: ${round.reproduction ?? "—"}`);
      lines.push("");
    }
  }
  return lines.join("\n");
}

export function renderReview(run: RunState, snapshot?: Snapshot): string {
  const lines = [`# Review — ${run.title}`, ""];
  if (run.findings.length === 0) {
    lines.push("_No findings recorded._");
  } else {
    lines.push("| ID | Severity | Status | Finding | Detail |", "| --- | --- | --- | --- | --- |");
    for (const finding of run.findings) {
      const detail = (finding.detail ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
      lines.push(`| ${finding.id} | ${finding.severity} | ${finding.status} | ${finding.title.replace(/\|/g, "\\|")} | ${detail || "—"} |`);
    }
  }
  lines.push("", "## Review evidence", "", evidenceTable(run, snapshot, (item) => item.kind === "review"), "");
  return lines.join("\n");
}

export function renderRelease(run: RunState, snapshot?: Snapshot): string {
  const lines = [`# Release — ${run.title}`, ""];
  lines.push(`- Definition of done: \`${run.target}\``);
  lines.push(`- Plan approval: ${run.approvals.plan?.decision ?? "pending"}${run.approvals.plan?.notes ? ` (${run.approvals.plan.notes})` : ""}`);
  lines.push(`- Release approval: ${run.approvals.release?.decision ?? "pending"}${run.approvals.release?.notes ? ` (${run.approvals.release.notes})` : ""}`);
  lines.push(`- Status: ${run.status} · phase ${phaseLabel(run.phase)}`);
  lines.push("", "## Acceptance criteria", "");
  for (const criterion of run.criteria) {
    lines.push(`- [${criterion.status === "met" ? "x" : " "}] ${criterion.id} ${criterion.text}`);
  }
  lines.push("", "## Release evidence", "", evidenceTable(run, snapshot, (item) => item.kind === "release"), "");
  return lines.join("\n");
}

export function renderOperate(run: RunState, snapshot?: Snapshot): string {
  return [
    `# Operate — ${run.title}`,
    "",
    `Run \`${run.id}\` · status \`${run.status}\``,
    "",
    "## Operational checks",
    "",
    evidenceTable(run, snapshot, (item) => item.phase === "operate"),
    "",
  ].join("\n");
}

export function renderHandoff(run: RunState, view: ArtifactView = {}): string {
  const lines: string[] = [];
  lines.push(`# Handoff — ${run.title}`, "");
  lines.push(`- Run: \`${run.id}\``);
  lines.push(`- Goal: ${run.goal}`);
  lines.push(`- Target: \`${run.target}\` · Autonomy: \`${run.autonomy}\` · Status: \`${run.status}\``);
  lines.push(`- Phase: ${PHASE_META[run.phase].name} (next: ${nextPhase(run.phase, run.target) === "done" ? "done" : PHASE_META[nextPhase(run.phase, run.target) as keyof typeof PHASE_META].name})`);
  lines.push(`- Updated: ${run.updatedAt}`);
  if (run.statusReason) lines.push(`- Status reason: ${run.statusReason}`);
  lines.push("", "## Current gate", "");
  if (view.gate) {
    for (const item of view.gate.checks) {
      lines.push(`- [${item.ok ? "x" : " "}] ${item.label}${item.detail ? ` — ${item.detail}` : ""}`);
    }
  } else {
    lines.push("_Not evaluated._");
  }
  lines.push("", "## Tasks", "");
  for (const task of run.tasks) {
    lines.push(`- ${task.status === "done" ? "x" : " "} ${task.id} ${task.title} (${task.status})`);
  }
  if (run.tasks.length === 0) lines.push("_None._");
  lines.push("", "## Open criteria", "");
  const openCriteria = run.criteria.filter((criterion) => criterion.status !== "met");
  for (const criterion of openCriteria) lines.push(`- ${criterion.id} ${criterion.text}`);
  if (openCriteria.length === 0) lines.push("_None._");
  lines.push("", "## Open findings", "");
  const openFindings = run.findings.filter((finding) => finding.status === "open");
  for (const finding of openFindings) lines.push(`- ${finding.id} [${finding.severity}] ${finding.title}${finding.detail ? ` — ${finding.detail}` : ""}`);
  if (openFindings.length === 0) lines.push("_None._");
  lines.push("", "## Recent evidence", "");
  if (run.evidence.length === 0) lines.push("_None._");
  for (const item of run.evidence.slice(-8)) {
    const fresh = view.snapshot ? (isFresh(item, view.snapshot) ? "fresh" : "stale") : "n/a";
    lines.push(`- ${item.id} ${item.status.toUpperCase()} ${item.kind}:${item.name} [${fresh}]${item.command ? ` \`${item.command}\`` : ""}${item.summary ? ` — ${item.summary}` : ""}`);
  }
  lines.push("", "## Decisions", "");
  for (const decision of run.decisions) lines.push(`- ${decision.id} ${decision.title}: ${decision.choice}`);
  if (run.decisions.length === 0) lines.push("_None._");
  lines.push("", "## Next step", "", view.gate ? `Next: ${run.status === "done" ? "complete" : "continue from the current phase and call lifecycle advance when its gate passes."}` : "Call lifecycle action=status.", "");
  return lines.join("\n");
}

export function renderArtifacts(run: RunState, view: ArtifactView = {}): Record<string, string> {
  return {
    "brief.md": renderBrief(run),
    "plan.md": renderPlan(run),
    "tasks.md": renderTasks(run),
    "decisions.md": renderDecisions(run),
    "verification.md": renderVerification(run, view.snapshot),
    "debug.md": renderDebug(run),
    "review.md": renderReview(run, view.snapshot),
    "release.md": renderRelease(run, view.snapshot),
    "operate.md": renderOperate(run, view.snapshot),
  };
}
