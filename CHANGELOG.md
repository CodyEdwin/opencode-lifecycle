# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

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
