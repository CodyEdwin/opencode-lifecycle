# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.3.0] - 2026-12-23

### Added

- **Cross-plugin RPC contract** (`opencode-lifecycle`): `list`, `get`, `status`, and `start` methods registered through OpenCode's `ctx.rpc.register` (plain JSON-schema portable definition, exported as `lifecycleRpcDefinition` / `registerLifecycleRpc`). Feature-detected and disposed on cleanup; runtimes without RPC keep working.
- **`LifecycleService.listProjectRuns()` / `getProjectRun(runId)`**: read-only project-wide inspection with validated run ids.
- **`LifecycleService.startRunFromExternal(input)`**: starts a run on a session, sends the initial Autopilot/Guided prompt, and is idempotent per `(sessionID, same goal)` so retries from another plugin never create duplicate runs.
- **Durflow integration**: Durflow's dashboard/API/tool/CLI can list, inspect and start Lifecycle runs, and Durflow workflows gain durable `ctx.lifecycle.start` / `ctx.lifecycle.wait` primitives plus the built-in `durflow/lifecycle-run` workflow.

### Tests

- 122 tests passing, including service external-start/idempotency, project inspection, RPC definition/registration/handlers, plugin RPC registration/cleanup, and graceful degradation without `ctx.rpc`.

## [0.2.0] - 2026-12-21

### Changed

- **Autopilot is now a single autonomous agent.** Autopilot runs stay in `lifecycle-autopilot` from start to finish; phase changes only update the injected phase guidance and never call `switchAgent`. No more being switched to Plan/Build/Verify/... mid-run.
- **Autopilot never asks for approval.** Human approval gates (Plan/Release forms, `awaiting-approval`) apply to guided runs only; autopilot runs evaluate every gate with approvals disabled and auto-advance/advance purely on work and fresh evidence.
- **Autopilot never asks for permissions from the plugin.** The Autopilot agent is registered with a single allow-all permission rule (no env-read asks, no release-command asks). The release guard still blocks guarded publish/deploy commands until release preconditions are green, then returns `allow` so the command runs without a prompt (guided runs keep `ask` + approval).
- **Autopilot `advance` keeps working in the same turn.** The tool result now says the phase changed, that the session remains in Autopilot, and to continue immediately with the new phase guidance — instead of asking the model to end its turn and wait for a mode switch.
- **Autopilot prompt is a self-contained full workflow.** It now includes the complete Plan → Build → Verify → Debug → Review → Release → Operate playbook, gate/evidence rules, and the "set it and go" autonomy contract directly in the agent instructions.
- `/lifecycle resume` re-selects the Autopilot mode for autopilot runs (guided runs resume in their phase mode). `status` shows approvals as not required for autopilot runs.
- Guided runs are unchanged: per-phase modes, approval forms, `/lifecycle approve|reject`, and confirmation prompts for guarded release commands.

### Validation

- 113 tests passing (new coverage for autopilot approval bypass, single-mode transitions, full autopilot released flow to done with zero forms/switches, autopilot release-command allow).
- Live-checked on OpenCode 2.4.5 with a released-target autopilot run: all 31 turns stayed on `lifecycle-autopilot`, no forms, no mode switches, Plan → Build → Verify → Review → Release → Done, observed shell evidence captured, release outcome recorded.

## [0.1.0] - 2026-12-21

### Added

- OpenCode V2 plugin `opencode-lifecycle` with full delivery lifecycle modes:
  - built-in `plan` and `build` reused with injected phase context;
  - custom modes `lifecycle-verify`, `lifecycle-debug`, `lifecycle-review`, `lifecycle-release`, `lifecycle-operate`, and primary-only `lifecycle-autopilot`.
- Durable run state with targets `implemented`, `released` (default), and `operated`; phases Plan → Build → Verify → Review → Release → Operate with a Debug loop and replanning back to Plan.
- Deterministic, snapshot-aware gates:
  - Plan: brief, approach, acceptance criteria, tasks, human approval;
  - Build: tasks done or skipped with reason;
  - Verify: fresh passing evidence for auto-detected or configured commands;
  - Debug: symptom, root cause, reproduction;
  - Review: fresh review evidence, no open findings, blocker/major findings cannot be accepted;
  - Release: criteria/tasks/fresh verify/fresh review, approval requested before publish, release outcome evidence required after;
  - Operate: fresh operational evidence and no open blocker/major issues.
- Evidence freshness tied to git HEAD + working-tree content hash, excluding lifecycle artifacts so persistence never self-invalidates evidence.
- Autopilot idle loop (`experimental.idle` hook) that auto-advances passing gates and admits synthetic continuations with open gate checks when the model ends its turn early.
- Autopilot guardrails: continuation budget, stalled-progress limit, wall-clock budget, pause/resume/abandon, `block` action, and interruption-safe behavior.
- Human approval forms for Plan and Release, plus `/lifecycle approve` / `/lifecycle reject` fallback and an automatic form-failure path.
- `lifecycle` tool with actions: `status`, `start`, `plan`, `task`, `criterion`, `evidence`, `root_cause`, `finding`, `decision`, `advance`, `block`, `handoff`.
- Commands: `/goal` (autopilot by default, `--target`, `--guided`) and `/lifecycle` (`status`, `next`, `back`, `approve`, `reject`, `pause`, `resume`, `handoff`, `list`, `abandon`, `help`).
- Automatic capture of observed verification shell commands during Verify and Release through the `execute.after` tool hook.
- Release command permission guard: denies guarded publish/deploy commands outside a satisfied Release phase and escalates to confirmation when the gate is ready.
- Durable session context via `<context key="lifecycle">` instruction entries, with a context-hook fallback.
- Configurable via `.opencode/lifecycle.json` and plugin options: artifact directory, approvals, agent switching, verify commands, observed capture, release command patterns, loop budgets.
- Markdown artifacts per run: `brief.md`, `plan.md`, `tasks.md`, `decisions.md`, `verification.md`, `debug.md`, `review.md`, `release.md`, `operate.md`, `handoff.md`.
- Comprehensive test suite (111 tests) using pure engine tests, real temporary git snapshots, an in-memory host, and a fake OpenCode plugin context.
- Validated live on OpenCode 2.4.5: autopilot completion, idle-hook continuation, approval form flow, observed shell evidence capture, and commands.
