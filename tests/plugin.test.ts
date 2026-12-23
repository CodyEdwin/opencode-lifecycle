import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import plugin from "../src/plugin.js";
import { readRunState } from "../src/store/run-store.js";
import { makeFakeOpencode, waitFor } from "./fake-opencode.js";

const SID = "ses_root";
const ARTIFACT_DIR = ".opencode/lifecycle";

async function setup(options: Record<string, unknown> = {}, extra: Parameters<typeof makeFakeOpencode>[0] = {}) {
  const fake = makeFakeOpencode({ options, ...extra });
  const cleanup = (await plugin.setup(fake.ctx)) ?? (() => undefined);
  return { fake, cleanup };
}

function statePath(fake: ReturnType<typeof makeFakeOpencode>, runId: string): string {
  return join(fake.directory, ARTIFACT_DIR, "runs", runId, "state.json");
}

function onlyRunId(fake: ReturnType<typeof makeFakeOpencode>): string {
  const runsDir = join(fake.directory, ARTIFACT_DIR, "runs");
  const ids = readdirSync(runsDir);
  expect(ids).toHaveLength(1);
  return ids[0];
}

async function callTool(fake: ReturnType<typeof makeFakeOpencode>, args: Record<string, unknown>, sessionID = SID): Promise<string> {
  const tool = fake.tools.get("lifecycle");
  expect(tool).toBeDefined();
  const result = await tool.execute(args, { sessionID });
  return result.content as string;
}

describe("plugin registration", () => {
  test("registers the lifecycle modes, tool, commands and hooks, and cleans them up", async () => {
    const { fake, cleanup } = await setup();
    const agentIds = Array.from(fake.agents.keys()).sort();
    expect(agentIds).toEqual([
      "lifecycle-autopilot",
      "lifecycle-debug",
      "lifecycle-operate",
      "lifecycle-release",
      "lifecycle-review",
      "lifecycle-verify",
    ]);
    // Built-in Plan and Build are reused untouched.
    expect(fake.agents.has("plan")).toBe(false);
    expect(fake.agents.has("build")).toBe(false);

    const verify = fake.agents.get("lifecycle-verify");
    expect(verify.name).toBe("Verify");
    expect(verify.mode).toBe("all");
    expect(verify.instructions).toContain("VERIFY mode");
    expect(verify.permissions).toContainEqual({ action: "edit", resource: "*", effect: "deny" });
    expect(verify.permissions).toContainEqual({ action: "subagent", resource: "*", effect: "deny" });

    const debug = fake.agents.get("lifecycle-debug");
    expect(debug.name).toBe("Debug");
    expect(debug.instructions).toContain("DEBUG mode");

    const review = fake.agents.get("lifecycle-review");
    expect(review.name).toBe("Review");
    expect(review.permissions).toContainEqual({ action: "edit", resource: "*", effect: "deny" });

    const release = fake.agents.get("lifecycle-release");
    expect(release.name).toBe("Release");
    expect(release.permissions).toContainEqual({ action: "shell", resource: "git push*", effect: "ask" });
    expect(release.permissions).toContainEqual({ action: "shell", resource: "npm publish*", effect: "ask" });

    const operate = fake.agents.get("lifecycle-operate");
    expect(operate.name).toBe("Operate");
    expect(operate.permissions).toContainEqual({ action: "edit", resource: "*", effect: "deny" });

    const autopilot = fake.agents.get("lifecycle-autopilot");
    expect(autopilot.name).toBe("Autopilot");
    expect(autopilot.mode).toBe("primary");
    expect(autopilot.hidden).toBe(false);
    expect(autopilot.instructions).toContain("AUTOPILOT");
    expect(autopilot.instructions).toContain("Never stop to ask");
    expect(autopilot.instructions).toContain("set it and go");
    // Autopilot is fully autonomous: a single allow-all rule, no env-read or release prompts.
    expect(autopilot.permissions).toEqual([{ action: "*", resource: "*", effect: "allow" }]);

    // Guided phase agents keep the default base permissions including env-file protection.
    expect(release.permissions[0]).toEqual({ action: "*", resource: "*", effect: "allow" });
    expect(release.permissions.some((item: any) => item.resource === "*.env" && item.effect === "ask")).toBe(true);

    expect(fake.tools.get("lifecycle").name).toBe("lifecycle");
    expect(fake.tools.get("lifecycle").description).toContain("action=status");
    expect(fake.tools.get("lifecycle").input.required).toEqual(["action"]);
    expect(Array.from(fake.commands.keys()).sort()).toEqual(["goal", "lifecycle"]);
    expect(fake.sessionHooks.has("context")).toBe(true);
    expect(fake.sessionHooks.has("experimental.idle")).toBe(true);
    expect(fake.toolHooks.has("execute.after")).toBe(true);
    expect(fake.permissionHooks.has("evaluate")).toBe(true);
    expect(fake.rpcRegistrations).toHaveLength(1);
    expect(fake.rpcRegistrations[0].definition.id).toBe("opencode-lifecycle");
    expect(Object.keys(fake.rpcRegistrations[0].definition.methods).sort()).toEqual(["get", "list", "start", "status"]);

    await cleanup();
    expect(fake.disposals).toContain("agents");
    expect(fake.disposals).toContain("tool");
    expect(fake.disposals).toContain("commands");
    expect(fake.disposals).toContain("session.hook:context");
    expect(fake.disposals).toContain("session.hook:experimental.idle");
    expect(fake.disposals).toContain("tool.hook:execute.after");
    expect(fake.disposals).toContain("permission.hook:evaluate");
    expect(fake.disposals).toContain("rpc");
    expect(fake.rpcRegistrations).toHaveLength(0);
    expect(fake.agents.size).toBe(0);
    expect(fake.tools.size).toBe(0);
  });

  test("stays usable when agent registration is unavailable", async () => {
    const fake = makeFakeOpencode();
    delete fake.ctx.agent;
    const cleanup = (await plugin.setup(fake.ctx)) ?? (() => undefined);
    expect(fake.tools.has("lifecycle")).toBe(true);
    expect(fake.sessionHooks.has("experimental.idle")).toBe(true);
    await cleanup();
  });

  test("stays usable when cross-plugin RPC is unavailable", async () => {
    const fake = makeFakeOpencode();
    delete fake.ctx.rpc;
    const cleanup = (await plugin.setup(fake.ctx)) ?? (() => undefined);
    expect(fake.tools.has("lifecycle")).toBe(true);
    expect(fake.rpcRegistrations).toHaveLength(0);
    await cleanup();
  });

  test("registers the lifecycle RPC contract and serves list/get/status/start through it", async () => {
    const { fake, cleanup } = await setup({ approvals: "none" });
    try {
      const registration = fake.rpcRegistrations[0];
      expect(registration).toBeDefined();
      expect(registration.definition.methods.start.input.required).toEqual(["sessionID", "goal"]);
      const { handlers } = registration;

      const empty = await handlers.list({});
      expect(empty).toEqual({ runs: [] });

      const started = await handlers.start({ sessionID: SID, goal: "RPC-started autopilot run", target: "implemented", autonomy: "autopilot", title: "RPC Run" });
      expect(started.ok).toBe(true);
      expect(started.existing).toBe(false);
      expect(started.run.goal).toBe("RPC-started autopilot run");
      expect(started.run.autonomy).toBe("autopilot");
      expect(started.run.target).toBe("implemented");
      expect(started.run.sessionID).toBe(SID);
      expect(fake.prompts.at(-1)?.text).toContain(`Lifecycle run ${started.run.id} started (autopilot, target implemented)`);
      expect(fake.prompts.at(-1)?.text).toContain("Autopilot is active");
      expect(fake.switched).toContainEqual({ sessionID: SID, agent: "lifecycle-autopilot" });

      // Idempotent retry: same session + goal returns the existing run.
      const retry = await handlers.start({ sessionID: SID, goal: "RPC-started autopilot run", target: "implemented", autonomy: "autopilot" });
      expect(retry.ok).toBe(true);
      expect(retry.existing).toBe(true);
      expect(retry.run.id).toBe(started.run.id);
      const promptsAfterRetry = fake.prompts.length;

      // Different goal on a session with an active run is rejected cleanly.
      const conflict = await handlers.start({ sessionID: SID, goal: "Another goal" });
      expect(conflict.ok).toBe(false);
      expect(conflict.error).toContain("already has lifecycle run");
      expect(fake.prompts.length).toBe(promptsAfterRetry);

      const listed = await handlers.list({});
      expect(listed.runs).toHaveLength(1);
      expect(listed.runs[0].id).toBe(started.run.id);
      expect((await handlers.list({ status: "done" })).runs).toEqual([]);
      expect((await handlers.list({ status: "active" })).runs).toHaveLength(1);

      const got = await handlers.get({ runId: started.run.id });
      expect(got.found).toBe(true);
      expect(got.run.title).toBe("RPC Run");
      expect(await handlers.get({ runId: "missing" })).toEqual({ found: false });
      expect(await handlers.get({ runId: "../escape" })).toEqual({ found: false });

      const status = await handlers.status({ sessionID: SID });
      expect(status.text).toContain(`${started.run.id} — RPC Run`);
      expect(status.text).toContain("RPC-started autopilot run");

      const invalid = await handlers.start({ sessionID: SID, goal: "   " });
      expect(invalid.ok).toBe(false);
      expect(invalid.error).toContain("non-empty goal");
    } finally {
      await cleanup();
    }
  });
});

describe("lifecycle tool through the OpenCode adapter", () => {
  test("start, plan, status and transitions persist artifacts and update session instructions", async () => {
    const { fake, cleanup } = await setup({ approvals: "none" });
    try {
      const started = await callTool(fake, {
        action: "start",
        goal: "Build a CLI greeting tool",
        target: "implemented",
        autonomy: "guided",
        title: "Greeting CLI",
      });
      expect(started).toContain("Started lifecycle run");
      expect(started).toContain("Greeting CLI");
      const runId = onlyRunId(fake);
      const statePathFile = statePath(fake, runId);
      expect(existsSync(statePathFile)).toBe(true);
      expect(existsSync(join(fake.directory, ARTIFACT_DIR, "runs", runId, "plan.md"))).toBe(true);
      expect(readFileSync(statePathFile, "utf8")).toContain("Build a CLI greeting tool");
      expect(fake.switched[0]).toEqual({ sessionID: SID, agent: "plan" });
      expect(fake.instructions.get(SID)).toContain("PLAN phase");
      expect(fake.instructions.get(SID)).toContain("Build a CLI greeting tool");

      const planned = await callTool(fake, {
        action: "plan",
        brief: "Users want a tiny CLI.",
        summary: "Single file with a test.",
        criteria: ["Prints greeting", "Tests pass"],
        tasks: ["Write greet()", "Add tests"],
      });
      expect(planned).toContain("added criterion c1");
      expect(planned).toContain("added task t1");
      expect(fake.instructions.get(SID)).toContain("## Acceptance criteria (0/2 met)");
      expect(fake.instructions.get(SID)).toContain("c1 Prints greeting");

      const statusText = await callTool(fake, { action: "status" });
      expect(statusText).toContain("Greeting CLI");
      expect(statusText).toContain("Phase: Plan");
      expect(statusText).toContain("Gate to leave Plan: PASSED");
      expect(statusText).toContain("All gate checks pass");

      const advanced = await callTool(fake, { action: "advance" });
      expect(advanced).toContain("Phase changed: Plan -> Build");
      expect(fake.switched[fake.switched.length - 1]).toEqual({ sessionID: SID, agent: "build" });
      const state = await readRunState(fake.directory, ARTIFACT_DIR, runId);
      expect(state?.phase).toBe("build");
      expect(fake.instructions.get(SID)).toContain("BUILD phase");

      const unknown = await callTool(fake, { action: "fly" });
      expect(unknown).toContain('unknown action "fly"');
      const missingRun = await callTool(fake, { action: "status" }, "ses_other");
      expect(missingRun).toContain("No lifecycle run is bound");
    } finally {
      await cleanup();
    }
  });

  test("tool returns clean errors for invalid actions and invalid state", async () => {
    const { fake, cleanup } = await setup();
    try {
      const noRun = await callTool(fake, { action: "advance" });
      expect(noRun).toContain("Error: No lifecycle run");
      const badStart = await callTool(fake, { action: "start", goal: "" });
      expect(badStart).toContain("Error: A non-empty goal is required");
      const missingSession = await fake.tools.get("lifecycle").execute({ action: "status" }, {});
      expect(missingSession.content).toContain("Error: lifecycle tool could not determine the session id");
    } finally {
      await cleanup();
    }
  });

  test("evidence, findings, task updates and handoff work through the tool", async () => {
    const { fake, cleanup } = await setup({ approvals: "none" });
    try {
      await callTool(fake, { action: "start", goal: "Do the thing", target: "implemented" });
      await callTool(fake, {
        action: "plan",
        brief: "brief",
        summary: "summary",
        criteria: ["one"],
        tasks: [{ title: "build it" }, "test it"],
      });
      await callTool(fake, { action: "advance" });
      const doing = await callTool(fake, { action: "task", id: "t1", status: "doing" });
      expect(doing).toContain("status=doing");
      const skipped = await callTool(fake, { action: "task", id: "t1", status: "skipped", detail: "covered by t2" });
      expect(skipped).toContain("status=skipped");
      const missingReason = await callTool(fake, { action: "task", id: "t2", status: "skipped" });
      expect(missingReason).toContain("Error: Skipping task t2 requires a reason");

      const evidence = await callTool(fake, {
        action: "evidence",
        name: "test",
        status: "pass",
        command: "bun test",
        exitCode: 0,
        summary: "3 pass",
      });
      expect(evidence).toContain("Recorded evidence e1");
      const finding = await callTool(fake, { action: "finding", title: "Check edge case", severity: "minor" });
      expect(finding).toContain("Added finding f1");
      const badAccept = await callTool(fake, { action: "finding", title: "Crash", severity: "blocker" });
      expect(badAccept).toContain("f2");
      const accept = await callTool(fake, { action: "finding", id: "f2", status: "accepted" });
      expect(accept).toContain("Error: Blocker and major findings cannot be accepted");

      const decision = await callTool(fake, { action: "decision", title: "Format", choice: "JSON", rationale: "simple" });
      expect(decision).toContain("Recorded decision d1");
      const root = await callTool(fake, { action: "root_cause", summary: "nope" });
      expect(root).toContain("Error: root_cause can only be recorded in the Debug phase");
      const handoff = await callTool(fake, { action: "handoff" });
      expect(handoff).toContain("# Handoff");
      expect(handoff).toContain("Handoff written to");
    } finally {
      await cleanup();
    }
  });
});

describe("commands and autopilot through hooks", () => {
  test("/goal starts an autopilot run and the idle hook continues via synthetic input", async () => {
    const { fake, cleanup } = await setup({ approvals: "none" });
    try {
      await fake.commands.get("goal").execute({
        sessionID: SID,
        prompt: { text: "--target implemented Ship the feature" },
        delivery: "steer",
      });
      const runId = onlyRunId(fake);
      let state = await readRunState(fake.directory, ARTIFACT_DIR, runId);
      expect(state?.autonomy).toBe("autopilot");
      expect(state?.target).toBe("implemented");
      expect(state?.goal).toBe("Ship the feature");
      expect(fake.lastPrompt()).toContain("Autopilot is active");
      expect(fake.lastPrompt()).toContain("single Autopilot mode");
      expect(fake.switched).toEqual([{ sessionID: SID, agent: "lifecycle-autopilot" }]);

      const idle = fake.sessionHooks.get("experimental.idle")!;
      await idle({ sessionID: SID, background: [] });
      expect(fake.synthetics).toHaveLength(1);
      expect(fake.synthetics[0].sessionID).toBe(SID);
      expect(fake.synthetics[0].text).toContain("Autopilot continuation #1");
      expect(fake.synthetics[0].text).toContain("Brief captures");
      state = await readRunState(fake.directory, ARTIFACT_DIR, runId);
      expect(state?.counters.continuations).toBe(1);

      // With background work still running the hook waits.
      await idle({ sessionID: SID, background: [{ kind: "shell", sessionID: SID }] });
      expect(fake.synthetics).toHaveLength(1);

      // Completing the plan makes the idle hook auto-advance to Build and continue there.
      await callTool(fake, {
        action: "plan",
        brief: "brief",
        summary: "summary",
        criteria: ["criterion"],
        tasks: ["task"],
      });
      await idle({ sessionID: SID, background: [] });
      expect(fake.synthetics).toHaveLength(2);
      expect(fake.synthetics[1].text).toContain("auto-advanced to Build");
      expect(fake.synthetics[1].text).toContain("Autopilot continuation #2");
      state = await readRunState(fake.directory, ARTIFACT_DIR, runId);
      expect(state?.phase).toBe("build");
      // Autopilot never switches modes when phases change.
      expect(fake.switched).toEqual([{ sessionID: SID, agent: "lifecycle-autopilot" }]);
    } finally {
      await cleanup();
    }
  });

  test("the idle hook does nothing for guided runs or for child sessions", async () => {
    const { fake, cleanup } = await setup({ approvals: "none" });
    try {
      await fake.commands.get("goal").execute({
        sessionID: SID,
        prompt: { text: "--guided Do it step by step" },
        delivery: "steer",
      });
      const idle = fake.sessionHooks.get("experimental.idle")!;
      await idle({ sessionID: SID, background: [] });
      expect(fake.synthetics).toHaveLength(0);

      // Start a new autopilot run in another session.
      const second = "ses_two";
      await fake.commands.get("goal").execute({
        sessionID: second,
        prompt: { text: "--target implemented Second session goal" },
        delivery: "steer",
      });
      fake.parents.set("ses_child", second);
      await idle({ sessionID: "ses_child", background: [] });
      expect(fake.synthetics).toHaveLength(0);
    } finally {
      await cleanup();
    }
  });

  test("form.replied events approve the pending gate and resume the run", async () => {
    const { fake, cleanup } = await setup({ approvals: "gates" });
    try {
      await callTool(fake, { action: "start", goal: "Ship with approval", target: "released", autonomy: "guided" });
      await callTool(fake, {
        action: "plan",
        brief: "brief",
        summary: "summary",
        criteria: ["criterion"],
        tasks: ["task"],
      });
      const pending = await callTool(fake, { action: "advance" });
      expect(pending).toContain("Approval required");
      expect(fake.forms).toHaveLength(1);
      expect(fake.forms[0].sessionID).toBe(SID);
      expect(fake.forms[0].fields.map((field: any) => field.key)).toEqual(["decision", "notes"]);
      const runId = onlyRunId(fake);

      fake.pushEvent({
        type: "form.replied",
        data: { id: fake.forms[0].id, sessionID: SID, answer: { decision: "approve", notes: "ship it" } },
      });
      const state = await waitFor(async () => {
        const current = await readRunState(fake.directory, ARTIFACT_DIR, runId);
        return current?.phase === "build" ? current : undefined;
      });
      expect(state.approvals.plan).toMatchObject({ decision: "approved", notes: "ship it", source: "form" });
      expect(state.sessionID).toBe(SID);
      await waitFor(() => fake.prompts.some((prompt) => prompt.text.includes("Human approved the plan")));
      expect(fake.switched[fake.switched.length - 1]).toEqual({ sessionID: SID, agent: "build" });
      expect(fake.lastPrompt()).toContain("Human approved the plan");
    } finally {
      await cleanup();
    }
  });

  test("form.cancelled events pause the run", async () => {
    const { fake, cleanup } = await setup({ approvals: "gates" });
    try {
      await callTool(fake, { action: "start", goal: "Cancelled approval", autonomy: "guided" });
      await callTool(fake, {
        action: "plan",
        brief: "brief",
        summary: "summary",
        criteria: ["criterion"],
        tasks: ["task"],
      });
      await callTool(fake, { action: "advance" });
      const runId = onlyRunId(fake);
      fake.pushEvent({ type: "form.cancelled", data: { id: fake.forms[0].id, sessionID: SID } });
      const state = await waitFor(async () => {
        const current = await readRunState(fake.directory, ARTIFACT_DIR, runId);
        return current?.status === "paused" ? current : undefined;
      });
      expect(state.pendingApproval).toBeUndefined();
    } finally {
      await cleanup();
    }
  });
});

describe("tool, permission and context hooks", () => {
  test("execute.after captures observed verification commands, including from child sessions", async () => {
    const { fake, cleanup } = await setup({
      approvals: "none",
      verifyCommands: [{ name: "test", command: "bun run test" }],
    });
    try {
      await callTool(fake, { action: "start", goal: "Capture evidence", target: "implemented" });
      await callTool(fake, {
        action: "plan",
        brief: "b",
        summary: "s",
        criteria: ["c"],
        tasks: ["t1"],
      });
      await callTool(fake, { action: "advance" }); // -> build
      await callTool(fake, { action: "task", id: "t1", status: "done" });
      await callTool(fake, { action: "advance" }); // -> verify
      const runId = onlyRunId(fake);
      const after = fake.toolHooks.get("execute.after")!;

      fake.parents.set("ses_child", SID);
      await after({
        tool: "shell",
        input: { command: "bun run test" },
        status: "completed",
        result: { content: "6 pass, 0 fail" },
        sessionID: "ses_child",
      });
      let state = await readRunState(fake.directory, ARTIFACT_DIR, runId);
      expect(state?.phase).toBe("verify");
      expect(state?.evidence).toHaveLength(1);
      expect(state?.evidence[0]).toMatchObject({ name: "test", status: "pass", source: "observed" });

      // Other tools are ignored.
      await after({ tool: "read", input: { path: "x" }, status: "completed", result: { content: "x" }, sessionID: SID });
      expect((await readRunState(fake.directory, ARTIFACT_DIR, runId))?.evidence).toHaveLength(1);

      // Now the observed pass satisfies the Verify gate.
      const advanced = await callTool(fake, { action: "advance" });
      expect(advanced).toContain("Phase changed: Verify -> Review");
      state = await readRunState(fake.directory, ARTIFACT_DIR, runId);
      expect(state?.phase).toBe("review");
    } finally {
      await cleanup();
    }
  });

  test("permission.evaluate denies guarded release commands outside Release", async () => {
    const { fake, cleanup } = await setup({ approvals: "none" });
    try {
      await callTool(fake, { action: "start", goal: "Guard releases" });
      const evaluate = fake.permissionHooks.get("evaluate")!;
      const publish = { sessionID: SID, action: "shell", resources: ["npm publish"], effect: "allow" };
      await evaluate(publish);
      expect(publish.effect).toBe("deny");
      expect((publish as any).message).toContain("Blocked by opencode-lifecycle");
      expect((publish as any).message).toContain("only allowed in the Release phase");

      const status = { sessionID: SID, action: "shell", resources: ["git status"], effect: "allow" };
      await evaluate(status);
      expect(status.effect).toBe("allow");

      const read = { sessionID: SID, action: "read", resources: ["npm publish"], effect: "allow" };
      await evaluate(read);
      expect(read.effect).toBe("allow");

      const otherSession = { sessionID: "ses_unrelated", action: "shell", resources: ["npm publish"], effect: "allow" };
      await evaluate(otherSession);
      expect(otherSession.effect).toBe("allow");
    } finally {
      await cleanup();
    }
  });

  test("instructions entry carries lifecycle context, with a context hook fallback when unavailable", async () => {
    const withApi = await setup({ approvals: "none" });
    try {
      await callTool(withApi.fake, { action: "start", goal: "Use instructions entry", autonomy: "guided" });
      expect(withApi.fake.instructions.get(SID)).toContain("Gate to leave Plan");
      const event = { sessionID: SID, system: [] as any[] };
      await withApi.fake.sessionHooks.get("context")!(event);
      expect(event.system).toHaveLength(0);
    } finally {
      await withApi.cleanup();
    }

    const fallback = await setup({ approvals: "none" }, { withInstructionsApi: false });
    try {
      await callTool(fallback.fake, { action: "start", goal: "Use fallback context", autonomy: "guided" });
      const event = { sessionID: SID, system: [] as any[] };
      await fallback.fake.sessionHooks.get("context")!(event);
      expect(event.system).toHaveLength(1);
      expect(event.system[0].text).toContain("Lifecycle Run");
      expect(event.system[0].text).toContain("Use fallback context");
      expect(event.system[0].text).toContain("PLAN phase");
      // Other sessions get nothing.
      const other = { sessionID: "ses_other", system: [] as any[] };
      await fallback.fake.sessionHooks.get("context")!(other);
      expect(other.system).toHaveLength(0);
    } finally {
      await fallback.cleanup();
    }
  });

  test("approval fallback when the host cannot create forms", async () => {
    const { fake, cleanup } = await setup({ approvals: "gates" }, { formCreateError: new Error("no forms here") });
    try {
      await callTool(fake, { action: "start", goal: "No forms", autonomy: "guided" });
      await callTool(fake, { action: "plan", brief: "b", summary: "s", criteria: ["c"], tasks: ["t"] });
      const pending = await callTool(fake, { action: "advance" });
      expect(pending).toContain("No interactive form was available");
      expect(pending).toContain("/lifecycle approve");
      const runId = onlyRunId(fake);
      const state = await readRunState(fake.directory, ARTIFACT_DIR, runId);
      expect(state?.status).toBe("awaiting-approval");
      expect(state?.pendingApproval?.formID).toBeUndefined();
    } finally {
      await cleanup();
    }
  });
});
