import type { Context as PluginContext } from "@opencode/plugin/promise/plugin";
import { resolveVerifyCommands } from "./config.js";
import type { ApprovalGate, LifecycleConfig, Snapshot, VerifyCommand } from "./engine/types.js";
import type { LifecycleHost } from "./host.js";
import { log } from "./logger.js";
import { captureSnapshot } from "./store/snapshot.js";

export interface OpenCodeHostState {
  instructionsCache: Map<string, string>;
  instructionsFallback: boolean;
}

export interface OpenCodeHostBundle {
  host: LifecycleHost;
  state: OpenCodeHostState;
}

export function resolveDirectory(ctx: PluginContext): string {
  const location: any = (ctx as any).location ?? {};
  if (typeof location.directory === "string" && location.directory) return location.directory;
  if (typeof location.project?.directory === "string" && location.project.directory) return location.project.directory;
  return process.cwd();
}

export function createOpenCodeHost(
  ctx: PluginContext,
  directory: string,
  config: LifecycleConfig,
): OpenCodeHostBundle {
  const state: OpenCodeHostState = {
    instructionsCache: new Map<string, string>(),
    instructionsFallback: false,
  };
  const sessionApi: any = (ctx as any).session ?? {};

  const host: LifecycleHost = {
    directory,
    config,
    now: () => new Date(),
    snapshot: async (): Promise<Snapshot> => captureSnapshot(directory, config.artifactDir),

    sessionRoot: async (sessionID: string): Promise<string> => {
      let current = sessionID;
      for (let depth = 0; depth < 12; depth += 1) {
        let info: any;
        try {
          info = await sessionApi.get?.({ sessionID: current });
        } catch {
          return current;
        }
        const data = info?.data ?? info;
        const parent = typeof data?.parentID === "string" ? data.parentID : typeof data?.parentId === "string" ? data.parentId : undefined;
        if (!parent || parent === current) return current;
        current = parent;
      }
      return current;
    },

    switchAgent: async (sessionID: string, agentID: string): Promise<void> => {
      if (typeof sessionApi.switchAgent !== "function") {
        log("debug", "session.switchAgent unavailable; skipping mode switch", { agentID });
        return;
      }
      await sessionApi.switchAgent({ sessionID, agent: agentID });
    },

    setInstructions: async (sessionID: string, value: string): Promise<void> => {
      state.instructionsCache.set(sessionID, value);
      const entry = sessionApi.instructions?.entry;
      if (entry && typeof entry.put === "function") {
        try {
          await entry.put({ sessionID, key: "lifecycle", value });
          return;
        } catch (error) {
          state.instructionsFallback = true;
          log("warn", "session.instructions.entry.put failed; using context hook fallback", {
            error: String(error),
          });
          return;
        }
      }
      state.instructionsFallback = true;
    },

    clearInstructions: async (sessionID: string): Promise<void> => {
      state.instructionsCache.delete(sessionID);
      const entry = sessionApi.instructions?.entry;
      if (entry && typeof entry.remove === "function") {
        await entry.remove({ sessionID, key: "lifecycle" }).catch(() => undefined);
      }
    },

    createApprovalForm: async (input: {
      sessionID: string;
      gate: ApprovalGate;
      title: string;
      description: string;
    }): Promise<string | undefined> => {
      const formApi = sessionApi.form;
      if (!formApi || typeof formApi.create !== "function") return undefined;
      // Form.CreatePayload accepts only id/title/metadata/fields; keep the full
      // plan/release summary in metadata and in the field descriptions.
      const result = await formApi.create({
        sessionID: input.sessionID,
        title: input.title,
        metadata: {
          source: "opencode-lifecycle",
          gate: input.gate,
          summary: input.description,
        },
        fields: [
          {
            key: "decision",
            type: "string",
            title: input.gate === "plan" ? "Plan decision" : "Release decision",
            description:
              input.gate === "plan"
                ? "Approve to move to Build. Reject to send the plan back with feedback."
                : "Approve to allow the release actions. Reject to stop the release with feedback.",
            required: true,
            options: [
              { value: "approve", label: "Approve" },
              { value: "reject", label: "Reject" },
            ],
          },
          {
            key: "notes",
            type: "string",
            title: "Notes / feedback",
            description: "Optional when approving; strongly recommended when rejecting.",
            required: false,
          },
        ],
      });
      const id =
        typeof result?.id === "string"
          ? result.id
          : typeof result?.data?.id === "string"
            ? result.data.id
            : undefined;
      return id;
    },

    cancelForm: async (input: { sessionID: string; formID: string }): Promise<void> => {
      const formApi = sessionApi.form;
      if (!formApi || typeof formApi.cancel !== "function") return;
      await formApi.cancel({
        sessionID: input.sessionID,
        formID: input.formID,
        message: "Superseded by a newer lifecycle action.",
      });
    },

    sendPrompt: async (sessionID: string, text: string): Promise<void> => {
      await sessionApi.prompt({ sessionID, text, delivery: "steer" });
    },

    sendContinuation: async (sessionID: string, text: string): Promise<void> => {
      if (typeof sessionApi.synthetic === "function") {
        try {
          await sessionApi.synthetic({
            sessionID,
            text,
            description: "opencode-lifecycle autopilot continuation",
            delivery: "steer",
          });
          return;
        } catch (error) {
          log("debug", "session.synthetic failed; falling back to session.prompt", { error: String(error) });
        }
      }
      await sessionApi.prompt({ sessionID, text, delivery: "steer" });
    },

    verifyCommands: (): VerifyCommand[] => resolveVerifyCommands(config, directory),
    log: (level, message, meta) => log(level, message, meta),
  };

  return { host, state };
}
