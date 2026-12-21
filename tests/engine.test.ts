import { describe, expect, test } from "bun:test";
import {
  nextPhase,
  requiredPhases,
  allowedTargets,
  agentForPhase,
  AUTOPILOT_AGENT_ID,
  PHASE_META,
} from "../src/engine/phases.js";
import { evaluateGate, isFresh } from "../src/engine/gates.js";
import { createRunState, deriveTitle, nextEntityId } from "../src/engine/state.js";
import { makeRunId, nextId, progressSignature, slugifyTitle } from "../src/engine/ids.js";
import type { GateContext, RunState, Snapshot, Target } from "../src/engine/types.js";

const SNAP: Snapshot = { head: "h1", dirtyHash: "d1", at: "2026-01-01T00:00:00.000Z" };

function makeRun(overrides: Partial<RunState> = {}): RunState {
  return {
    ...createRunState({
      id: "lc-test",
      goal: "Build a widget",
      target: "released",
      autonomy: "guided",
      directory: "/tmp/project",
      now: "2026-01-01T00:00:00.000Z",
    }),
    ...overrides,
  };
}

function ctx(overrides: Partial<GateContext> = {}): GateContext {
  return { snapshot: SNAP, verifyCommands: [{ name: "test", command: "bun run test" }], approvals: "gates", ...overrides };
}

function withPlan(run: RunState): RunState {
  run.brief = "Problem and constraints";
  run.planSummary = "Approach";
  run.criteria = [{ id: "c1", text: "Works", status: "open", updatedAt: "now" }];
  run.tasks = [{ id: "t1", title: "Implement", status: "todo", updatedAt: "now" }];
  return run;
}

function freshEvidence(name: string, overrides: Record<string, unknown> = {}) {
  return {
    id: `e-${name}`,
    kind: "command" as const,
    name,
    status: "pass" as const,
    source: "agent" as const,
    phase: "verify" as const,
    snapshot: { ...SNAP },
    at: "now",
    ...overrides,
  };
}

describe("phase machine", () => {
  test("required phases follow the target definition of done", () => {
    expect(requiredPhases("implemented")).toEqual(["plan", "build", "verify", "review"]);
    expect(requiredPhases("released")).toEqual(["plan", "build", "verify", "review", "release"]);
    expect(requiredPhases("operated")).toEqual(["plan", "build", "verify", "review", "release", "operate"]);
  });

  test("next phase walks the pipeline and finishes at done", () => {
    expect(nextPhase("plan", "released")).toBe("build");
    expect(nextPhase("build", "released")).toBe("verify");
    expect(nextPhase("verify", "released")).toBe("review");
    expect(nextPhase("review", "released")).toBe("release");
    expect(nextPhase("release", "released")).toBe("done");
    expect(nextPhase("review", "implemented")).toBe("done");
    expect(nextPhase("release", "operated")).toBe("operate");
    expect(nextPhase("operate", "operated")).toBe("done");
    expect(nextPhase("debug", "released")).toBe("build");
  });

  test("allowed targets never skip a forward gate", () => {
    expect(allowedTargets("plan", "released")).toEqual(["build", "debug"]);
    expect(allowedTargets("build", "released")).toEqual(["verify", "debug", "plan"]);
    expect(allowedTargets("verify", "released")).toEqual(["review", "debug", "plan", "build"]);
    expect(allowedTargets("debug", "released")).toEqual(["build", "plan"]);
    expect(allowedTargets("review", "released")).toEqual(["release", "debug", "plan", "build", "verify"]);
    expect(allowedTargets("release", "released")).toEqual(["done", "debug", "plan", "build", "verify", "review"]);
    expect(allowedTargets("operate", "operated")).toEqual(["done", "debug", "plan", "build", "verify", "review", "release"]);
    expect(allowedTargets("review", "implemented")).toContain("done");
    expect(allowedTargets("review", "implemented")).not.toContain("release");
    expect(allowedTargets("plan", "released")).not.toContain("verify");
  });

  test("phase agent ids map to the documented roster", () => {
    expect(agentForPhase("plan")).toBe("plan");
    expect(agentForPhase("build")).toBe("build");
    expect(agentForPhase("verify")).toBe("lifecycle-verify");
    expect(agentForPhase("debug")).toBe("lifecycle-debug");
    expect(agentForPhase("review")).toBe("lifecycle-review");
    expect(agentForPhase("release")).toBe("lifecycle-release");
    expect(agentForPhase("operate")).toBe("lifecycle-operate");
    expect(AUTOPILOT_AGENT_ID).toBe("lifecycle-autopilot");
    expect(Object.keys(PHASE_META)).toHaveLength(7);
  });
});

describe("ids and state helpers", () => {
  test("nextId increments per prefix", () => {
    expect(nextId("c", [])).toBe("c1");
    expect(nextId("c", [{ id: "c1" }, { id: "c3" }, { id: "t9" }])).toBe("c4");
    expect(nextEntityId(makeRun(), "evidence")).toBe("e1");
  });

  test("makeRunId is sortable and unique enough", () => {
    const id = makeRunId(new Date("2026-12-21T05:08:12.000Z"), () => 0.5);
    expect(id).toMatch(/^lc-20261221050812-[a-z0-9]{4}$/);
    const other = makeRunId(new Date("2026-12-21T05:08:12.000Z"), () => 0.9);
    expect(other).not.toBe(id);
  });

  test("title helpers are defensive", () => {
    expect(deriveTitle("  Ship the plugin  ")).toBe("Ship the plugin");
    expect(deriveTitle("")).toBe("Untitled lifecycle run");
    expect(slugifyTitle("Hello, World!")).toBe("hello-world");
    expect(slugifyTitle("###")).toBe("lifecycle-run");
  });

  test("progress signature ignores counters and timestamps", () => {
    const run = makeRun();
    const first = progressSignature(run);
    run.counters.continuations = 5;
    run.updatedAt = "later";
    expect(progressSignature(run)).toBe(first);
    run.tasks.push({ id: "t1", title: "New", status: "todo", updatedAt: "now" });
    expect(progressSignature(run)).not.toBe(first);
  });
});

describe("plan gate", () => {
  test("fails until brief, plan, criteria and tasks exist", () => {
    const run = makeRun();
    let gate = evaluateGate("plan", run, ctx({ approvals: "none" }));
    expect(gate.passed).toBe(false);
    expect(gate.checks.filter((item) => !item.ok).map((item) => item.id)).toEqual([
      "brief",
      "plan-summary",
      "criteria-defined",
      "tasks-defined",
    ]);
    withPlan(run);
    gate = evaluateGate("plan", run, ctx({ approvals: "none" }));
    expect(gate.passed).toBe(true);
  });

  test("requires human approval when enabled", () => {
    const run = withPlan(makeRun());
    let gate = evaluateGate("plan", run, ctx());
    expect(gate.passed).toBe(false);
    expect(gate.readyForApproval).toBe(true);
    expect(gate.approvalGate).toBe("plan");
    expect(gate.checks.find((item) => item.id === "approval")?.detail).toContain("Not requested");

    run.pendingApproval = { gate: "plan", formID: "f1", since: "now" };
    gate = evaluateGate("plan", run, ctx());
    expect(gate.checks.find((item) => item.id === "approval")?.detail).toContain("Waiting");

    run.pendingApproval = undefined;
    run.approvals.plan = { decision: "rejected", notes: "Needs tests", at: "now", source: "form" };
    gate = evaluateGate("plan", run, ctx());
    expect(gate.checks.find((item) => item.id === "approval")?.detail).toContain("Needs tests");

    run.approvals.plan = { decision: "approved", notes: "LGTM", at: "now", source: "form" };
    gate = evaluateGate("plan", run, ctx());
    expect(gate.passed).toBe(true);
  });

  test("is not ready for approval while work checks fail", () => {
    const run = makeRun();
    const gate = evaluateGate("plan", run, ctx());
    expect(gate.readyForApproval).toBe(false);
  });
});

describe("build gate", () => {
  test("requires all tasks done or skipped with a reason", () => {
    const run = makeRun({ phase: "build" });
    let gate = evaluateGate("build", run, ctx());
    expect(gate.passed).toBe(false);

    run.tasks = [
      { id: "t1", title: "A", status: "done", updatedAt: "now" },
      { id: "t2", title: "B", status: "doing", updatedAt: "now" },
    ];
    gate = evaluateGate("build", run, ctx());
    expect(gate.passed).toBe(false);
    expect(gate.checks.find((item) => item.id === "tasks-finished")?.detail).toContain("t2");

    run.tasks[1].status = "skipped";
    gate = evaluateGate("build", run, ctx());
    expect(gate.passed).toBe(false);
    expect(gate.checks.find((item) => item.id === "skipped-reasons")?.ok).toBe(false);

    run.tasks[1].detail = "Not needed for this release";
    gate = evaluateGate("build", run, ctx());
    expect(gate.passed).toBe(true);
  });
});

describe("verify gate", () => {
  test("requires fresh passing evidence for every required command", () => {
    const run = makeRun({ phase: "verify" });
    let gate = evaluateGate("verify", run, ctx());
    expect(gate.passed).toBe(false);
    expect(gate.checks[0].detail).toContain("No evidence");

    run.evidence.push(freshEvidence("test", { status: "fail", summary: "3 failing" }));
    gate = evaluateGate("verify", run, ctx());
    expect(gate.passed).toBe(false);
    expect(gate.checks[0].detail).toContain("3 failing");

    run.evidence.push(freshEvidence("test"));
    gate = evaluateGate("verify", run, ctx());
    expect(gate.passed).toBe(true);

    // A workspace change makes the evidence stale.
    gate = evaluateGate("verify", run, ctx({ snapshot: { head: "h1", dirtyHash: "d2", at: "later" } }));
    expect(gate.passed).toBe(false);
    expect(gate.checks[0].detail).toContain("stale");
  });

  test("when no commands are detected, requires at least one fresh passing check", () => {
    const run = makeRun({ phase: "verify" });
    const noCommands = ctx({ verifyCommands: [] });
    let gate = evaluateGate("verify", run, noCommands);
    expect(gate.passed).toBe(false);
    expect(gate.checks[0].id).toBe("verify-pass");

    run.evidence.push(freshEvidence("manual smoke", { kind: "manual", name: "manual smoke", phase: "verify" }));
    gate = evaluateGate("verify", run, noCommands);
    expect(gate.passed).toBe(true);

    gate = evaluateGate("verify", run, {
      ...noCommands,
      snapshot: { head: "h1", dirtyHash: "changed", at: "later" },
    });
    expect(gate.passed).toBe(false);
  });
});

describe("review gate", () => {
  function reviewedRun(): RunState {
    const run = makeRun({ phase: "review" });
    run.evidence.push(freshEvidence("review", { kind: "review", name: "review", summary: "Reviewed diff" }));
    return run;
  }

  test("passes only with a fresh passing review and no open findings", () => {
    const run = makeRun({ phase: "review" });
    let gate = evaluateGate("review", run, ctx());
    expect(gate.passed).toBe(false);
    expect(gate.checks.find((item) => item.id === "review-recorded")?.ok).toBe(false);

    run.evidence.push(freshEvidence("review", { kind: "review", name: "review" }));
    run.findings.push({
      id: "f1",
      title: "Null deref",
      severity: "major",
      status: "open",
      createdIn: "review",
      updatedAt: "now",
    });
    gate = evaluateGate("review", run, ctx());
    expect(gate.passed).toBe(false);
    expect(gate.checks.find((item) => item.id === "findings-closed")?.detail).toContain("f1");

    run.findings[0].status = "resolved";
    gate = evaluateGate("review", run, ctx());
    expect(gate.passed).toBe(true);
  });

  test("rejects acceptance of blocker or major findings and stale reviews", () => {
    const run = makeRun({ phase: "review" });
    run.evidence.push(freshEvidence("review", { kind: "review", name: "review" }));
    run.findings.push(
      { id: "f1", title: "Security", severity: "blocker", status: "accepted", createdIn: "review", updatedAt: "now" },
      { id: "f2", title: "Style", severity: "nit", status: "accepted", createdIn: "review", updatedAt: "now" },
    );
    let gate = evaluateGate("review", run, ctx());
    expect(gate.passed).toBe(false);
    expect(gate.checks.find((item) => item.id === "findings-accepted")?.detail).toContain("f1");

    run.findings[0].status = "resolved";
    gate = evaluateGate("review", run, ctx());
    expect(gate.passed).toBe(true);

    gate = evaluateGate("review", run, ctx({ snapshot: { head: "h1", dirtyHash: "new", at: "later" } }));
    expect(gate.passed).toBe(false);
    expect(gate.checks.find((item) => item.id === "review-recorded")?.detail).toContain("stale");
  });

  test("freshness helper compares head and dirty hash", () => {
    const evidence = freshEvidence("x");
    expect(isFresh(evidence, { head: "h1", dirtyHash: "d1", at: "now" })).toBe(true);
    expect(isFresh(evidence, { head: "h2", dirtyHash: "d1", at: "now" })).toBe(false);
    expect(isFresh(evidence, { dirtyHash: "d1", at: "now" })).toBe(false);
    expect(isFresh({ ...evidence, snapshot: undefined }, SNAP)).toBe(false);
  });
});

describe("release gate", () => {
  function releaseReadyRun(): RunState {
    const run = makeRun({ phase: "release", target: "released" });
    run.criteria = [{ id: "c1", text: "Works", status: "met", updatedAt: "now" }];
    run.tasks = [{ id: "t1", title: "Implement", status: "done", updatedAt: "now" }];
    run.evidence.push(
      freshEvidence("test", { phase: "verify" }),
      freshEvidence("review", { kind: "review", name: "review", phase: "review" }),
    );
    return run;
  }

  test("requires criteria, tasks, fresh verify, fresh review, release evidence and approval", () => {
    const run = releaseReadyRun();
    let gate = evaluateGate("release", run, ctx());
    const failingIds = gate.checks.filter((item) => !item.ok).map((item) => item.id);
    expect(failingIds).toEqual(["release-evidence", "approval"]);
    // Release approval is requested before publishing; the release outcome evidence comes after.
    expect(gate.readyForApproval).toBe(true);
    expect(gate.passed).toBe(false);

    run.evidence.push(freshEvidence("release", { kind: "release", name: "publish", phase: "release", summary: "Published" }));
    gate = evaluateGate("release", run, ctx());
    expect(gate.readyForApproval).toBe(true);
    expect(gate.passed).toBe(false);

    run.approvals.release = { decision: "approved", at: "now", source: "form" };
    gate = evaluateGate("release", run, ctx());
    expect(gate.passed).toBe(true);
  });

  test("blocks when criteria are open, verification is stale, findings are open or release evidence is stale", () => {
    const run = releaseReadyRun();
    run.evidence.push(freshEvidence("release", { kind: "release", name: "publish", phase: "release" }));
    run.approvals.release = { decision: "approved", at: "now", source: "form" };
    expect(evaluateGate("release", run, ctx()).passed).toBe(true);

    run.criteria[0].status = "open";
    expect(evaluateGate("release", run, ctx()).passed).toBe(false);
    run.criteria[0].status = "met";

    run.findings.push({ id: "f1", title: "Bug", severity: "major", status: "open", createdIn: "review", updatedAt: "now" });
    expect(evaluateGate("release", run, ctx()).passed).toBe(false);
    run.findings[0].status = "resolved";

    const stale = ctx({ snapshot: { head: "h1", dirtyHash: "changed", at: "later" } });
    const staleGate = evaluateGate("release", run, stale);
    expect(staleGate.passed).toBe(false);
    expect(staleGate.checks.some((item) => item.id === "verify-test" && !item.ok)).toBe(true);
    expect(staleGate.checks.some((item) => item.id === "review-recorded" && !item.ok)).toBe(true);
    expect(staleGate.checks.some((item) => item.id === "release-evidence" && !item.ok)).toBe(true);
  });

  test("approval is not required when approvals are disabled", () => {
    const run = releaseReadyRun();
    run.evidence.push(freshEvidence("release", { kind: "release", name: "publish", phase: "release" }));
    const gate = evaluateGate("release", run, ctx({ approvals: "none" }));
    expect(gate.passed).toBe(true);
    expect(gate.checks.some((item) => item.kind === "approval")).toBe(false);
  });
});

describe("debug and operate gates", () => {
  test("debug requires symptom, root cause and reproduction", () => {
    const run = makeRun({ phase: "debug" });
    run.debug = { round: 1, enteredAt: "now", symptom: "Crash on empty input" };
    let gate = evaluateGate("debug", run, ctx());
    expect(gate.passed).toBe(false);
    expect(gate.checks.filter((item) => !item.ok).map((item) => item.id)).toEqual([
      "debug-root-cause",
      "debug-reproduction",
    ]);
    run.debug.rootCause = "Unchecked undefined";
    run.debug.reproduction = "test/empty.test.ts fails";
    gate = evaluateGate("debug", run, ctx());
    expect(gate.passed).toBe(true);
  });

  test("operate requires fresh operational evidence and no open serious findings", () => {
    const run = makeRun({ phase: "operate", target: "operated" });
    let gate = evaluateGate("operate", run, ctx());
    expect(gate.passed).toBe(false);
    run.evidence.push({
      id: "e1",
      kind: "check",
      name: "health",
      status: "pass",
      source: "observed",
      phase: "operate",
      snapshot: { ...SNAP },
      at: "now",
    });
    gate = evaluateGate("operate", run, ctx());
    expect(gate.passed).toBe(true);
    run.findings.push({ id: "f1", title: "Outage", severity: "blocker", status: "open", createdIn: "operate", updatedAt: "now" });
    gate = evaluateGate("operate", run, ctx());
    expect(gate.passed).toBe(false);
  });
});

describe("targets", () => {
  test("each target resolves its final phase to done", () => {
    const cases: Array<[Target, string]> = [
      ["implemented", "review"],
      ["released", "release"],
      ["operated", "operate"],
    ];
    for (const [target, lastPhase] of cases) {
      const run = makeRun({ target, phase: lastPhase as any });
      expect(allowedTargets(run.phase, target)).toContain("done");
    }
  });
});
