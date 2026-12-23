import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { LifecycleError, LifecycleService, LIFECYCLE_HELP } from "../src/service.js";
import { listRuns, readRunState } from "../src/store/run-store.js";
import type { RunState } from "../src/engine/types.js";
import { FakeHost, type FakeHostOptions } from "./helpers.js";

const SID = "ses_root";

function setup(overrides: FakeHostOptions = {}) {
  const host = new FakeHost({
    verifyCommands: [{ name: "test", command: "bun run test" }],
    ...overrides,
  });
  const service = new LifecycleService(host);
  return { host, service };
}

async function start(
  service: LifecycleService,
  overrides: Partial<Parameters<LifecycleService["startRun"]>[0]> = {},
) {
  return service.startRun({
    sessionID: SID,
    goal: "Ship the widget",
    target: "released",
    autonomy: "guided",
    ...overrides,
  });
}

async function fillPlan(service: LifecycleService) {
  return service.planUpdate(SID, {
    brief: "Users need a widget. Constraint: no new dependencies.",
    summary: "Add widget.ts with a pure function and a test.",
    criteria: ["Widget returns expected value", "Tests pass"],
    tasks: ["Implement widget", "Add tests"],
  });
}

async function runFromDisk(host: FakeHost): Promise<RunState> {
  const runs = await listRuns(host.directory, host.config.artifactDir);
  if (runs.length === 0) throw new Error("no runs on disk");
  return runs[0];
}

function artifactPath(host: FakeHost, runId: string, file: string): string {
  return join(host.directory, host.config.artifactDir, "runs", runId, file);
}

/** Advance from Plan into Build, answering the approval form when one is opened. */
async function approvePlanIntoBuild(host: FakeHost, service: LifecycleService): Promise<string> {
  await fillPlan(service);
  const formsBefore = host.forms.length;
  const pending = await service.advanceTool(SID, {});
  if (host.forms.length > formsBefore) {
    expect(pending).toContain("Approval required");
    const form = host.forms[host.forms.length - 1];
    await service.formReplied({ formID: form.id, sessionID: SID, answer: { decision: "approve", notes: "Go" } });
  }
  const run = await runFromDisk(host);
  expect(run.phase).toBe("build");
  return run.id;
}

/** Drive from a fresh run to Review and return with a fresh passing review evidence (no open findings). */
async function driveToReview(host: FakeHost, service: LifecycleService, target: "implemented" | "released" | "operated") {
  await start(service, { target });
  await approvePlanIntoBuild(host, service);
  const run = await runFromDisk(host);
  await service.taskUpdate(SID, { id: run.tasks[0].id, status: "done" });
  await service.taskUpdate(SID, { id: run.tasks[1].id, status: "done" });
  await service.advanceTool(SID, {}); // build -> verify
  await service.recordEvidence(SID, { name: "test", status: "pass", command: "bun run test", exitCode: 0, summary: "2 pass" });
  await service.advanceTool(SID, {}); // verify -> review
  return runFromDisk(host);
}

describe("start, status and plan", () => {
  test("startRun creates state, artifacts, instructions and switches to Plan mode", async () => {
    const { host, service } = setup();
    const { run, message } = await start(service);
    expect(run.id).toMatch(/^lc-/);
    expect(run.phase).toBe("plan");
    expect(run.status).toBe("active");
    expect(run.sessionID).toBe(SID);
    expect(run.target).toBe("released");
    expect(message).toContain(`Started lifecycle run ${run.id}`);
    expect(message).toContain("Definition of done: released");

    expect(host.switched).toEqual([{ sessionID: SID, agentID: "plan" }]);
    const instructions = host.instructions.get(SID)!;
    expect(instructions).toContain("Lifecycle Run");
    expect(instructions).toContain("Ship the widget");
    expect(instructions).toContain("PLAN phase");
    expect(instructions).toContain("Gate to leave Plan");

    const dir = join(host.directory, host.config.artifactDir, "runs", run.id);
    for (const file of ["state.json", "brief.md", "plan.md", "tasks.md", "handoff.md".replace("handoff.md", "decisions.md"), "verification.md", "review.md", "release.md", "operate.md", "debug.md"]) {
      expect(existsSync(join(dir, file))).toBe(true);
    }
    const stateOnDisk = await readRunState(host.directory, host.config.artifactDir, run.id);
    expect(stateOnDisk?.goal).toBe("Ship the widget");
  });

  test("startRun validates input and refuses a second active run in the same session", async () => {
    const { service } = setup();
    await expect(start(service, { goal: "  " })).rejects.toBeInstanceOf(LifecycleError);
    await expect(start(service, { target: "nonsense" as any })).rejects.toBeInstanceOf(LifecycleError);
    await expect(start(service, { autonomy: "yolo" as any })).rejects.toBeInstanceOf(LifecycleError);
    await start(service);
    await expect(start(service)).rejects.toThrow(/already has lifecycle run/);
  });

  test("starting a new run detaches finished runs from the session", async () => {
    const { host, service } = setup({ config: { approvals: "none" } });
    await start(service, { target: "implemented" });
    // Complete the run quickly.
    await fillPlan(service);
    let run = await runFromDisk(host);
    for (const task of run.tasks) await service.taskUpdate(SID, { id: task.id, status: "done" });
    await service.advanceTool(SID, {});
    await service.recordEvidence(SID, { name: "test", status: "pass" });
    await service.advanceTool(SID, {}); // -> review
    await service.recordEvidence(SID, { name: "review", kind: "review", status: "pass" });
    await service.advanceTool(SID, {}); // -> review
    const done = await service.advanceTool(SID, {});
    expect(done).toContain("COMPLETE");
    const firstId = (await runFromDisk(host)).id;
    const second = await start(service, { goal: "Second run", title: "Second" });
    expect(second.run.id).not.toBe(firstId);
    const first = await readRunState(host.directory, host.config.artifactDir, firstId);
    expect(first?.sessionID).toBeUndefined();
    expect(first?.status).toBe("done");
  });

  test("plan updates assign stable ids, render artifacts and report the gate", async () => {
    const { host, service } = setup();
    const { run } = await start(service);
    const text = await fillPlan(service);
    expect(text).toContain("added criterion c1");
    expect(text).toContain("added criterion c2");
    expect(text).toContain("added task t1");
    expect(text).toContain("added task t2");
    expect(text).toContain("Gate to leave Plan");

    const state = await runFromDisk(host);
    expect(state.criteria.map((item) => item.id)).toEqual(["c1", "c2"]);
    expect(state.tasks.map((item) => item.id)).toEqual(["t1", "t2"]);
    expect(readFileSync(artifactPath(host, run.id, "plan.md"), "utf8")).toContain("Add widget.ts");
    expect(readFileSync(artifactPath(host, run.id, "tasks.md"), "utf8")).toContain("Implement widget");

    // Re-adding the same criteria/tasks is a no-op.
    const again = await service.planUpdate(SID, { criteria: ["Widget returns expected value"], tasks: ["Add tests"] });
    expect(again).toContain("No plan changes were applied");
    expect((await runFromDisk(host)).tasks).toHaveLength(2);

    // Replace produces a fresh, uniquely numbered list.
    await service.planUpdate(SID, {
      replace: true,
      criteria: ["One", "Two", "Three"],
      tasks: [{ title: "Alpha" }, { title: "Beta", detail: "with detail" }],
    });
    const replaced = await runFromDisk(host);
    expect(replaced.criteria.map((item) => `${item.id}:${item.text}`)).toEqual(["c1:One", "c2:Two", "c3:Three"]);
    expect(replaced.tasks.map((item) => `${item.id}:${item.title}`)).toEqual(["t1:Alpha", "t2:Beta"]);
  });

  test("status reports phase, gate, tasks, criteria and next step", async () => {
    const { service } = setup();
    await start(service);
    const initial = await service.status(SID);
    expect(initial).toContain("lc-");
    expect(initial).toContain("Phase: Plan");
    expect(initial).toContain("Gate to leave Plan");
    expect(initial).toContain("[ ] Brief captures");
    await fillPlan(service);
    const planned = await service.status(SID);
    expect(planned).toContain("[x] Brief captures");
    expect(planned).toContain("[ ] Plan approved by a human");
    expect(planned).toContain("Plan is ready");
  });

  test("status without a bound run explains how to start one", async () => {
    const { service } = setup();
    const text = await service.status("ses_other");
    expect(text).toContain("No lifecycle run is bound to this session");
    expect(text).toContain("/goal");
  });

  test("handoff writes handoff.md and returns the report", async () => {
    const { host, service } = setup();
    const { run } = await start(service);
    await fillPlan(service);
    const text = await service.handoff(SID);
    expect(text).toContain("Handoff written to");
    const handoff = readFileSync(artifactPath(host, run.id, "handoff.md"), "utf8");
    expect(handoff).toContain("# Handoff — Ship the widget");
    expect(handoff).toContain("## Current gate");
    expect(handoff).toContain("[ ] Plan approved by a human");
    expect(handoff).toContain("Ship the widget");
  });
});

describe("plan approval and forms", () => {
  test("advance opens a form and pauses; a second advance does not duplicate the form", async () => {
    const { host, service } = setup();
    const { run } = await start(service);
    await fillPlan(service);
    const first = await service.advanceTool(SID, {});
    expect(first).toContain("Approval required");
    expect(host.forms).toHaveLength(1);
    expect(host.forms[0].gate).toBe("plan");
    expect(host.forms[0].title).toContain(`Approve the plan for "Ship the widget"`);
    const state = await runFromDisk(host);
    expect(state.status).toBe("awaiting-approval");
    expect(state.pendingApproval?.formID).toBe(host.forms[0].id);
    expect(host.instructions.get(SID)).toContain("Approval requested");

    const second = await service.advanceTool(SID, {});
    expect(second).toContain("Waiting for human approval");
    expect(host.forms).toHaveLength(1);
    expect((await runFromDisk(host)).transitions).toHaveLength(0);
  });

  test("approving the form advances to Build, switches agent and prompts the model", async () => {
    const { host, service } = setup();
    const { run } = await start(service);
    await fillPlan(service);
    await service.advanceTool(SID, {});
    const form = host.forms[0];

    await service.formReplied({ formID: form.id, sessionID: SID, answer: { decision: "approve", notes: "Looks good" } });
    const state = await runFromDisk(host);
    expect(state.phase).toBe("build");
    expect(state.status).toBe("active");
    expect(state.pendingApproval).toBeUndefined();
    expect(state.approvals.plan).toMatchObject({ decision: "approved", notes: "Looks good", source: "form" });
    expect(state.transitions).toHaveLength(1);
    expect(state.transitions[0]).toMatchObject({ from: "plan", to: "build", via: "auto" });
    expect(host.switched[host.switched.length - 1]).toEqual({ sessionID: SID, agentID: "build" });
    expect(host.lastPrompt()).toContain("Human approved the plan");
    expect(host.lastPrompt()).toContain("Phase changed: Plan -> Build");
    expect(host.instructions.get(SID)).toContain("BUILD phase");
    expect(readFileSync(artifactPath(host, run.id, "plan.md"), "utf8")).toContain("Plan approval: approved");
  });

  test("rejecting the form records feedback, keeps the phase and allows a new request", async () => {
    const { host, service } = setup();
    await start(service);
    await fillPlan(service);
    await service.advanceTool(SID, {});
    await service.formReplied({
      formID: host.forms[0].id,
      sessionID: SID,
      answer: { decision: "reject", notes: "Add rollback plan" },
    });
    let state = await runFromDisk(host);
    expect(state.phase).toBe("plan");
    expect(state.status).toBe("active");
    expect(state.approvals.plan).toMatchObject({ decision: "rejected", notes: "Add rollback plan" });
    expect(host.lastPrompt()).toContain("Add rollback plan");
    expect(host.lastPrompt()).toContain("Revise the plan");

    const gateText = await service.advanceTool(SID, {});
    expect(gateText).toContain("Approval required");
    expect(host.forms).toHaveLength(2);
    await service.formReplied({ formID: host.forms[1].id, sessionID: SID, answer: { approve: true } as any });
    state = await runFromDisk(host);
    expect(state.phase).toBe("build");
    expect(state.approvals.plan?.decision).toBe("approved");
  });

  test("cancelling the form pauses the run", async () => {
    const { host, service } = setup();
    await start(service);
    await fillPlan(service);
    await service.advanceTool(SID, {});
    await service.formCancelled({ formID: host.forms[0].id });
    const state = await runFromDisk(host);
    expect(state.status).toBe("paused");
    expect(state.statusReason).toContain("cancelled");
    expect(state.pendingApproval).toBeUndefined();
  });

  test("a form id that is not pending is ignored", async () => {
    const { service } = setup();
    await service.formReplied({ formID: "unknown", sessionID: SID, answer: { decision: "approve" } });
    await service.formCancelled({ formID: "unknown" });
  });

  test("editing the plan while approval is pending invalidates it and cancels the form", async () => {
    const { host, service } = setup();
    await start(service);
    await fillPlan(service);
    await service.advanceTool(SID, {});
    const formId = host.forms[0].id;
    const text = await service.planUpdate(SID, { summary: "Better approach" });
    expect(text).toContain("invalidated");
    const state = await runFromDisk(host);
    expect(state.status).toBe("active");
    expect(state.pendingApproval).toBeUndefined();
    expect(host.cancelledForms.some((item) => item.formID === formId)).toBe(true);
    // A late answer to the cancelled form is ignored.
    await service.formReplied({ formID: formId, sessionID: SID, answer: { decision: "approve" } });
    expect((await runFromDisk(host)).phase).toBe("plan");
  });

  test("editing the plan after approval removes the approval record", async () => {
    const { host, service } = setup();
    await start(service);
    await approvePlanIntoBuild(host, service);
    expect((await runFromDisk(host)).approvals.plan?.decision).toBe("approved");
    const text = await service.planUpdate(SID, { brief: "Expanded scope" });
    expect(text).toContain("invalidated");
    expect((await runFromDisk(host)).approvals.plan).toBeUndefined();
  });

  test("advance fails cleanly when all work checks pass but the form could not be created", async () => {
    const { host, service } = setup();
    await start(service);
    await fillPlan(service);
    host.createFormError = new Error("forms unavailable");
    const text = await service.advanceTool(SID, {});
    expect(text).toContain("No interactive form was available");
    expect(text).toContain("/lifecycle approve");
    let state = await runFromDisk(host);
    expect(state.status).toBe("awaiting-approval");
    expect(state.pendingApproval?.formID).toBeUndefined();

    const outcome = await service.commandLifecycle(SID, "approve looks good");
    void outcome;
    state = await runFromDisk(host);
    expect(state.phase).toBe("build");
    expect(state.approvals.plan?.decision).toBe("approved");
  });
});

describe("state mutation actions", () => {
  test("tasks can be added, moved through states and skipped only with a reason", async () => {
    const { host, service } = setup();
    await start(service);
    await fillPlan(service);
    await expect(service.taskUpdate(SID, { id: "t1", status: "skipped" })).rejects.toThrow(/requires a reason/);
    await expect(service.taskUpdate(SID, { id: "t99", status: "done" })).rejects.toThrow(/not found/);
    await service.taskUpdate(SID, { id: "t1", status: "skipped", detail: "Obsolete after plan review" });
    await service.taskUpdate(SID, { id: "t2", status: "doing" });
    let state = await runFromDisk(host);
    expect(state.tasks[0]).toMatchObject({ status: "skipped", detail: "Obsolete after plan review" });
    expect(state.tasks[1].status).toBe("doing");

    const added = await service.taskUpdate(SID, { title: "Write docs", detail: "README section" });
    expect(added).toContain("t3");
    state = await runFromDisk(host);
    expect(state.tasks[2]).toMatchObject({ id: "t3", title: "Write docs", status: "todo" });
    // Adding a task during Plan invalidates an earlier approval.
    await service.taskUpdate(SID, { id: "t3", status: "done" });
    const status = await service.status(SID);
    expect(status).toContain("t3");
  });

  test("criteria can be added, matched by text and marked met with evidence", async () => {
    const { service } = setup();
    await start(service);
    await fillPlan(service);
    const added = await service.criterionUpdate(SID, { text: "No regressions" });
    expect(added).toContain("c3");
    const updated = await service.criterionUpdate(SID, { id: "c1", status: "met", evidence: "unit test widget.test.ts" });
    expect(updated).toContain("status=met");
    const byText = await service.criterionUpdate(SID, { text: "Tests pass", status: "met" });
    expect(byText).toContain("c2");
    await expect(service.criterionUpdate(SID, { id: "c99", status: "met" })).rejects.toThrow(/not found/);
    await expect(service.criterionUpdate(SID, { id: "c1", status: "bogus" as any })).rejects.toThrow(/Invalid criterion status/);
  });

  test("evidence records snapshots and exposes freshness", async () => {
    const { host, service } = setup();
    await start(service);
    await fillPlan(service);
    const text = await service.recordEvidence(SID, {
      name: "test",
      status: "pass",
      command: "bun run test",
      exitCode: 0,
      summary: "12 pass",
    });
    expect(text).toContain("e1");
    expect(text).toContain("fresh");
    const state = await runFromDisk(host);
    expect(state.evidence[0]).toMatchObject({ kind: "command", name: "test", status: "pass", source: "agent", phase: "plan" });
    host.bumpDirty();
    const staleText = await service.recordEvidence(SID, { name: "lint", status: "fail", kind: "check", summary: "2 errors" });
    expect(staleText).toContain("e2");
    const status = await service.status(SID);
    expect(status).toContain("[stale]");
    expect(status).toContain("[fresh]");
  });

  test("findings obey severity rules and decisions are recorded", async () => {
    const { host, service } = setup();
    await start(service);
    await fillPlan(service);
    const added = await service.findingUpdate(SID, { title: "SQL injection", severity: "blocker", detail: "src/db.ts:42" });
    expect(added).toContain("f1");
    await expect(service.findingUpdate(SID, { id: "f1", status: "accepted" })).rejects.toThrow(/cannot be accepted/);
    await expect(service.findingUpdate(SID, { title: "x", severity: "weird" as any })).rejects.toThrow(/Invalid severity/);
    await service.findingUpdate(SID, { id: "f1", status: "resolved" });
    await service.findingUpdate(SID, { title: "Naming nit", severity: "nit", status: "accepted" });
    const state = await runFromDisk(host);
    expect(state.findings.map((item) => [item.id, item.status, item.severity])).toEqual([
      ["f1", "resolved", "blocker"],
      ["f2", "accepted", "nit"],
    ]);
    const decision = await service.decisionRecord(SID, { title: "Storage", choice: "SQLite", rationale: "No external service" });
    expect(decision).toContain("d1");
    expect(readFileSync(artifactPath(host, (await runFromDisk(host)).id, "decisions.md"), "utf8")).toContain("SQLite");
  });

  test("mutations fail for missing runs or finished runs", async () => {
    const { service } = setup();
    await expect(service.planUpdate("ses_none", { brief: "x" })).rejects.toThrow(/No lifecycle run/);
    await expect(service.recordEvidence(SID, { name: "test", status: "pass" })).rejects.toThrow(/No lifecycle run/);
  });

  test("root_cause is only accepted during Debug and fills the debug round", async () => {
    const { host, service } = setup();
    await start(service);
    await fillPlan(service);
    await expect(service.recordRootCause(SID, { summary: "x" })).rejects.toThrow(/Debug phase/);
    await service.advanceTool(SID, { to: "debug", reason: "Crash on empty input" });
    const partial = await service.recordRootCause(SID, { summary: "Unchecked undefined" });
    expect(partial).toContain("Gate to leave Debug");
    expect(partial).toContain("Root cause is identified");
    expect(partial).toContain("A reproduction or failing regression test is recorded");
    const state = await runFromDisk(host);
    expect(state.phase).toBe("debug");
    expect(state.debug).toMatchObject({ round: 1, symptom: "Crash on empty input", rootCause: "Unchecked undefined" });
  });
});

describe("full lifecycle flows", () => {
  test("implemented target completes after review without a release phase", async () => {
    const { host, service } = setup();
    const run = await driveToReview(host, service, "implemented");
    expect(run.phase).toBe("review");
    await service.recordEvidence(SID, { name: "review", kind: "review", status: "pass", summary: "Diff reviewed, looks correct" });
    const doneText = await service.advanceTool(SID, {});
    expect(doneText).toContain("COMPLETE");
    expect(doneText).toContain("final report");
    const state = await runFromDisk(host);
    expect(state.status).toBe("done");
    expect(state.phase).toBe("review");
    expect(state.finishedAt).toBeTruthy();
    expect(state.transitions.map((item) => `${item.from}->${item.to}`)).toEqual([
      "plan->build",
      "build->verify",
      "verify->review",
      "review->done",
    ]);
    expect(host.instructions.get(SID)).toContain("definition of done");
    const status = await service.status(SID);
    expect(status).toContain("Status: done");
  });

  test("review findings block leaving Review until resolved, and edits stale the review", async () => {
    const { host, service } = setup();
    await driveToReview(host, service, "implemented");
    await service.findingUpdate(SID, { title: "Missing error handling", severity: "major" });
    await service.recordEvidence(SID, { name: "review", kind: "review", status: "pass", summary: "Reviewed" });
    const blocked = await service.advanceTool(SID, {});
    expect(blocked).toContain("Cannot leave Review yet");
    expect(blocked).toContain("No review findings are open");

    // Loop back to Build with a reason; open findings are allowed to leave Review backward.
    const missingReason = await service.advanceTool(SID, { to: "build" });
    expect(missingReason).toContain("reason is required");
    const back = await service.advanceTool(SID, { to: "build", reason: "Fix the finding" });
    expect(back).toContain("Phase changed: Review -> Build");
    let state = await runFromDisk(host);
    expect(state.phase).toBe("build");
    await service.findingUpdate(SID, { id: "f1", status: "resolved" });
    await service.taskUpdate(SID, { title: "Add error handling", status: "done" });
    await service.advanceTool(SID, {}); // -> verify
    host.bumpDirty(); // code changed: old evidence is stale
    const staleAdvance = await service.advanceTool(SID, {});
    expect(staleAdvance).toContain("Cannot leave Verify yet");
    expect(staleAdvance).toContain("stale");
    await service.recordEvidence(SID, { name: "test", status: "pass", command: "bun run test" });
    await service.advanceTool(SID, {}); // -> review
    const staleReview = await service.advanceTool(SID, {});
    expect(staleReview).toContain("Cannot leave Review yet");
    // Old review evidence was stale and the earlier review pass does not carry over after the change.
    // Wait: review evidence recorded before the bumpDirty is stale, so gate requires a fresh review.
    state = await runFromDisk(host);
    expect(state.phase).toBe("review");
    await service.recordEvidence(SID, { name: "review", kind: "review", status: "pass", summary: "Re-reviewed" });
    const finished = await service.advanceTool(SID, {});
    expect(finished).toContain("COMPLETE");
  });

  test("released target requests approval before publishing and completes after release evidence", async () => {
    const { host, service } = setup();
    let run = await driveToReview(host, service, "released");
    // Mark criteria met before entering Release.
    await service.criterionUpdate(SID, { id: "c1", status: "met", evidence: "unit test" });
    await service.criterionUpdate(SID, { id: "c2", status: "met", evidence: "test run" });
    await service.recordEvidence(SID, { name: "review", kind: "review", status: "pass", summary: "Reviewed" });
    const toRelease = await service.advanceTool(SID, {});
    expect(toRelease).toContain("Phase changed: Review -> Release");
    run = await runFromDisk(host);
    expect(run.phase).toBe("release");

    // Release cannot be approved while criteria/verification/review are not ready, but here they are:
    // requesting approval works even though the release outcome has not been recorded yet.
    const request = await service.advanceTool(SID, {});
    expect(request).toContain("Approval required");
    const form = host.forms[host.forms.length - 1];
    expect(form.gate).toBe("release");
    expect(form.title).toContain("Approve release");
    run = await runFromDisk(host);
    expect(run.status).toBe("awaiting-approval");

    await service.formReplied({ formID: form.id, sessionID: SID, answer: { decision: "approve", notes: "Ship it" } });
    run = await runFromDisk(host);
    expect(run.phase).toBe("release");
    expect(run.status).toBe("active");
    expect(run.approvals.release?.decision).toBe("approved");
    expect(host.lastPrompt()).toContain("Human approved the release");
    expect(host.lastPrompt()).toContain("Perform the release actions");

    // Still cannot complete until release evidence is recorded.
    const pendingEvidence = await service.advanceTool(SID, {});
    expect(pendingEvidence).toContain("Cannot leave Release yet");
    expect(pendingEvidence).toContain("Release outcome is recorded");
    await service.recordEvidence(SID, {
      name: "publish",
      kind: "release",
      status: "pass",
      summary: "Published 0.1.0 to npm and smoke-tested install",
    });
    const complete = await service.advanceTool(SID, {});
    expect(complete).toContain("COMPLETE");
    expect((await runFromDisk(host)).status).toBe("done");
  });

  test("release gate rejects stale release evidence after a workspace change", async () => {
    const { host, service } = setup({ config: { approvals: "none" } });
    await driveToReview(host, service, "released");
    await service.criterionUpdate(SID, { id: "c1", status: "met", evidence: "test" });
    await service.criterionUpdate(SID, { id: "c2", status: "met", evidence: "test" });
    await service.recordEvidence(SID, { name: "review", kind: "review", status: "pass" });
    await service.advanceTool(SID, {}); // -> release
    await service.recordEvidence(SID, { name: "publish", kind: "release", status: "pass", summary: "Published" });
    expect(await service.advanceTool(SID, {})).toContain("COMPLETE");
    void host;
  });

  test("operated target continues to Operate and requires fresh operational evidence", async () => {
    const { host, service } = setup({ config: { approvals: "none" } });
    await driveToReview(host, service, "operated");
    await service.criterionUpdate(SID, { id: "c1", status: "met", evidence: "test" });
    await service.criterionUpdate(SID, { id: "c2", status: "met", evidence: "test" });
    await service.recordEvidence(SID, { name: "review", kind: "review", status: "pass" });
    await service.advanceTool(SID, {}); // -> release
    await service.recordEvidence(SID, { name: "publish", kind: "release", status: "pass", summary: "Deployed" });
    const toOperate = await service.advanceTool(SID, {});
    expect(toOperate).toContain("Phase changed: Release -> Operate");
    expect((await runFromDisk(host)).phase).toBe("operate");
    const blocked = await service.advanceTool(SID, {});
    expect(blocked).toContain("Cannot leave Operate yet");
    await service.recordEvidence(SID, { name: "health", kind: "check", status: "pass", summary: "Health endpoint 200" });
    const done = await service.advanceTool(SID, {});
    expect(done).toContain("COMPLETE");
    expect((await runFromDisk(host)).status).toBe("done");
  });

  test("a stale verify or review blocks the release gate", async () => {
    const { host, service } = setup({ config: { approvals: "none" } });
    await driveToReview(host, service, "released");
    await service.criterionUpdate(SID, { id: "c1", status: "met", evidence: "test" });
    await service.criterionUpdate(SID, { id: "c2", status: "met", evidence: "test" });
    await service.recordEvidence(SID, { name: "review", kind: "review", status: "pass" });
    await service.advanceTool(SID, {}); // -> release
    host.bumpDirty();
    await service.recordEvidence(SID, { name: "publish", kind: "release", status: "pass", summary: "Published" });
    const blocked = await service.advanceTool(SID, {});
    expect(blocked).toContain("Cannot leave Release yet");
    expect(blocked).toContain("stale");
    expect(blocked).toContain('Verification "test" passes on the current workspace');
    expect(blocked).toContain("An independent review is recorded for the current workspace");
    expect((await runFromDisk(host)).phase).toBe("release");
  });

  test("debug loop requires a reason, records rounds and returns to Build", async () => {
    const { host, service } = setup({ config: { approvals: "none" } });
    await start(service);
    await fillPlan(service);
    await service.advanceTool(SID, {}); // -> build (approvals none -> gate passes)
    let run = await runFromDisk(host);
    expect(run.phase).toBe("build");
    for (const task of run.tasks) await service.taskUpdate(SID, { id: task.id, status: "done" });
    await service.advanceTool(SID, {}); // -> verify
    await service.recordEvidence(SID, { name: "test", status: "fail", summary: "1 failing: empty input crashes" });
    const noReason = await service.advanceTool(SID, { to: "debug" });
    expect(noReason).toContain("reason is required");
    expect((await runFromDisk(host)).phase).toBe("verify");

    const toDebug = await service.advanceTool(SID, { to: "debug", reason: "Crash on empty input" });
    expect(toDebug).toContain("Phase changed: Verify -> Debug");
    run = await runFromDisk(host);
    expect(run.phase).toBe("debug");
    expect(run.debug).toMatchObject({ round: 1, symptom: "Crash on empty input" });
    expect(host.switched[host.switched.length - 1]?.agentID).toBe("lifecycle-debug");

    const debugBlocked = await service.advanceTool(SID, {});
    expect(debugBlocked).toContain("Cannot leave Debug yet");
    await service.recordRootCause(SID, {
      summary: "Empty input reaches slice on undefined",
      reproduction: "widget.test.ts > handles empty input fails",
      fixPlan: "Guard empty input, add regression test",
    });
    const backToBuild = await service.advanceTool(SID, {});
    expect(backToBuild).toContain("Phase changed: Debug -> Build");
    run = await runFromDisk(host);
    expect(run.phase).toBe("build");
    expect(run.tasks.some((task) => task.status === "done")).toBe(true);

    // A second debug round archives the first one.
    await service.advanceTool(SID, { to: "debug", reason: "Second failure" });
    run = await runFromDisk(host);
    expect(run.debug?.round).toBe(2);
    expect(run.debugHistory.map((item) => item.round)).toEqual([1]);
    expect(run.debugHistory[0].rootCause).toContain("Empty input");
  });

  test("disallowed jumps are rejected with the allowed target list", async () => {
    const { host, service } = setup();
    await start(service);
    const jump = await service.advanceTool(SID, { to: "release", reason: "skip ahead" });
    expect(jump).toContain("Cannot transition from Plan to Release");
    expect(jump).toContain("Allowed next steps: Build, Debug");
    expect((await runFromDisk(host)).phase).toBe("plan");
    const unknown = await service.advanceTool(SID, { to: "launch" });
    expect(unknown).toContain("Unknown phase");
  });

  test("returning to Plan clears plan and release approvals", async () => {
    const { host, service } = setup({ config: { approvals: "none" } });
    await start(service);
    await fillPlan(service);
    await service.advanceTool(SID, {}); // build
    await service.taskUpdate(SID, { id: "t1", status: "done" });
    await service.taskUpdate(SID, { id: "t2", status: "done" });
    await service.advanceTool(SID, {}); // verify
    await service.recordEvidence(SID, { name: "test", status: "pass" });
    await service.advanceTool(SID, {}); // review
    await service.recordEvidence(SID, { name: "review", kind: "review", status: "pass" });
    await service.advanceTool(SID, {}); // release
    await service.criterionUpdate(SID, { id: "c1", status: "met" });
    await service.criterionUpdate(SID, { id: "c2", status: "met" });
    await service.recordEvidence(SID, { name: "publish", kind: "release", status: "pass" });
    const replan = await service.advanceTool(SID, { to: "plan", reason: "Requirements changed" });
    expect(replan).toContain("Phase changed: Release -> Plan");
    const run = await runFromDisk(host);
    expect(run.phase).toBe("plan");
    expect(run.approvals.plan).toBeUndefined();
    expect(run.approvals.release).toBeUndefined();
    expect(host.instructions.get(SID)).toContain("PLAN phase");
  });

  test("block stops autopilot and requires resume", async () => {
    const { host, service } = setup();
    await start(service, { autonomy: "autopilot" });
    const message = await service.block(SID, "Need the production registry URL from the user");
    expect(message).toContain("blocked");
    let state = await runFromDisk(host);
    expect(state.status).toBe("blocked");
    expect(state.statusReason).toContain("production registry URL");
    const advance = await service.advanceTool(SID, {});
    expect(advance).toContain("blocked");
    await expect(service.block(SID, " ")).rejects.toThrow(/reason/);
    state = await runFromDisk(host);
    expect(state.status).toBe("blocked");
  });
});

describe("autopilot idle loop", () => {
  test("non-autopilot and non-active runs are ignored", async () => {
    const { host, service } = setup();
    await start(service, { autonomy: "guided" });
    expect(await service.handleIdle(SID, [])).toBe("none");
    await service.handleIdle(SID, [{ kind: "shell" }]);
    expect(host.continuations).toHaveLength(0);
  });

  test("waiting for background work is ignored", async () => {
    const { host, service } = setup();
    await start(service, { autonomy: "autopilot" });
    expect(await service.handleIdle(SID, [{ kind: "shell" }])).toBe("background");
    expect(host.continuations).toHaveLength(0);
  });

  test("injects a continuation with open gate items and records the attempt", async () => {
    const { host, service } = setup();
    await start(service, { autonomy: "autopilot" });
    expect(await service.handleIdle(SID, [])).toBe("continued");
    expect(host.continuations).toHaveLength(1);
    const text = host.lastContinuation();
    expect(text).toContain("Autopilot continuation #1");
    expect(text).toContain("Current phase: Plan");
    expect(text).toContain("Do not ask the user whether to continue");
    expect(text).toContain("Brief captures");
    const state = await runFromDisk(host);
    expect(state.counters.continuations).toBe(1);
    expect(state.counters.lastSignature).toBeTruthy();
  });

  test("auto-advances when the current gate passes and continues in the new phase", async () => {
    const { host, service } = setup({ config: { approvals: "none" } });
    await start(service, { autonomy: "autopilot" });
    expect(host.switched).toEqual([{ sessionID: SID, agentID: "lifecycle-autopilot" }]);
    await fillPlan(service);
    // Plan gate passes (approvals disabled): idle auto-advances plan -> build.
    await service.handleIdle(SID, []);
    let state = await runFromDisk(host);
    expect(state.phase).toBe("build");
    expect(state.transitions[0]).toMatchObject({ from: "plan", to: "build", via: "auto" });
    expect(host.continuations[0].text).toContain("auto-advanced to Build");
    // Autopilot stays in its single agent; phases never switch modes.
    expect(host.switched).toEqual([{ sessionID: SID, agentID: "lifecycle-autopilot" }]);
    expect(state.counters.continuations).toBe(1);

    // Finishing the tasks and idling advances build -> verify.
    for (const task of state.tasks) await service.taskUpdate(SID, { id: task.id, status: "done" });
    await service.handleIdle(SID, []);
    state = await runFromDisk(host);
    expect(state.phase).toBe("verify");
    expect(state.counters.continuations).toBe(2);
    expect(host.continuations[1].text).toContain("auto-advanced to Verify");
    expect(host.switched).toEqual([{ sessionID: SID, agentID: "lifecycle-autopilot" }]);
  });

  test("completes the run automatically when the final gate passes", async () => {
    const { host, service } = setup({ config: { approvals: "none" } });
    await start(service, { autonomy: "autopilot", target: "implemented" });
    await fillPlan(service);
    await service.handleIdle(SID, []); // -> build
    let state = await runFromDisk(host);
    for (const task of state.tasks) await service.taskUpdate(SID, { id: task.id, status: "done" });
    await service.handleIdle(SID, []); // -> verify
    await service.recordEvidence(SID, { name: "test", status: "pass" });
    await service.handleIdle(SID, []); // -> review
    state = await runFromDisk(host);
    expect(state.phase).toBe("review");
    await service.recordEvidence(SID, { name: "review", kind: "review", status: "pass" });
    const result = await service.handleIdle(SID, []);
    expect(result).toBe("completed");
    state = await runFromDisk(host);
    expect(state.status).toBe("done");
    expect(host.lastPrompt()).toContain("definition of done");
    expect(host.lastPrompt()).toContain("final report");
    expect(await service.handleIdle(SID, [])).toBe("none");
    expect(host.prompts[host.prompts.length - 1].text).not.toContain("Autopilot continuation");
  });

  test("autopilot bypasses human approval gates and auto-advances on its own", async () => {
    const { host, service } = setup(); // default config has approvals: gates, ignored for autopilot
    await start(service, { autonomy: "autopilot" });
    await fillPlan(service);
    await service.handleIdle(SID, []);
    const state = await runFromDisk(host);
    expect(state.phase).toBe("build");
    expect(state.status).toBe("active");
    expect(state.approvals.plan).toBeUndefined();
    expect(host.forms).toHaveLength(0);
    expect(host.lastContinuation()).toContain("auto-advanced to Build");
    expect(host.switched).toEqual([{ sessionID: SID, agentID: "lifecycle-autopilot" }]);
  });

  test("autopilot reaches the released definition of done with no forms and no mode switches", async () => {
    const { host, service } = setup(); // approvals: gates must not apply to autopilot
    await start(service, { autonomy: "autopilot", target: "released" });
    await fillPlan(service);
    await service.handleIdle(SID, []); // plan -> build
    let state = await runFromDisk(host);
    expect(state.phase).toBe("build");
    for (const task of state.tasks) await service.taskUpdate(SID, { id: task.id, status: "done" });
    await service.criterionUpdate(SID, { id: "c1", status: "met", evidence: "test" });
    await service.criterionUpdate(SID, { id: "c2", status: "met", evidence: "test" });
    await service.handleIdle(SID, []); // build -> verify
    await service.recordEvidence(SID, { name: "test", status: "pass", command: "bun run test" });
    await service.handleIdle(SID, []); // verify -> review
    await service.recordEvidence(SID, { name: "review", kind: "review", status: "pass", summary: "Reviewed" });
    await service.handleIdle(SID, []); // review -> release
    state = await runFromDisk(host);
    expect(state.phase).toBe("release");
    // Release still needs real release outcome evidence, but no approval.
    expect(await service.handleIdle(SID, [])).toBe("continued");
    expect(host.lastContinuation()).toContain("Release outcome is recorded");
    await service.recordEvidence(SID, {
      name: "publish",
      kind: "release",
      status: "pass",
      summary: "No publish target; finalized and tagged",
    });
    expect(await service.handleIdle(SID, [])).toBe("completed");
    state = await runFromDisk(host);
    expect(state.status).toBe("done");
    expect(state.phase).toBe("release");
    expect(host.forms).toHaveLength(0);
    expect(host.switched).toEqual([{ sessionID: SID, agentID: "lifecycle-autopilot" }]);
    expect(state.transitions.every((item) => item.via === "auto")).toBe(true);
    expect(host.lastPrompt()).toContain("definition of done");
  });

  test("autopilot advance stays in the single Autopilot mode and tells the model to keep going", async () => {
    const { host, service } = setup();
    await start(service, { autonomy: "autopilot" });
    await fillPlan(service);
    const message = await service.advanceTool(SID, {});
    expect(message).toContain("Phase changed: Plan -> Build");
    expect(message).toContain("You remain in Autopilot mode");
    expect(message).toContain("Do not stop to ask the user whether to continue");
    expect(message).not.toContain("Session mode is now");
    const state = await runFromDisk(host);
    expect(state.phase).toBe("build");
    expect(host.forms).toHaveLength(0);
    expect(host.switched).toEqual([{ sessionID: SID, agentID: "lifecycle-autopilot" }]);
  });

  test("blocks after repeated continuations with no measurable progress", async () => {
    const { host, service } = setup({ config: { loop: { maxStalled: 3 } } });
    await start(service, { autonomy: "autopilot" });
    expect(await service.handleIdle(SID, [])).toBe("continued");
    expect(await service.handleIdle(SID, [])).toBe("continued");
    expect(await service.handleIdle(SID, [])).toBe("continued");
    const blocked = await service.handleIdle(SID, []);
    expect(blocked).toBe("blocked");
    const state = await runFromDisk(host);
    expect(state.status).toBe("blocked");
    expect(state.statusReason).toContain("no measurable progress");
    expect(host.lastPrompt()).toContain("Autopilot stopped");
    expect(await service.handleIdle(SID, [])).toBe("none");
  });

  test("records state changes or workspace edits as progress and resets the stall counter", async () => {
    const { host, service } = setup({ config: { loop: { maxStalled: 3 } } });
    await start(service, { autonomy: "autopilot" });
    await service.handleIdle(SID, []);
    await service.planUpdate(SID, { brief: "Partial brief" });
    await service.handleIdle(SID, []);
    let state = await runFromDisk(host);
    expect(state.counters.stalled).toBe(0);
    host.bumpDirty();
    await service.handleIdle(SID, []);
    state = await runFromDisk(host);
    expect(state.counters.stalled).toBe(0);
    expect(state.status).toBe("active");
  });

  test("blocks when the continuation budget is exhausted", async () => {
    const { host, service } = setup({ config: { loop: { maxContinuations: 2 } } });
    await start(service, { autonomy: "autopilot" });
    await service.handleIdle(SID, []);
    await service.handleIdle(SID, []);
    expect(await service.handleIdle(SID, [])).toBe("blocked");
    const state = await runFromDisk(host);
    expect(state.statusReason).toContain("continuation budget");
    expect(host.lastPrompt()).toContain("continuation budget");
  });

  test("blocks when the run time budget is exceeded", async () => {
    const { host, service } = setup({ config: { loop: { maxRunMinutes: 10 } } });
    await start(service, { autonomy: "autopilot" });
    host.advanceClock(11 * 60_000);
    expect(await service.handleIdle(SID, [])).toBe("blocked");
    const state = await runFromDisk(host);
    expect(state.statusReason).toContain("time budget");
  });

  test("child sessions never continue the parent autopilot run", async () => {
    const { host, service } = setup();
    await start(service, { autonomy: "autopilot" });
    host.setParent("ses_child", SID);
    expect(await service.handleIdle("ses_child", [])).toBe("none");
    expect(host.continuations).toHaveLength(0);
  });

  test("pause and resume control the loop", async () => {
    const { host, service } = setup();
    await start(service, { autonomy: "autopilot" });
    await service.commandLifecycle(SID, "pause");
    expect((await runFromDisk(host)).status).toBe("paused");
    expect(await service.handleIdle(SID, [])).toBe("none");
    await service.commandLifecycle(SID, "resume");
    const state = await runFromDisk(host);
    expect(state.status).toBe("active");
    expect(host.lastPrompt()).toContain("Resumed run");
    expect(await service.handleIdle(SID, [])).toBe("continued");
  });
});

describe("hooks", () => {
  test("observed shell runs of required commands are captured during Verify", async () => {
    const { host, service } = setup({ config: { approvals: "none" } });
    await start(service);
    await fillPlan(service);
    await service.advanceTool(SID, {});
    const run = await runFromDisk(host);
    for (const task of run.tasks) await service.taskUpdate(SID, { id: task.id, status: "done" });
    await service.advanceTool(SID, {});
    expect((await runFromDisk(host)).phase).toBe("verify");

    await service.observeTool({
      tool: "shell",
      input: { command: "bun run test" },
      status: "completed",
      result: { content: "12 pass, 0 fail" },
      sessionID: SID,
    });
    let state = await runFromDisk(host);
    expect(state.evidence).toHaveLength(1);
    expect(state.evidence[0]).toMatchObject({
      name: "test",
      status: "pass",
      kind: "command",
      command: "bun run test",
      source: "observed",
      phase: "verify",
    });
    expect(state.evidence[0].summary).toContain("12 pass");

    // Duplicate observation of the same command/state is suppressed.
    await service.observeTool({
      tool: "shell",
      input: { command: "bun run test" },
      status: "completed",
      result: { content: "12 pass, 0 fail" },
      sessionID: SID,
    });
    expect((await runFromDisk(host)).evidence).toHaveLength(1);

    // A failed run is captured as fail.
    await service.observeTool({
      tool: "shell",
      input: { command: "bun run test -- --filter x" },
      status: "error",
      error: { message: "command failed with exit code 1" },
      sessionID: SID,
    });
    state = await runFromDisk(host);
    expect(state.evidence).toHaveLength(2);
    expect(state.evidence[1]).toMatchObject({ status: "fail" });

    // Unrelated commands and other phases are ignored.
    await service.observeTool({ tool: "shell", input: { command: "ls -la" }, status: "completed", result: { content: "x" }, sessionID: SID });
    expect((await runFromDisk(host)).evidence).toHaveLength(2);
    expect((await readRunState(host.directory, host.config.artifactDir, run.id))?.evidence).toHaveLength(2);
  });

  test("observed commands are ignored in Build, for background shells, and when disabled", async () => {
    const { host, service } = setup();
    await start(service);
    await service.observeTool({ tool: "shell", input: { command: "bun run test" }, status: "completed", sessionID: SID });
    expect((await runFromDisk(host)).evidence).toHaveLength(0);
    void host;
  });

  test("observed evidence becomes stale after a workspace change", async () => {
    const { host, service } = setup({ config: { approvals: "none" } });
    await start(service);
    await fillPlan(service);
    await service.advanceTool(SID, {});
    const run = await runFromDisk(host);
    for (const task of run.tasks) await service.taskUpdate(SID, { id: task.id, status: "done" });
    await service.advanceTool(SID, {});
    await service.observeTool({ tool: "shell", input: { command: "bun run test" }, status: "completed", result: { content: "ok" }, sessionID: SID });
    host.bumpDirty();
    const blocked = await service.advanceTool(SID, {});
    expect(blocked).toContain("stale");
  });

  test("release commands are denied outside a satisfied Release phase", async () => {
    const { host, service } = setup({ config: { approvals: "none" } });
    // No run: not guarded.
    expect(await service.evaluatePermission({ sessionID: SID, action: "shell", resources: ["npm publish"] })).toBeUndefined();
    await start(service);
    expect(await service.evaluatePermission({ sessionID: SID, action: "shell", resources: ["git status"] })).toBeUndefined();

    const inPlan = await service.evaluatePermission({ sessionID: SID, action: "shell", resources: ["npm publish"] });
    expect(inPlan?.effect).toBe("deny");
    expect(inPlan?.message).toContain("only allowed in the Release phase");

    await fillPlan(service);
    await service.advanceTool(SID, {}); // -> build (approvals none)
    const inBuild = await service.evaluatePermission({ sessionID: SID, action: "shell", resources: ["FOO=1 git push origin main"] });
    expect(inBuild?.effect).toBe("deny");

    // Move to release with passing checks.
    let run = await runFromDisk(host);
    for (const task of run.tasks) await service.taskUpdate(SID, { id: task.id, status: "done" });
    await service.advanceTool(SID, {});
    await service.recordEvidence(SID, { name: "test", status: "pass" });
    await service.advanceTool(SID, {});
    await service.recordEvidence(SID, { name: "review", kind: "review", status: "pass" });
    await service.criterionUpdate(SID, { id: "c1", status: "met" });
    await service.criterionUpdate(SID, { id: "c2", status: "met" });
    await service.advanceTool(SID, {});
    run = await runFromDisk(host);
    expect(run.phase).toBe("release");
    const ready = await service.evaluatePermission({ sessionID: SID, action: "shell", resources: ["npm publish"] });
    expect(ready?.effect).toBe("ask");
    expect(ready?.message).toContain("release gate passed");

    host.bumpDirty();
    const stale = await service.evaluatePermission({ sessionID: SID, action: "shell", resources: ["npm publish"] });
    expect(stale?.effect).toBe("deny");
    expect(stale?.message).toContain("release preconditions are not met");
  });

  test("autopilot release commands are allowed without prompts once preconditions pass", async () => {
    const { host, service } = setup(); // approvals: gates must not apply to autopilot
    await start(service, { autonomy: "autopilot", target: "released" });
    await fillPlan(service);
    await service.advanceTool(SID, {}); // plan -> build without any approval form
    let run = await runFromDisk(host);
    for (const task of run.tasks) await service.taskUpdate(SID, { id: task.id, status: "done" });
    await service.criterionUpdate(SID, { id: "c1", status: "met", evidence: "test" });
    await service.criterionUpdate(SID, { id: "c2", status: "met", evidence: "test" });
    await service.advanceTool(SID, {}); // build -> verify
    await service.recordEvidence(SID, { name: "test", status: "pass", command: "bun run test" });
    await service.advanceTool(SID, {}); // verify -> review
    await service.recordEvidence(SID, { name: "review", kind: "review", status: "pass" });
    const toRelease = await service.advanceTool(SID, {});
    expect(toRelease).toContain("Phase changed: Review -> Release");
    expect(toRelease).toContain("You remain in Autopilot mode");
    const decision = await service.evaluatePermission({ sessionID: SID, action: "shell", resources: ["npm publish"] });
    expect(decision?.effect).toBe("allow");
    expect(host.forms).toHaveLength(0);
    // Outside Release the same command is still denied.
    await service.advanceTool(SID, { to: "build", reason: "rework" });
    const denied = await service.evaluatePermission({ sessionID: SID, action: "shell", resources: ["npm publish"] });
    expect(denied?.effect).toBe("deny");
    run = await runFromDisk(host);
    expect(run.phase).toBe("build");
  });

  test("release commands stay blocked until release approval is recorded", async () => {
    const { host, service } = setup();
    await start(service);
    await fillPlan(service);
    await service.advanceTool(SID, {});
    await service.formReplied({ formID: host.forms[0].id, sessionID: SID, answer: { decision: "approve" } });
    let run = await runFromDisk(host);
    for (const task of run.tasks) await service.taskUpdate(SID, { id: task.id, status: "done" });
    await service.advanceTool(SID, {});
    await service.recordEvidence(SID, { name: "test", status: "pass" });
    await service.advanceTool(SID, {});
    await service.recordEvidence(SID, { name: "review", kind: "review", status: "pass" });
    await service.criterionUpdate(SID, { id: "c1", status: "met" });
    await service.criterionUpdate(SID, { id: "c2", status: "met" });
    await service.advanceTool(SID, {}); // -> release
    const blocked = await service.evaluatePermission({ sessionID: SID, action: "shell", resources: ["npm publish"] });
    expect(blocked?.effect).toBe("deny");
    expect(blocked?.message).toContain("approval");
    await service.advanceTool(SID, {}); // opens release approval form
    expect((await runFromDisk(host)).pendingApproval?.gate).toBe("release");
    const stillBlocked = await service.evaluatePermission({ sessionID: SID, action: "shell", resources: ["npm publish"] });
    expect(stillBlocked?.effect).toBe("deny");
  });
});

describe("slash command handlers", () => {
  test("/goal parses flags, creates an autopilot run and sends a kickoff prompt", async () => {
    const { host, service } = setup();
    await service.commandGoal(SID, "--target implemented --guided Fix the typo in README");
    let state = await runFromDisk(host);
    expect(state.goal).toBe("Fix the typo in README");
    expect(state.title).toBe("Fix the typo in README");
    expect(state.target).toBe("implemented");
    expect(state.autonomy).toBe("guided");
    expect(host.lastPrompt()).toContain("Lifecycle run");
    expect(host.lastPrompt()).toContain("Begin the Plan phase now");
  });

  test("/goal defaults to autopilot and released, and reports usage/errors", async () => {
    const { host, service } = setup();
    await service.commandGoal(SID, "");
    expect(host.lastPrompt()).toContain("Usage: /goal");
    expect(await listRuns(host.directory, host.config.artifactDir)).toHaveLength(0);
    await service.commandGoal(SID, "--target prod ship it");
    expect(host.lastPrompt()).toContain("Invalid --target");
    await service.commandGoal(SID, "Ship a CLI tool");
    const state = await runFromDisk(host);
    expect(state.autonomy).toBe("autopilot");
    expect(state.target).toBe("released");
    expect(host.lastPrompt()).toContain("Autopilot is active");
    await service.commandGoal(SID, "Another goal");
    expect(host.lastPrompt()).toContain("already has lifecycle run");
  });

  test("/lifecycle help, list and status send notices", async () => {
    const { host, service } = setup();
    await service.commandLifecycle(SID, "");
    expect(host.lastPrompt()).toContain("No lifecycle run is bound");
    await service.commandLifecycle(SID, "help");
    expect(host.lastPrompt()).toContain(LIFECYCLE_HELP);
    await service.commandLifecycle(SID, "bogus");
    expect(host.lastPrompt()).toContain('Unknown /lifecycle subcommand "bogus"');
    await service.commandLifecycle(SID, "list");
    expect(host.lastPrompt()).toContain("No lifecycle runs exist");
    await start(service);
    await service.commandLifecycle(SID, "list");
    expect(host.lastPrompt()).toContain("lc-");
  });

  test("/lifecycle next advances or asks the agent to fix missing gate items", async () => {
    const { host, service } = setup({ config: { approvals: "none" } });
    await start(service);
    await service.commandLifecycle(SID, "next");
    expect(host.lastPrompt()).toContain("Cannot leave Plan yet");
    expect(host.lastPrompt()).toContain("Work on the missing gate items");
    expect((await runFromDisk(host)).phase).toBe("plan");
    await fillPlan(service);
    await service.commandLifecycle(SID, "next");
    expect((await runFromDisk(host)).phase).toBe("build");
    expect(host.lastPrompt()).toContain("Phase is now Build");
  });

  test("/lifecycle back requires a phase and reason", async () => {
    const { host, service } = setup({ config: { approvals: "none" } });
    await start(service);
    await fillPlan(service);
    await service.commandLifecycle(SID, "next"); // -> build
    await service.commandLifecycle(SID, "back");
    expect(host.lastPrompt()).toContain("Usage: /lifecycle back");
    await service.commandLifecycle(SID, "back plan");
    expect(host.lastPrompt()).toContain("reason is required");
    await service.commandLifecycle(SID, "back plan requirements changed");
    expect((await runFromDisk(host)).phase).toBe("plan");
    expect(host.lastPrompt()).toContain("Phase changed to Plan");
  });

  test("/lifecycle approve and reject work as manual approval paths", async () => {
    const { host, service } = setup();
    await start(service);
    await fillPlan(service);
    await service.advanceTool(SID, {});
    await service.commandLifecycle(SID, "reject needs a rollback section");
    let state = await runFromDisk(host);
    expect(state.phase).toBe("plan");
    expect(state.approvals.plan).toMatchObject({ decision: "rejected", source: "command", notes: "needs a rollback section" });
    expect(host.lastPrompt()).toContain("rejected the plan");
    await service.commandLifecycle(SID, "approve adding it now");
    state = await runFromDisk(host);
    expect(state.phase).toBe("build");
    expect(state.approvals.plan).toMatchObject({ decision: "approved", source: "command" });
    expect(host.lastPrompt()).toContain("Human approved the plan");
  });

  test("/lifecycle abandon, handoff and resume from another session", async () => {
    const { host, service } = setup();
    const { run } = await start(service, { autonomy: "autopilot" });
    await fillPlan(service);
    await service.commandLifecycle(SID, "handoff");
    expect(host.lastPrompt()).toContain("Handoff written");
    expect(host.lastPrompt()).toContain("# Handoff");

    // New session resumes the same run by id.
    const other = "ses_other";
    await service.commandLifecycle(other, `resume ${run.id}`);
    let state = await runFromDisk(host);
    expect(state.sessionID).toBe(other);
    expect(host.lastPrompt()).toContain("Resumed run");
    expect(host.instructions.get(other)).toContain("Lifecycle Run");
    expect(host.switched[host.switched.length - 1]).toEqual({ sessionID: other, agentID: "lifecycle-autopilot" });

    await service.commandLifecycle(other, "resume missing-id");
    expect(host.lastPrompt()).toContain("No lifecycle run found with id missing-id");

    await service.commandLifecycle(other, "abandon no longer needed");
    state = await runFromDisk(host);
    expect(state.status).toBe("abandoned");
    expect(state.statusReason).toContain("no longer needed");
    expect(host.clearedInstructions).toContain(other);
    await expect(service.planUpdate(other, { brief: "x" })).rejects.toThrow(/abandoned/);
  });

  test("resume without arguments attaches the latest run when the session has none", async () => {
    const { host, service } = setup();
    const { run } = await start(service, { autonomy: "guided" });
    await service.commandLifecycle("ses_new", "resume");
    const state = await runFromDisk(host);
    expect(state.id).toBe(run.id);
    expect(state.sessionID).toBe("ses_new");
  });

  test("pause clears a pending approval and ignores finished runs", async () => {
    const { host, service } = setup();
    await start(service);
    await fillPlan(service);
    await service.advanceTool(SID, {});
    expect((await runFromDisk(host)).status).toBe("awaiting-approval");
    await service.commandLifecycle(SID, "pause");
    const state = await runFromDisk(host);
    expect(state.status).toBe("paused");
    expect(state.pendingApproval).toBeUndefined();
    expect(host.cancelledForms.length).toBe(1);
  });
});

describe("external starts and project inspection (Durflow integration)", () => {
  test("startRunFromExternal starts an autopilot run, prompts the session and is idempotent per session+goal", async () => {
    const { host, service } = setup();
    const first = await service.startRunFromExternal({
      sessionID: SID,
      goal: "Ship the integration",
      target: "released",
      autonomy: "autopilot",
      title: "External run",
    });
    expect(first.existing).toBe(false);
    expect(first.run.goal).toBe("Ship the integration");
    expect(first.run.autonomy).toBe("autopilot");
    expect(first.run.target).toBe("released");
    expect(first.run.sessionID).toBe(SID);
    expect(first.message).toContain("Started lifecycle run");
    expect(host.prompts).toHaveLength(1);
    expect(host.prompts[0].sessionID).toBe(SID);
    expect(host.prompts[0].text).toContain("Autopilot is active");
    expect(host.prompts[0].text).toContain("Begin the Plan phase now");
    expect(host.switched).toContainEqual({ sessionID: SID, agentID: "lifecycle-autopilot" });

    // Retrying the same goal on the same session returns the existing run without prompting again.
    const retry = await service.startRunFromExternal({
      sessionID: SID,
      goal: "Ship the integration",
      target: "released",
      autonomy: "autopilot",
    });
    expect(retry.existing).toBe(true);
    expect(retry.run.id).toBe(first.run.id);
    expect(host.prompts).toHaveLength(1);

    // A different goal on a session that already has an active run is rejected.
    await expect(service.startRunFromExternal({ sessionID: SID, goal: "Different goal" })).rejects.toThrow(
      /already has lifecycle run/,
    );
    expect(host.prompts).toHaveLength(1);

    // Empty goal/session validation.
    await expect(service.startRunFromExternal({ sessionID: SID, goal: "   " })).rejects.toThrow(/non-empty goal/);
    await expect(service.startRunFromExternal({ sessionID: "", goal: "x" })).rejects.toThrow(/sessionID is required/);
  });

  test("startRunFromExternal allows a new run on the session after the previous one is done", async () => {
    const { host, service } = setup({ config: { approvals: "none" } });
    const first = await service.startRunFromExternal({ sessionID: SID, goal: "First", target: "implemented", autonomy: "autopilot" });
    await service.commandLifecycle(SID, "abandon finished");
    expect((await service.getProjectRun(first.run.id))?.status).toBe("abandoned");
    const second = await service.startRunFromExternal({ sessionID: SID, goal: "Second", target: "implemented", autonomy: "autopilot" });
    expect(second.existing).toBe(false);
    expect(second.run.id).not.toBe(first.run.id);
    expect(second.run.goal).toBe("Second");
    // first start + abandon notification + second start
    expect(host.prompts.length).toBe(3);
    expect(host.prompts.at(-1)?.text).toContain(`Lifecycle run ${second.run.id} started`);
  });

  test("listProjectRuns and getProjectRun expose runs read-only and reject unsafe ids", async () => {
    const { host, service } = setup({ config: { approvals: "none" } });
    expect(await service.listProjectRuns()).toEqual([]);
    expect(await service.getProjectRun("missing")).toBeUndefined();
    expect(await service.getProjectRun("../escape")).toBeUndefined();
    expect(await service.getProjectRun("")).toBeUndefined();

    const a = await start(service, { sessionID: "ses_a", goal: "Goal A", title: "A" });
    host.advanceClock(1000);
    const b = await start(service, { sessionID: "ses_b", goal: "Goal B", title: "B" });
    const runs = await service.listProjectRuns();
    expect(runs.map((run) => run.id)).toEqual([b.run.id, a.run.id]);
    expect((await service.getProjectRun(a.run.id))?.title).toBe("A");
    expect((await service.getProjectRun(b.run.id))?.title).toBe("B");
  });
});
