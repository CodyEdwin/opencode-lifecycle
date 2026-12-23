# Architecture

The plugin separates a pure lifecycle domain from OpenCode wiring and filesystem storage so the interesting logic can be unit tested without a running server.

```
src/
  plugin.ts             OpenCode entrypoint: registers agents, tool, commands, hooks, events
  opencode-host.ts      Adapts the OpenCode plugin context to the LifecycleHost interface
  host.ts               Host interface used by the service (implemented by OpenCode + test fakes)
  service.ts            Orchestration: lifecycle operations, approvals, autopilot loop, hooks, commands
  tool.ts               `lifecycle` tool schema + dispatch
  agents.ts             Custom mode definitions and permissions
  prompts.ts            Mode instructions, phase guidance, continuation/approval messages
  artifacts.ts          Markdown renderers for run artifacts + handoff
  config.ts             Config loading/merging, verification auto-detection, command matchers
  logger.ts             Opt-in stderr logging (OPENCODE_LIFECYCLE_DEBUG=1)
  engine/
    types.ts            Shared domain types
    phases.ts           Phase metadata, targets, next/allowed transitions, agent mapping
    gates.ts            Pure gate evaluation for every phase + freshness helpers
    ids.ts              Readable ids, run ids, progress signature
    state.ts            createRunState + entity id helpers
    format.ts           Status report and injected session context block
  store/
    snapshot.ts         Git/workspace snapshot hashing
    run-store.ts        Atomic state writes, artifact rendering, run discovery
```

## Request/data flow

1. **Load** (`plugin.setup(ctx)`):
   - resolve project directory from `ctx.location`;
   - load config: defaults ← `<project>/.opencode/lifecycle.json` ← plugin options;
   - create an `OpenCodeHost` adapter + `LifecycleService`;
   - register agents, the tool, commands, session hooks (`context`, `experimental.idle`), tool hook (`execute.after`), permission hook (`evaluate`), and subscribe to the event stream (`form.replied`, `form.cancelled`, and `session.idle` as an idle fallback);
   - return a cleanup function that disposes every registration and aborts the event subscription.

2. **Tool calls / commands** enter `LifecycleService`. All state-mutating operations run through an internal promise queue (`exclusive`) so concurrent hooks, form events, and tool calls cannot interleave read-modify-write cycles.

3. **Persist** (`service.persist`):
   - set `updatedAt`;
   - capture or reuse the workspace snapshot;
   - evaluate the current phase gate (unless provided);
   - write `state.json` atomically and render all Markdown artifacts;
   - write the `<context key="lifecycle">` session instruction entry (or keep text cached for the `context` hook fallback when instruction entries are unavailable).

4. **Model turn**: the injected context block contains the goal, status, current phase guidance, gate checklist, tasks, criteria, open findings, recent evidence with fresh/stale markers, and the next step. It is re-written after every mutation so OpenCode announces it as superseded context.

## Engine purity

`src/engine/*` imports no OpenCode or filesystem modules. `evaluateGate(phase, run, { snapshot, verifyCommands, approvals })` returns a `GateResult` with check items (`id`, `label`, `ok`, `detail`, `kind: work|approval|evidence`), `passed`, `approvalGate`, and `readyForApproval`.

`allowedTargets(phase, target)` defines legal transitions; forward transitions are only the immediate next phase (or done). The service enforces that explicit `to` values are in this list.

## State model

`RunState` (version 1) keeps:

- identity: `id`, `title`, `goal`, `directory`, `sessionID`, timestamps;
- configuration per run: `target`, `autonomy`, `status`, `phase`, `statusReason`;
- planning: `brief`, `planSummary`, `criteria[]`, `tasks[]`, `decisions[]`;
- verification: `evidence[]` with snapshots and source (`agent | observed | user`);
- review/debug: `findings[]`, `debug`, `debugHistory[]`;
- approvals: `approvals { plan?, release? }`, `pendingApproval`;
- history/counters: `transitions[]`, `counters { continuations, stalled, gatePasses, lastSignature }`.

IDs (`c1`, `t2`, `e3`, `f1`, `d1`) are assigned monotonically per collection so models can reference items reliably.

`store/run-store.ts` normalizes older/partial state files when reading (missing arrays and counters get defaults), and `listRuns` sorts by `updatedAt` descending.

## Evidence freshness

`captureSnapshot(directory, artifactDir)`:

- detects a git work tree via `git rev-parse --is-inside-work-tree`;
- `head = git rev-parse --verify HEAD` (optional before first commit);
- `diffHash = sha256(git diff --binary HEAD -- . ':(exclude)<artifactDir>')`;
- collects `git status --porcelain=v1 -z --untracked-files=all`, filters out the artifact directory, and content-hashes untracked files (large files use size+mtime);
- `dirtyHash = sha256(head, diffHash, sorted untracked hashes)`;
- non-git fallback: bounded recursive content/stat hash excluding build/vendor directories and the artifact directory.

Because state and artifacts live under the excluded artifact directory, persistence never invalidates evidence. Staging vs unstaged changes with identical final content produce the same hash (diff against HEAD is content-based).

`isFresh(evidence, snapshot)` compares head and dirty hash.

## Autopilot idle loop

Autopilot uses **one agent for the whole run**. `/goal` (or `ensureRunAgent`) switches the session to `lifecycle-autopilot` once; `switchForPhase` returns immediately for `autonomy === "autopilot"`, so phase transitions never call `switchAgent`. `ensureRunAgent` is also used by `/lifecycle resume`. Guided runs keep per-phase mode switching.

`service.handleIdle(sessionID, background)` is invoked from the `experimental.idle` session hook in the same execution before the session goes idle. It only acts on the root session that is directly bound to an `active`, `autopilot` run.

Algorithm:

1. If background work (shell/subagent/codemode) is still running, return and let the hook run again when it finishes.
2. Enforce the time budget (`loop.maxRunMinutes`). Exceeding it blocks the run and sends a prompt asking for a final report.
3. Evaluate the current gate with a fresh snapshot.
4. If the gate fully passes: perform an automatic forward transition (`via: "auto"`), persist. Guided runs would switch mode, but this loop only handles autopilot runs, which stay in `lifecycle-autopilot`. If that completes the run, prompt for the final report and stop. Otherwise recompute the gate for the new phase.
5. Enforce `loop.maxContinuations`.
6. Compute progress signature = `progressSignature(run)` (phase/status/approvals/plan lengths/criteria/tasks/evidence/decisions/debug/transitions) plus snapshot head and dirty hash. If unchanged from the previous continuation, increment `stalled`; otherwise reset it. At `loop.maxStalled`, block the run and prompt for a report.
7. Increment `continuations`, persist, and admit a synthetic continuation (`session.synthetic`) describing the current gate's open checks. `session.prompt` is the fallback if `synthetic` is unavailable.

Run statuses other than `active` (awaiting approval, paused, blocked, done, abandoned) never continue. Interrupting a turn does not trigger the idle hook, so a user interrupt naturally stops autopilot without changing the run state.

Autopilot never hits approval gates: `approvalsFor(run)` returns `"none"` whenever `autonomy === "autopilot"`, regardless of config. Plan and Release gates are therefore satisfied by work and fresh evidence alone, and a passing gate is auto-advanced by step 4. The Autopilot agent is registered with a single allow-all permission rule, and the release permission hook returns `allow` (not `ask`) once release preconditions pass in an autopilot run. Approval forms are a guided-run mechanism only.

## Approval handling (guided runs)

`approvalsFor(run)` is `"gates"` only for guided runs when configured; autopilot runs always use `"none"`.

- `advance` forward with `approvals: "gates"` and a failing approval check:
  - if the same gate is already pending → "waiting" (no duplicate form);
  - if non-approval checks fail → gate-failed message;
  - for Release, the `release-evidence` check is excluded from the blockers for requesting approval, because the outcome is only recorded after publishing;
  - otherwise create a form via `session.form.create` with fields `decision` (string with `approve`/`reject` options, required) and `notes` (optional string). The form metadata carries the gate and full summary because `Form.CreatePayload` accepts only `id`, `title`, `metadata`, `fields`.
  - If form creation fails, the run still enters `awaiting-approval` without a `formID`; `/lifecycle approve|reject` collect the decision.
- Event subscription handles `form.replied` (`{ id, sessionID, answer }`) and `form.cancelled` (`{ id, sessionID }`). Unknown forms are ignored.
- `applyApproval` shares logic between form replies and `/lifecycle approve|reject`. It records `{ decision, notes, at, source }`, clears pending state, and:
  - rejection → persist and prompt the model with the feedback;
  - approval with a passing gate → transition now and prompt the next phase;
  - approval with a still-open gate (typically Release waiting for release evidence) → persist and prompt the model to finish the release work.

## Hooks and adapters

`OpenCodeHost` wraps:

- `session.switchAgent` for automatic mode switching in guided runs and for selecting `lifecycle-autopilot` once at autopilot start/resume (`autoSwitchAgent`);
- `session.instructions.entry.put/remove` for durable `<context key="lifecycle">` injection, with a `session.hook("context")` fallback if the entry API is unavailable or throws;
- `session.form.create/cancel`;
- `session.prompt` (delivery `steer`) for command notices and resume/approval prompts;
- `session.synthetic` (fallback `session.prompt`) for idle continuations;
- `session.get` to walk `parentID` chains so subagent tool calls and tool hooks map back to the root session's run;
- `captureSnapshot` and `resolveVerifyCommands`.

Hook registrations:

| Hook | Handler | Behavior |
| --- | --- | --- |
| `session.hook("context")` | plugin.ts | Injects cached context text only when instruction entries are unavailable. |
| `session.hook("experimental.idle")` | plugin.ts | Calls `service.handleIdle(event.sessionID, event.background)`. If registration fails on an older runtime, `session.idle` events call `handleIdle(sessionID, [])` as a fallback. |
| `tool.hook("execute.after")` | plugin.ts | Calls `service.observeTool`. For `shell` tool calls during Verify/Release, matches the command against required verification commands and records observed evidence (pass/fail from tool status or a detected non-zero exit line, with duplicate suppression). |
| `permission.hook("evaluate")` | plugin.ts | Calls `service.evaluatePermission`. For shell commands matching `releaseCommandPatterns` while an unfinished run is bound to the session: denies unless in Release with green pre-release checks; when ready, returns `ask` for guided runs (with recorded approval) or `allow` for autopilot runs. |
| `ctx.event.subscribe` | plugin.ts | Dispatches `form.replied` / `form.cancelled` (and `session.idle` if the idle hook is unavailable). |

OpenCode only invokes permission hooks for decisions that were not explicitly denied by configuration, so the guard adds restrictions on top of allow/ask rules and never overrides an explicit deny.

## Tool

`lifecycle` is a single JSON-schema tool with a discriminated-by-`action` design. `dispatchLifecycleTool` maps actions to service methods and catches `LifecycleError` into readable `Error: ...` content instead of failing the tool call.

## Concurrency and idempotency

- All service mutations are serialized by the promise queue. `tool.execute.after` and idle hooks `await` their service calls.
- `writeRunState` writes each file to a unique temp name then renames it atomically.
- Duplicate autopilot continuations cannot happen from double idle hooks because state is persisted synchronously within one queued operation.
- Observed evidence duplicate suppression checks the most recent evidence for the same name/command/status/snapshot.

## Cleanup

The cleanup returned from `setup` disposes each registration (agents, tool, commands, hooks), aborts the event subscription controller, and is idempotent against partial setup failures.

## Compatibility notes (OpenCode 2.4.5)

Live end-to-end checks on OpenCode 2.4.5 verified:

- plugin loading from a local path (`package.json` main → `dist/plugin.js`);
- agent registration and per-phase mode switching (guided); single-agent autopilot (no switches after start);
- `<context key="lifecycle">` instruction entries (`session.instructions.entry.put`);
- the `lifecycle` tool through Code Mode (`execute`);
- idle hook synthetic continuation (`session.synthetic`) after a turn that stopped early;
- approval form creation (`session.form.create` requires the payload without a top-level `description`; the summary is placed in `metadata` and field descriptions);
- `form.replied` handling → approval recorded → automatic transition and resume prompt (guided);
- observed shell verification evidence via `tool.hook("execute.after")`;
- `/goal` and `/lifecycle pause` commands through the session command API;
- single-agent autopilot on `v0.2.0`: a full `released`-target run stayed in `lifecycle-autopilot` for all 31 turns, produced no approval forms and no mode switches, auto-advanced/advanced through Plan → Build → Verify → Review → Release → Done, and captured observed shell evidence.


## Cross-plugin RPC and Durflow integration

`src/rpc.ts` defines a portable plain-JSON RPC contract (`id: "opencode-lifecycle"`, methods `list`, `get`, `status`, `start`) and `registerLifecycleRpc(ctx, service)`, which registers it via `ctx.rpc.register` when the runtime provides cross-plugin RPC. `plugin.ts` registers it during setup with `safeRegister`, so the returned registration is disposed during cleanup; missing `ctx.rpc` is logged at debug level and never fails setup.

- `list({ status? })` → `{ runs: RunState[] }` from `service.listProjectRuns()` (newest updated first).
- `get({ runId })` → `{ found, run? }` from `service.getProjectRun(runId)` (run ids are validated; invalid/unsafe ids return `found: false`).
- `status({ sessionID })` → `{ text }` from `service.status(sessionID)`.
- `start({ sessionID, goal, target?, autonomy?, title? })` → `{ ok, existing?, run?, message?, error? }` from `service.startRunFromExternal(...)`. If the session already has an active/awaiting run with the same goal, the existing run is returned (`existing: true`, no duplicate prompt). Otherwise the run is created and an initial prompt is sent to the session so Autopilot starts working. Errors are returned in the envelope (`ok: false, error`) rather than thrown across RPC.

The Durflow plugin (`opencode-durflow`) reads lifecycle `state.json` files for its dashboard/API and calls this RPC contract (with a matching definition) to create background sessions and start runs; its `ctx.lifecycle.start` and `ctx.lifecycle.wait` primitives checkpoint the session id, lifecycle run id and polling progress in the Durflow journal.

