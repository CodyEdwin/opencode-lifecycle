import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  LIFECYCLE_RPC_ID,
  lifecycleRpcDefinition,
  lifecycleRpcHandlers,
  registerLifecycleRpc,
} from "../src/rpc.js";
import type { LifecycleService } from "../src/service.js";
import { LifecycleService as RealLifecycleService } from "../src/service.js";
import { FakeHost } from "./helpers.js";

describe("lifecycle RPC contract", () => {
  test("definition is plain JSON and describes the four methods", () => {
    expect(LIFECYCLE_RPC_ID).toBe("opencode-lifecycle");
    expect(lifecycleRpcDefinition.id).toBe("opencode-lifecycle");
    expect(Object.keys(lifecycleRpcDefinition.methods).sort()).toEqual(["get", "list", "start", "status"]);
    expect(lifecycleRpcDefinition.events).toEqual({});
    for (const method of Object.values(lifecycleRpcDefinition.methods)) {
      expect(method.input.type).toBe("object");
      expect(method.output.type).toBe("object");
      expect(method.input.additionalProperties).toBe(false);
      expect(method.output.additionalProperties).toBe(false);
    }
    // Serializable as plain JSON (portable schema contract).
    expect(JSON.parse(JSON.stringify(lifecycleRpcDefinition))).toEqual(lifecycleRpcDefinition);
  });

  test("plugin package builds/exports the RPC definition", () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf8"));
    expect(pkg.version).toBe("0.3.0");
    const pluginSource = readFileSync(join(import.meta.dir, "..", "src", "plugin.ts"), "utf8");
    expect(pluginSource).toContain("registerLifecycleRpc");
    expect(pluginSource).toContain("export { registerLifecycleRpc");
  });

  test("registerLifecycleRpc registers with ctx.rpc and returns the registration; absent rpc degrades cleanly", async () => {
    const calls: any[] = [];
    const registration = { dispose: async () => { calls.push("dispose"); } };
    const fakeCtx = {
      rpc: {
        register: async (definition: any, handlers: any) => {
          calls.push({ definition, handlerKeys: Object.keys(handlers).sort() });
          return registration;
        },
      },
    };
    const fakeService = {} as LifecycleService;
    const result = await registerLifecycleRpc(fakeCtx, fakeService);
    expect(result).toBe(registration);
    expect(calls[0].definition).toEqual(lifecycleRpcDefinition);
    expect(calls[0].handlerKeys).toEqual(["get", "list", "start", "status"]);

    expect(await registerLifecycleRpc({}, fakeService)).toBeUndefined();
    expect(await registerLifecycleRpc({ rpc: {} }, fakeService)).toBeUndefined();

    let thrown = false;
    try {
      await registerLifecycleRpc({ rpc: { register: async () => { throw new Error("boom"); } } }, fakeService);
    } catch {
      thrown = true;
    }
    expect(thrown).toBe(true);
  });

  test("handlers guard missing fields and surface start errors as ok=false", async () => {
    const host = new FakeHost({ config: { approvals: "none" } });
    const service = new RealLifecycleService(host);
    const handlers = lifecycleRpcHandlers(service);
    expect(await handlers.list({})).toEqual({ runs: [] });
    expect(await handlers.get({})).toEqual({ found: false });
    expect(await handlers.get({ runId: "nope" })).toEqual({ found: false });
    const badStart = await handlers.start({ sessionID: "ses_1", goal: "" });
    expect(badStart.ok).toBe(false);
    expect(badStart.error).toContain("non-empty goal");
    expect(badStart.message).toBe("");

    const started = await handlers.start({ sessionID: "ses_1", goal: "Do the thing", autonomy: "autopilot", target: "implemented" });
    expect(started.ok).toBe(true);
    const run = started.run!;
    expect(run.id).toMatch(/^lc-/);
    expect(run.title).toBeTruthy();
    const status = await handlers.status({ sessionID: "ses_1" });
    expect(status.text).toContain(run.id);
  });
});
