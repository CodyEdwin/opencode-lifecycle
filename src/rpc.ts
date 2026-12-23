import type { Context as PluginContext } from "@opencode/plugin/promise/plugin";
import { log } from "./logger.js";
import type { LifecycleService } from "./service.js";
import { AUTONOMIES, TARGETS } from "./engine/types.js";

/** RPC namespace registered by the Lifecycle plugin; other plugins call it via ctx.rpc(definition). */
export const LIFECYCLE_RPC_ID = "opencode-lifecycle";

const runObjectSchema = { type: "object", additionalProperties: true } as const;

/**
 * Portable JSON-schema RPC contract for the Lifecycle plugin. This object is
 * intentionally plain JSON (no imports) so Durflow (or any other plugin) can
 * mirror the same definition and call it through OpenCode's cross-plugin RPC.
 */
export const lifecycleRpcDefinition = {
  id: LIFECYCLE_RPC_ID,
  methods: {
    list: {
      input: {
        type: "object",
        properties: {
          status: { type: "string" },
        },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          runs: { type: "array", items: runObjectSchema },
        },
        required: ["runs"],
        additionalProperties: false,
      },
    },
    get: {
      input: {
        type: "object",
        properties: {
          runId: { type: "string" },
        },
        required: ["runId"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          found: { type: "boolean" },
          run: runObjectSchema,
        },
        required: ["found"],
        additionalProperties: false,
      },
    },
    status: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
        },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          text: { type: "string" },
        },
        required: ["text"],
        additionalProperties: false,
      },
    },
    start: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          goal: { type: "string" },
          target: { type: "string", enum: [...TARGETS] },
          autonomy: { type: "string", enum: [...AUTONOMIES] },
          title: { type: "string" },
        },
        required: ["sessionID", "goal"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          existing: { type: "boolean" },
          run: runObjectSchema,
          message: { type: "string" },
          error: { type: "string" },
        },
        required: ["ok"],
        additionalProperties: false,
      },
    },
  },
  events: {},
} as const;

function plainJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function lifecycleRpcHandlers(service: LifecycleService) {
  return {
    list: async (input: any) => {
      const runs = await service.listProjectRuns();
      const status = typeof input?.status === "string" && input.status ? input.status : undefined;
      const filtered = status ? runs.filter((run) => run.status === status) : runs;
      return { runs: filtered.map((run) => plainJson(run)) };
    },

    get: async (input: any) => {
      const run = await service.getProjectRun(typeof input?.runId === "string" ? input.runId : "");
      return run ? { found: true, run: plainJson(run) } : { found: false };
    },

    status: async (input: any) => {
      const sessionID = typeof input?.sessionID === "string" ? input.sessionID : "";
      return { text: await service.status(sessionID) };
    },

    start: async (input: any) => {
      try {
        const result = await service.startRunFromExternal({
          sessionID: typeof input?.sessionID === "string" ? input.sessionID : "",
          goal: typeof input?.goal === "string" ? input.goal : "",
          target: input?.target,
          autonomy: input?.autonomy,
          title: typeof input?.title === "string" ? input.title : undefined,
        });
        return {
          ok: true,
          existing: result.existing,
          run: plainJson(result.run),
          message: result.message,
        };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
          message: "",
        };
      }
    },
  };
}

export interface RpcRegistrationLike {
  dispose?: () => Promise<void> | void;
}

/**
 * Register the Lifecycle RPC contract on the OpenCode rpc domain when
 * available. Returns undefined (and logs at debug) on runtimes without
 * cross-plugin RPC so setup never fails because of it.
 */
export async function registerLifecycleRpc(
  ctx: PluginContext | any,
  service: LifecycleService,
): Promise<RpcRegistrationLike | undefined> {
  const rpc = (ctx as any)?.rpc;
  if (!rpc || typeof rpc.register !== "function") {
    log("debug", "rpc.register unavailable; cross-plugin Lifecycle RPC is disabled");
    return undefined;
  }
  const registration = (await rpc.register(lifecycleRpcDefinition as any, lifecycleRpcHandlers(service) as any)) as
    | RpcRegistrationLike
    | undefined;
  log("info", "Lifecycle RPC registered", { id: LIFECYCLE_RPC_ID, methods: Object.keys(lifecycleRpcDefinition.methods) });
  return registration;
}
