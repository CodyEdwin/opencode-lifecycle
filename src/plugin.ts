import type { Context as PluginContext, Plugin as OpenCodePlugin } from "@opencode/plugin/promise/plugin";
import { modeDefinitions } from "./agents.js";
import { loadConfig } from "./config.js";
import { createOpenCodeHost, resolveDirectory } from "./opencode-host.js";
import { LifecycleService } from "./service.js";
import { createLifecycleTool } from "./tool.js";
import { registerLifecycleRpc, lifecycleRpcDefinition, LIFECYCLE_RPC_ID } from "./rpc.js";

const BASE_AGENT_PERMISSIONS = [
  { action: "*", resource: "*", effect: "allow" as const },
  { action: "read", resource: "*.env", effect: "ask" as const },
  { action: "read", resource: "*.env.*", effect: "ask" as const },
  { action: "read", resource: "*.env.example", effect: "allow" as const },
];

export const PLUGIN_ID = "opencode-lifecycle";
export const PLUGIN_VERSION = "0.3.0";

interface Disposable {
  dispose?: () => Promise<void> | void;
}

async function safeRegister(
  cleanups: Array<() => Promise<void> | void>,
  label: string,
  register: () => Promise<Disposable | void>,
): Promise<boolean> {
  try {
    const registration = await register();
    if (registration && typeof registration.dispose === "function") {
      cleanups.push(async () => {
        try {
          await registration.dispose!();
        } catch (error) {
          console.error(`[opencode-lifecycle] failed to dispose ${label}: ${String(error)}`);
        }
      });
    }
    return true;
  } catch (error) {
    console.error(`[opencode-lifecycle] could not register ${label}: ${String(error)}`);
    return false;
  }
}

export const opencodeLifecyclePlugin: OpenCodePlugin = {
  id: PLUGIN_ID,
  async setup(ctx: PluginContext) {
    const cleanups: Array<() => Promise<void> | void> = [];
    let controller: AbortController | undefined;

    try {
      const anyCtx = ctx as any;
      const directory = resolveDirectory(ctx);
      const config = loadConfig(directory, anyCtx.options);
      const { host, state } = createOpenCodeHost(ctx, directory, config);
      const service = new LifecycleService(host);

      // 1. Register lifecycle modes (built-in Plan and Build are reused as-is).
      const agentApi = anyCtx.agent;
      if (agentApi && typeof agentApi.transform === "function") {
        await safeRegister(cleanups, "agents", async () =>
          agentApi.transform((editor: any) => {
            for (const definition of modeDefinitions(config)) {
              editor.update(definition.id, (agent: any) => {
                agent.name = definition.name;
                agent.description = definition.description;
                agent.mode = definition.mode;
                agent.color = definition.color;
                agent.instructions = definition.instructions;
                agent.hidden = false;
                agent.permissions = definition.fullAccess
                  ? [{ action: "*", resource: "*", effect: "allow" as const }, ...definition.permissions]
                  : [...BASE_AGENT_PERMISSIONS, ...definition.permissions];
              });
            }
          }),
        );
      } else {
        console.error("[opencode-lifecycle] agent.transform unavailable; lifecycle modes were not registered");
      }

      // 2. Register the lifecycle tool.
      const toolApi = anyCtx.tool;
      if (toolApi && typeof toolApi.transform === "function") {
        await safeRegister(cleanups, "tool", async () =>
          toolApi.transform((editor: any) => {
            editor.add(createLifecycleTool(service));
          }),
        );
      } else {
        console.error("[opencode-lifecycle] tool.transform unavailable; the lifecycle tool was not registered");
      }

      // 3. Register slash commands.
      const commandApi = anyCtx.command;
      if (commandApi && typeof commandApi.transform === "function") {
        await safeRegister(cleanups, "commands", async () =>
          commandApi.transform((editor: any) => {
            editor.add({
              name: "goal",
              description:
                "Start an opencode-lifecycle run (Autopilot by default) toward a definition of done: /goal [--target implemented|released|operated] [--guided] <goal>",
              execute: async ({ sessionID, prompt }: any) => {
                await service.commandGoal(sessionID, prompt?.text ?? "");
              },
            });
            editor.add({
              name: "lifecycle",
              description:
                "Manage the lifecycle run in this session: status, next, back, approve, reject, pause, resume, handoff, list, abandon, help",
              execute: async ({ sessionID, prompt }: any) => {
                await service.commandLifecycle(sessionID, prompt?.text ?? "");
              },
            });
          }),
        );
      } else {
        console.error("[opencode-lifecycle] command.transform unavailable; slash commands were not registered");
      }

      // 3b. Cross-plugin RPC (used by opencode-durflow and other plugins).
      const rpcApi = anyCtx.rpc;
      if (rpcApi && typeof rpcApi.register === "function") {
        await safeRegister(cleanups, "rpc", async () => (await registerLifecycleRpc(ctx, service)) ?? undefined);
      }

      // 4. Session hooks: context fallback + autopilot idle continuation.
      let idleHookRegistered = false;
      const sessionApi = anyCtx.session;
      if (sessionApi && typeof sessionApi.hook === "function") {
        await safeRegister(cleanups, "context hook", async () =>
          sessionApi.hook("context", (event: any) => {
            if (!state.instructionsFallback) return;
            const text = state.instructionsCache.get(event.sessionID);
            if (text && Array.isArray(event.system)) {
              event.system.push({ type: "text", text });
            }
          }),
        );
        const registered = await safeRegister(cleanups, "idle hook", async () =>
          sessionApi.hook("experimental.idle", async (event: any) => {
            try {
              await service.handleIdle(event.sessionID, event.background ?? []);
            } catch (error) {
              console.error(`[opencode-lifecycle] idle hook failed: ${String(error)}`);
            }
          }),
        );
        idleHookRegistered = registered;
      }

      // 5. Tool result hook: capture observed verification commands.
      const toolApiForHooks = anyCtx.tool;
      if (toolApiForHooks && typeof toolApiForHooks.hook === "function") {
        await safeRegister(cleanups, "tool hook", async () =>
          toolApiForHooks.hook("execute.after", async (event: any) => {
            try {
              await service.observeTool({
                tool: event.tool,
                input: event.input,
                status: event.status,
                result: event.result,
                error: event.error,
                sessionID: event.sessionID,
              });
            } catch (error) {
              console.error(`[opencode-lifecycle] tool hook failed: ${String(error)}`);
            }
          }),
        );
      }

      // 6. Permission hook: guard release commands behind the release gate.
      const permissionApi = anyCtx.permission;
      if (permissionApi && typeof permissionApi.hook === "function") {
        await safeRegister(cleanups, "permission hook", async () =>
          permissionApi.hook("evaluate", async (event: any) => {
            try {
              const decision = await service.evaluatePermission({
                sessionID: event.sessionID,
                action: event.action,
                resources: Array.isArray(event.resources) ? event.resources : [],
              });
              if (decision) {
                event.effect = decision.effect;
                event.message = decision.message;
              }
            } catch (error) {
              console.error(`[opencode-lifecycle] permission hook failed: ${String(error)}`);
            }
          }),
        );
      }

      // 7. Event stream: approval form events + idle fallback for runtimes without experimental.idle.
      const eventApi = anyCtx.event;
      if (eventApi && typeof eventApi.subscribe === "function") {
        controller = new AbortController();
        const signal = controller.signal;
        cleanups.push(() => controller?.abort());
        void (async () => {
          try {
            for await (const raw of eventApi.subscribe({ signal })) {
              const event = raw as any;
              try {
                if (event?.type === "form.replied") {
                  const data = event.data ?? {};
                  await service.formReplied({
                    formID: String(data.id ?? ""),
                    sessionID: String(data.sessionID ?? ""),
                    answer: (data.answer ?? {}) as Record<string, unknown>,
                  });
                } else if (event?.type === "form.cancelled") {
                  const data = event.data ?? {};
                  await service.formCancelled({
                    formID: String(data.id ?? ""),
                    sessionID: typeof data.sessionID === "string" ? data.sessionID : undefined,
                  });
                } else if (event?.type === "session.idle" && !idleHookRegistered) {
                  const sessionID = event.data?.sessionID;
                  if (typeof sessionID === "string") {
                    await service.handleIdle(sessionID, []);
                  }
                }
              } catch (error) {
                console.error(`[opencode-lifecycle] event handler failed: ${String(error)}`);
              }
            }
          } catch (error) {
            if (!signal.aborted) {
              console.error(`[opencode-lifecycle] event subscription failed: ${String(error)}`);
            }
          }
        })();
      }

      return async () => {
        for (const cleanup of cleanups.reverse()) {
          try {
            await cleanup();
          } catch (error) {
            console.error(`[opencode-lifecycle] cleanup failed: ${String(error)}`);
          }
        }
      };
    } catch (error) {
      for (const cleanup of cleanups.reverse()) {
        try {
          await cleanup();
        } catch {
          // ignore cleanup errors during failed setup
        }
      }
      console.error(`[opencode-lifecycle] setup failed: ${String(error)}`);
      return async () => {};
    }
  },
};

export default opencodeLifecyclePlugin;
export { LifecycleService } from "./service.js";
export { captureSnapshot } from "./store/snapshot.js";
export { loadConfig, resolveVerifyCommands, matchesReleaseCommand, matchesVerifyCommand } from "./config.js";
export { evaluateGate, isFresh } from "./engine/gates.js";
export { modeDefinitions } from "./agents.js";
export { registerLifecycleRpc, lifecycleRpcDefinition, lifecycleRpcHandlers, LIFECYCLE_RPC_ID } from "./rpc.js";
