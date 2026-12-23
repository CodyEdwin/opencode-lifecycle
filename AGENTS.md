# AGENTS.md

Guidance for AI agents (and humans) working in this repository. Keep this file accurate whenever behavior, structure, commands, or release steps change.

## What this repo is

`opencode-lifecycle` is a publishable OpenCode V2 plugin (npm package, TypeScript, Bun) that adds full software-delivery lifecycle modes and tooling:

- Modes: built-in Plan and Build (reused) + Verify, Debug, Review, Release, Operate, and **Autopilot** — a single autonomous agent that owns the whole lifecycle itself.
- A single `lifecycle` tool that mutates durable run state.
- Slash commands `/goal` and `/lifecycle`.
- Gates with evidence tied to workspace snapshots, a release command guard, human approval forms for Plan and Release in **guided** runs, and an autopilot idle loop that continues until the goal is done.
- **Autopilot is single-agent and fully autonomous:** it never switches modes between phases, never opens approval forms (approvals are bypassed for autopilot), and never asks for permission prompts (allow-all agent rule; release guard returns `allow` once preconditions pass). Phase modes, mode switching, approvals, and confirmation prompts belong to guided runs.

Read `README.md` and `docs/ARCHITECTURE.md` before changing behavior. `docs/LIFECYCLE.md` is the source of truth for gates/transitions; `docs/MODES.md` for agent behavior; `docs/CONFIGURATION.md` for options.

## Commands

```bash
bun install          # install dev dependencies
bun run typecheck    # tsc --noEmit (src + tests)
bun test             # all tests (engine, snapshot, config, service, plugin)
bun run build        # bundle dist/plugin.js + emit declarations
```

Run `bun run typecheck && bun test && bun run build` before committing. Tests are fast (~3s) and fully deterministic (no network, fixed fake clock).

## Layout

- `src/engine/` — pure domain logic (no OpenCode/fs imports): types, phases/transitions, gates, ids, state, formatting.
- `src/store/` — snapshot hashing (`snapshot.ts`) and run persistence/artifacts (`run-store.ts`).
- `src/service.ts` — `LifecycleService`: all orchestration, autopilot loop, approvals, hooks logic, command handlers. Serialized with an internal promise queue.
- `src/opencode-host.ts` — adapts OpenCode plugin `ctx` to the `LifecycleHost` interface (`src/host.ts`).
- `src/plugin.ts` — plugin entry: config load, registrations, hooks, event subscription, cleanup.
- `src/tool.ts` — `lifecycle` tool schema + dispatch.
- `src/agents.ts` — custom mode definitions and permissions.
- `src/prompts.ts` — mode prompts, phase guidance, continuation/approval messages.
- `src/artifacts.ts` — Markdown artifact and handoff renderers.
- `src/config.ts` — config merge, verify auto-detection, release/verify command matchers.
- `tests/` — `helpers.ts` (`FakeHost`), `fake-opencode.ts`, and per-module test files.

## Non-negotiable invariants

- `src/engine/` stays pure and side-effect free.
- Any state mutation goes through a serialized service method (`this.exclusive`) and ends with `this.persist(...)`, which writes `state.json` atomically, re-renders artifacts, and updates the session's lifecycle instructions.
- **Autopilot single-mode invariant.** `switchForPhase` returns immediately when `run.autonomy === "autopilot"`; `ensureRunAgent` selects `lifecycle-autopilot` at start/resume only. `approvalsFor(run)` returns `"none"` for autopilot regardless of config. The Autopilot agent gets one allow-all permission rule (no env-read or release ask rules). `evaluatePermission` returns `allow` once release preconditions pass for autopilot; `ask` only for guided. Do not reintroduce per-phase switching or approval forms into autopilot.
- Never call an `exclusive`-wrapped public method from inside another `exclusive` callback. Use the internal helpers (`startRunInternal`, `handoffInternal`, `advanceInternal`, `approveInternal`) or non-serialized methods (`status`, `gateFor`, `persist`). Nested `exclusive` deadlocks (there was a bug like this during initial development).
- Evidence freshness uses `{ head, dirtyHash }` from `captureSnapshot`; the artifact directory is excluded so persistence never invalidates evidence. Never make state writes touch tracked project files.
- Gate checks must be deterministic from state + snapshot + config, and their `detail` strings must tell the model exactly what to do next.
- Release approval is requested before release outcome evidence exists; only `release-evidence` is exempt from approval-request blockers (see `readyForApproval` and `advanceInternal`). The full release gate still requires it.
- `Form.CreatePayload` only accepts `id`, `title`, `metadata`, `fields` (`additionalProperties: false`). Keep the approval summary in `metadata` and field descriptions. The live runtime rejects extra top-level fields.
- Unknown/optional OpenCode APIs must be feature-detected (`typeof ... === "function"`) and wrapped in try/catch so the plugin never breaks other plugins or fails setup.
- The idle hook (`experimental.idle`) is the primary autopilot driver; `session.idle` events are the fallback when the hook cannot be registered. Only the root session directly bound to an `active`, `autopilot` run is continued; background work (`background.length > 0`) pauses the loop until re-invoked.
- Observed evidence (`tool.hook("execute.after")`) only applies to `shell` tool calls during Verify/Release that match required commands. Explicit evidence from the agent is always supported.
- Permission guard (`permission.hook("evaluate")`) only applies to shell resources matching `releaseCommandPatterns` while an unfinished run is bound to the session. It must deny outside Release/approval and escalate to `ask` when ready.


- **Cross-plugin RPC.** `src/rpc.ts` is the plain-JSON contract used by `opencode-durflow`. Keep the definition serializable (no runtime imports/functions), keep `id: "opencode-lifecycle"` and method schemas stable/additive, return `{ ok: false, error }` envelopes from `start` instead of throwing across RPC, and validate `runId` before touching files. Registration must be feature-detected (`ctx.rpc?.register`) and disposed via the cleanup list. Do not import `opencode-durflow` at runtime from this package.
- **External starts are idempotent.** `startRunFromExternal` may be retried after a crash: same sessionID + same goal on an active/awaiting run must return the existing run without sending a second prompt; a different goal must fail with a clear error rather than hijacking the session's run.
- **Single plugin copy for live RPC.** OpenCode identifies plugins by id; never enable both the global npm `opencode-lifecycle` and a local checkout in the same project when validating RPC, or one copy is skipped. Document this in live-test steps. The RPC definition must stay plain JSON (no functions) and match Durflow's `lifecycleRpcDefinition`.

## Testing rules

- Every behavior change needs tests in the closest layer: pure logic in `tests/engine.test.ts`, snapshot in `tests/snapshot.test.ts`, config/match in `tests/config.test.ts`, orchestration in `tests/service.test.ts` (via `FakeHost`), and wiring in `tests/plugin.test.ts` (via `makeFakeOpencode`).
- Prefer asserting on state read back from disk (`readRunState`/`listRuns`) and on host call logs (`prompts`, `synthetics`, `switched`, `forms`, `instructions`) to verify side effects.
- Faulty test expectation? Check actual behavior against docs before changing the test; the docs are the contract.
- New OpenCode host calls need a matching method on `FakeHost` and/or `makeFakeOpencode`.

## Documentation upkeep (required)

Whenever behavior, gates, modes, commands, config, tool actions, artifacts, file layout, tests, or release steps change, update all affected Markdown in the same change:

- `README.md` — overview, install, modes table, commands table, autopilot behavior, gates table, config summary, artifacts.
- `docs/LIFECYCLE.md` — phases, gates, transitions table, approvals, freshness, handoff.
- `docs/MODES.md` — mode table, permissions, role behavior, autopilot/guided.
- `docs/ARCHITECTURE.md` — data flow, modules, hooks, autopilot algorithm, compatibility notes.
- `docs/CONFIGURATION.md` — every config field, defaults, auto-detection, examples.
- `docs/DEVELOPMENT.md` — commands, test strategy, live E2E recipe, adding phases/actions, pitfalls, release process.
- `AGENTS.md` (this file) — invariants, structure, commands, doc map.
- `CHANGELOG.md` — user-visible changes under the right version.
- `CONTRIBUTING.md` / `examples/` — when workflow or example configs change.

CI (`.github/workflows/ci.yml`) checks docs presence? No — docs accuracy is a review responsibility. Treat stale docs as a bug.

## Live validation

Unit tests use fakes; before releases, also run a live OpenCode check in a throwaway directory (see `docs/DEVELOPMENT.md` "Manual end-to-end check"). Load the plugin by absolute path in a temp project's `opencode.json`, use the configured model, and inspect `.opencode/lifecycle/runs/*/state.json`. Runtime tested: OpenCode 2.4.5 with `@opencode/plugin` 2.6.6 type definitions. Remember `.opencode/lifecycle.json` is read at plugin load; use a fresh temp project (or `/reload`) after config changes.

Live checks consume model tokens; keep prompts small and pause/abandon test runs when done. Do not leave autopilot loops running in temporary directories.

## Release checklist

1. `bun run typecheck && bun test && bun run build`.
2. Bump `version` in `package.json` and `PLUGIN_VERSION` in `src/plugin.ts` together.
3. Update `CHANGELOG.md` and any changed docs.
4. Commit, push to `https://github.com/CodyEdwin/opencode-lifecycle`, tag `vX.Y.Z`.
5. Publish with `bun publish` (runs `prepack` → build; includes `dist`, `index.js`, docs, examples). Requires npm auth (`npm login` or `NPM_TOKEN`). A brand-new package name enters npm staged publishing: `0.0.0-stage` appears first and the submitted version goes live only after the maintainer approves it with 2FA on npmjs.com (Account → Staged Packages). Verify with `npm view opencode-lifecycle version` and a temp-project install.
6. Confirm the GitHub repo description/topics and release notes are current.
