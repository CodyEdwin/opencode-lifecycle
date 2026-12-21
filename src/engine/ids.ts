import type { RunState } from "./types.js";

/** Next readable id for a prefixed collection, e.g. c1, c2, ... */
export function nextId(prefix: string, existing: ReadonlyArray<{ id: string }>): string {
  let max = 0;
  for (const item of existing) {
    if (!item.id.startsWith(prefix)) continue;
    const value = Number.parseInt(item.id.slice(prefix.length), 10);
    if (Number.isFinite(value) && value > max) max = value;
  }
  return `${prefix}${max + 1}`;
}

/** Short, sortable, unique run id (no external dependencies). */
export function makeRunId(now: Date, random: () => number = Math.random): string {
  const stamp = now.toISOString().replace(/[-:TZ.]/g, "").slice(0, 14);
  const suffix = Math.floor(random() * 36 ** 4)
    .toString(36)
    .padStart(4, "0");
  return `lc-${stamp}-${suffix}`;
}

export function slugifyTitle(text: string, max = 64): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max)
    .replace(/-+$/g, "");
  return slug || "lifecycle-run";
}

/**
 * Stable representation of meaningful progress. Counters/timestamps are excluded so
 * the autopilot loop can detect that it is spinning without changing state.
 */
export function progressSignature(run: RunState): string {
  return JSON.stringify({
    phase: run.phase,
    status: run.status,
    approvalPlan: run.approvals.plan?.decision ?? null,
    approvalRelease: run.approvals.release?.decision ?? null,
    brief: run.brief?.length ?? 0,
    plan: run.planSummary?.length ?? 0,
    criteria: run.criteria.map((item) => [item.id, item.status, item.evidence?.length ?? 0]),
    tasks: run.tasks.map((item) => [item.id, item.status, item.detail?.length ?? 0]),
    evidence: run.evidence.map((item) => [item.id, item.name, item.status, item.snapshot?.dirtyHash ?? null]),
    findings: run.findings.map((item) => [item.id, item.status, item.severity]),
    decisions: run.decisions.length,
    debug: run.debug
      ? [run.debug.round, run.debug.rootCause ?? null, run.debug.reproduction ?? null, run.debug.fixPlan ?? null]
      : null,
    transitions: run.transitions.length,
  });
}
