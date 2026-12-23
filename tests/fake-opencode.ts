import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface FakeOpencodeOptions {
  directory?: string;
  options?: Record<string, unknown>;
  withInstructionsApi?: boolean;
  formCreateError?: Error;
}

/** Minimal in-memory fake of the OpenCode plugin context used by plugin.test.ts. */
export function makeFakeOpencode(opts: FakeOpencodeOptions = {}) {
  const directory = opts.directory ?? mkdtempSync(join(tmpdir(), "opencode-lifecycle-plugin-"));
  const agents = new Map<string, any>();
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const sessionHooks = new Map<string, (event: any) => any>();
  const toolHooks = new Map<string, (event: any) => any>();
  const permissionHooks = new Map<string, (event: any) => any>();
  const instructions = new Map<string, any>();
  const parents = new Map<string, string>();
  const prompts: Array<{ sessionID: string; text: string; delivery?: string }> = [];
  const synthetics: Array<{ sessionID: string; text: string; description?: string }> = [];
  const switched: Array<{ sessionID: string; agent: string }> = [];
  const forms: any[] = [];
  const cancelledForms: Array<{ sessionID: string; formID: string }> = [];
  const disposals: string[] = [];
  const rpcRegistrations: Array<{ definition: any; handlers: any }> = [];
  let formCounter = 0;

  const queue: any[] = [];
  let wake: (() => void) | undefined;
  let closed = false;

  const ctx: any = {
    app: { version: "2.6.6" },
    location: { directory, project: { directory, canonical: directory, id: "proj_1" } },
    options: opts.options ?? {},
    agent: {
      transform: async (callback: (editor: any) => void) => {
        const editor = {
          list: () => Array.from(agents.values()),
          get: (id: string) => agents.get(id),
          update: (id: string, update: (agent: any) => void) => {
            if (!agents.has(id)) {
              agents.set(id, {
                id,
                name: id,
                description: "",
                mode: "primary",
                hidden: false,
                instructions: undefined,
                permissions: [],
              });
            }
            update(agents.get(id));
          },
          remove: (id: string) => agents.delete(id),
          default: () => undefined,
        };
        callback(editor);
        return {
          dispose: async () => {
            disposals.push("agents");
            agents.clear();
          },
        };
      },
    },
    tool: {
      transform: async (callback: (editor: any) => void) => {
        const editor = {
          list: () => Array.from(tools.values()),
          get: (id: string) => tools.get(id),
          add: (definition: any) => tools.set(definition.name, definition),
          update: () => undefined,
          remove: (id: string) => tools.delete(id),
          namespace: () => undefined,
        };
        callback(editor);
        return {
          dispose: async () => {
            disposals.push("tool");
            tools.clear();
          },
        };
      },
      hook: async (name: string, callback: (event: any) => any) => {
        toolHooks.set(name, callback);
        return {
          dispose: async () => {
            disposals.push(`tool.hook:${name}`);
            toolHooks.delete(name);
          },
        };
      },
    },
    command: {
      transform: async (callback: (editor: any) => void) => {
        const editor = {
          add: (definition: any) => commands.set(definition.name, definition),
        };
        callback(editor);
        return {
          dispose: async () => {
            disposals.push("commands");
            commands.clear();
          },
        };
      },
    },
    session: {
      hook: async (name: string, callback: (event: any) => any) => {
        sessionHooks.set(name, callback);
        return {
          dispose: async () => {
            disposals.push(`session.hook:${name}`);
            sessionHooks.delete(name);
          },
        };
      },
      get: async ({ sessionID }: { sessionID: string }) => ({
        id: sessionID,
        parentID: parents.get(sessionID),
      }),
      switchAgent: async (input: { sessionID: string; agent: string }) => {
        switched.push(input);
      },
      prompt: async (input: { sessionID: string; text: string; delivery?: string }) => {
        prompts.push(input);
        return { id: `inbox_${prompts.length}` };
      },
      synthetic: async (input: { sessionID: string; text: string; description?: string }) => {
        synthetics.push(input);
        return { id: `synthetic_${synthetics.length}` };
      },
      form: {
        create: async (input: any) => {
          if (opts.formCreateError) throw opts.formCreateError;
          formCounter += 1;
          const id = `form-${formCounter}`;
          forms.push({ id, ...input });
          return { id };
        },
        cancel: async (input: { sessionID: string; formID: string }) => {
          cancelledForms.push(input);
        },
      },
      ...(opts.withInstructionsApi === false
        ? {}
        : {
            instructions: {
              entry: {
                put: async (input: { sessionID: string; key: string; value: unknown }) => {
                  instructions.set(input.sessionID, input.value);
                },
                remove: async (input: { sessionID: string; key: string }) => {
                  instructions.delete(input.sessionID);
                },
              },
            },
          }),
    },
    permission: {
      hook: async (name: string, callback: (event: any) => any) => {
        permissionHooks.set(name, callback);
        return {
          dispose: async () => {
            disposals.push(`permission.hook:${name}`);
            permissionHooks.delete(name);
          },
        };
      },
    },
    rpc: {
      register: async (definition: any, handlers: any) => {
        rpcRegistrations.push({ definition, handlers });
        return {
          dispose: async () => {
            disposals.push("rpc");
            const index = rpcRegistrations.findIndex((item) => item.definition === definition);
            if (index >= 0) rpcRegistrations.splice(index, 1);
          },
        };
      },
    },
    event: {
      subscribe: async function* (subscribeOpts: { signal?: AbortSignal }) {
        const signal = subscribeOpts?.signal;
        const onAbort = () => {
          closed = true;
          wake?.();
        };
        signal?.addEventListener("abort", onAbort);
        try {
          while (!closed && !signal?.aborted) {
            if (queue.length === 0) {
              await new Promise<void>((resolve) => {
                wake = resolve;
              });
              wake = undefined;
              continue;
            }
            const next = queue.shift();
            if (next !== undefined) yield next;
          }
        } finally {
          signal?.removeEventListener("abort", onAbort);
        }
      },
    },
  };

  return {
    ctx,
    directory,
    agents,
    tools,
    commands,
    sessionHooks,
    toolHooks,
    permissionHooks,
    instructions,
    parents,
    prompts,
    synthetics,
    switched,
    forms,
    cancelledForms,
    disposals,
    rpcRegistrations,
    pushEvent(event: any) {
      queue.push(event);
      wake?.();
    },
    lastPrompt: () => prompts[prompts.length - 1]?.text ?? "",
    lastSynthetic: () => synthetics[synthetics.length - 1]?.text ?? "",
  };
}

export async function waitFor<T>(fn: () => T | undefined | false | Promise<T | undefined | false>, timeoutMs = 3000): Promise<T> {
  const start = Date.now();
  let lastError: unknown;
  while (Date.now() - start < timeoutMs) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`waitFor timed out${lastError ? `: ${String(lastError)}` : ""}`);
}
