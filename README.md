# opencode-lifecycle

An OpenCode V2 plugin that turns a coding session into a complete, goal-driven software delivery lifecycle.

Built-in `Plan` and `Build` modes are great, but they are only two points in a much longer process. `opencode-lifecycle` adds the rest of the pipeline — **Plan → Build → Verify → (Debug) → Review → Release → Operate** — with durable state, real gates, fresh evidence, human approval checkpoints, and an **Autopilot** mode that keeps working until the goal is done instead of asking "should I continue?".

Tested against OpenCode `2.4.5` and `@opencode/plugin` `2.5+`.

## Why

- **One goal, many phases.** Every run carries a goal and a definition of done (`implemented`, `released`, or `operated`). The plugin knows what phase you are in, what must be true to leave it, and what comes next.
- **Gates that actually gate.** Evidence is tied to a workspace snapshot (git HEAD + working-tree hash). Edit a file after running tests and that test evidence becomes stale — the Verify/Release gate blocks until you re-run it.
- **No more "should I continue?"** Autopilot is one agent for the whole run. It never switches modes, never opens approval forms, and never stops for permission prompts. It continues when the model finishes a turn early, auto-advances when a gate passes, and stops only when the goal is reached, it is genuinely blocked, a budget runs out, or the user pauses/interrupts.
- **Safe publishing.** Guarded release commands (`npm publish`, `git push`, deploys, …) are blocked outside a satisfied Release phase and until preconditions pass; Autopilot then proceeds without a prompt, while guided runs require approval and confirmation. A fresh release outcome must be recorded before a run can finish.
- **Resumable and auditable.** State and Markdown artifacts live in `.opencode/lifecycle/runs/<runId>/` — resumable across sessions, inspectable, diffable, and usable as handoff notes.

## Install

```jsonc title="opencode.jsonc"
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-lifecycle"]
}
```

Or load a local checkout while developing:

```jsonc
{
  "plugins": ["/absolute/path/to/opencode-lifecycle"]
}
```

Build the plugin first when loading from source: `bun install && bun run build`.

OpenCode reloads configuration live. After editing `.opencode/lifecycle.json`, run `/reload` (or `opencode reload`) so the plugin re-reads its options.

## Quick start

Start an autopilot run from any session:

```text
/go Ship a JSON-to-CSV CLI with tests, docs, and a publishable package
```

By default this is an **Autopilot** run with target `released`. Useful variants:

```text
/go --target implemented Add a --verbose flag to the CLI
/go --guided --target implemented Refactor the parser
```

Prefer picking a mode? Select **Autopilot** in the agent picker and describe the goal.

Autopilot is a **single mode**: once started, the session stays on `lifecycle-autopilot` for the entire run. Plan, Build, Verify, Debug, Review, Release and Operate are internal checkpoints — the agent never switches to Plan/Build/Verify/... modes and never asks for approval or permission. Use `--guided` (or select the individual phase modes) when you want human checkpoints.

### Modes

| Mode | Agent ID | What it does |
| --- | --- | --- |
| **Plan** (built-in) | `plan` | Clarify the goal, write the brief, criteria, tasks and approach, then request approval. Read-only on source. |
| **Build** (built-in) | `build` | Implement the approved tasks in small slices and update the task board. |
| **Verify** | `lifecycle-verify` | Independently run required checks, record fresh evidence, route failures to Debug. Cannot edit files. |
| **Debug** | `lifecycle-debug` | Reproduce the failure, isolate the root cause with evidence, record a fix plan. |
| **Review** | `lifecycle-review` | Read-only review of the real diff for correctness, security, tests and maintainability with triaged findings. |
| **Release** | `lifecycle-release` | Finalize docs/version, pass the release gate, request approval, publish/deploy when supported, verify the outcome. |
| **Operate** | `lifecycle-operate` | Confirm the released result in operation and capture follow-ups. Read-only on source. |
| **Autopilot** | `lifecycle-autopilot` | One autonomous agent that owns the whole lifecycle itself: full workflow built into its prompt, never switches modes, no approval forms, no permission prompts. |

Custom modes are registered via the plugin API and are also usable as subagents (`mode: all`) except Autopilot, which is a primary mode. Built-in Plan and Build are reused untouched — the lifecycle context is injected into the session, so there is no prompt duplication. The individual phase modes are used by **guided** runs (and manually); **Autopilot** handles everything in one agent.

### Commands

| Command | Purpose |
| --- | --- |
| `/goal [--target implemented\|released\|operated] [--guided] <goal>` | Start a lifecycle run. Autopilot is the default. |
| `/lifecycle status` | Show run, phase, gate checklist, tasks, criteria, evidence, next step. |
| `/lifecycle next` | Advance when the gate passes, or tell the agent to fix what is missing. |
| `/lifecycle back <phase> <reason>` | Loop back to an earlier phase (reason required). |
| `/lifecycle approve [notes]` / `/lifecycle reject [notes]` | Answer a plan or release approval gate manually. |
| `/lifecycle pause` / `/lifecycle resume [runId]` | Stop/continue autopilot, or attach a run to a new session. |
| `/lifecycle handoff` | Write `handoff.md` and show resume notes. |
| `/lifecycle list` / `/lifecycle abandon [reason]` / `/lifecycle help` | Housekeeping. |

### The `lifecycle` tool

The model updates all state through one tool (`lifecycle`) with actions:

`status`, `start`, `plan`, `task`, `criterion`, `evidence`, `root_cause`, `finding`, `decision`, `advance`, `block`, `handoff`.

Every mutation writes `state.json` and re-renders the Markdown artifacts, then refreshes the session's `<context key="lifecycle">` instructions.

## How Autopilot keeps going

Autopilot is a single agent + state + a plugin loop:

1. `/goal` (or selecting Autopilot) switches the session to `lifecycle-autopilot` **once**. It never switches again. Phase changes only update the injected `<context key="lifecycle">` guidance; the model stays in Autopilot and keeps going.
2. Autopilot runs are **fully autonomous**. Human approval gates (Plan/Release) are skipped for autopilot runs, and the Autopilot agent has a single allow-all permission rule (no env-read or release prompts). The release guard still blocks guarded publish/deploy commands until release preconditions are green, then returns `allow` so they run without asking.
3. When the session is about to go idle (`experimental.idle` hook), the plugin checks the run:
   - gate passed → auto-advance to the next phase and continue;
   - gate not passed → admit a synthetic continuation prompt describing the open gate checks.
4. Runs stop automatically when:
   - the definition of done is reached (a final report is requested);
   - the agent calls `lifecycle` action `block` with a concrete question;
   - the continuation budget, stall limit, or time budget is exhausted (status becomes `blocked`, and the model is asked to report why);
   - the user pauses the run or interrupts the session.

The session context and the Autopilot prompt both tell the model not to ask whether to continue or for permission, and the injected continuation repeats the current gate checklist so the model always knows the next concrete step. Approval forms never pause an Autopilot run — they exist only for guided runs.

Default budgets: 100 continuations, 6 stalled continuations without state or workspace progress, 480 minutes. All configurable.

## Lifecycle and gates

```
Plan -> Build -> Verify -> Review -> Release -> Operate -> Done
                    |         |
                    v         v
                  Debug --> Build   (reason required; returns to Build with the fix plan)
```

| Leaving | Gate requires |
| --- | --- |
| Plan | Goal, brief, plan summary, ≥1 acceptance criterion, ≥1 task, human approval (guided runs when enabled). |
| Build | Every task done, or skipped with a reason. |
| Verify | Fresh passing evidence for every required check (`test`, `typecheck`, `lint`, `build`, or configured commands); at least one fresh passing check when none are detected. |
| Debug | Recorded symptom, root cause and reproduction. |
| Review | Fresh passing review evidence and no open findings; blocker/major findings cannot be accepted. |
| Release | All acceptance criteria met, all tasks done, fresh Verify evidence, fresh Review evidence, recorded release outcome, human approval (guided runs when enabled). |
| Operate | Fresh operational check evidence and no open blocker/major issues. |

Definitions of done:

- `implemented` — Plan, Build, Verify, Review.
- `released` (default) — adds Release.
- `operated` — adds Operate.

Evidence only counts for the workspace snapshot it was recorded on. Lifecycle artifacts are excluded from the snapshot, so recording evidence never makes itself stale. Any edit to tracked/untracked project files (or a new commit) makes earlier command/review/release evidence stale.

Approval flow (guided runs only): when `advance` would leave Plan or Release and everything else is ready, the plugin opens a structured approval form in the session and sets the run to `awaiting-approval`. Answering the form records the decision through `form.replied` events, advances (Plan) or resumes release work (Release), or sends rejection feedback back to the model. If forms are unavailable, `/lifecycle approve` and `/lifecycle reject` work the same way. **Autopilot runs skip approval gates entirely** — they are evidence-gated and never stop for a human decision.

## Release guard

When a run is bound to the session, shell commands matching `releaseCommandPatterns` (default: `git push*`, `npm/pnpm/yarn/bun publish*`, `gh release create*`, `docker push*`, `kubectl apply*`, `terraform apply*`, common deploy CLIs, …) are intercepted by the permission hook:

- denied outside the Release phase;
- denied in Release until criteria/tasks/verification/review are green;
- **guided runs:** also require recorded human approval and escalate to a confirmation prompt once preconditions pass;
- **Autopilot runs:** once preconditions are green the guard returns `allow`, so publishing/deploying proceeds without a prompt.

Command matching is a practical guardrail for cooperative agents, not a sandbox — combine it with OpenCode permissions and your own release credentials policy. Explicit `deny` permission rules in OpenCode configuration are always final.

## Artifacts

```
<project>/.opencode/lifecycle/runs/<runId>/
  state.json         machine state (source of truth)
  brief.md           problem, constraints, non-goals
  plan.md            approach, criteria, tasks
  tasks.md           task board
  decisions.md       recorded decisions
  verification.md    evidence table with fresh/stale markers
  debug.md           debug rounds
  review.md          findings + review evidence
  release.md         release approvals and outcome
  operate.md         operational checks
  handoff.md         written by handoff / /lifecycle handoff
```

Add `.opencode/lifecycle/` to `.gitignore` if you want artifacts local-only; commit it if you want an audit trail.

## Configuration

Project file `<project>/.opencode/lifecycle.json` (read at plugin load; `/reload` after editing), overridden by plugin options in `opencode.jsonc`:

```jsonc
{
  "artifactDir": ".opencode/lifecycle",
  "approvals": "gates",            // "gates" | "none" (guided runs; autopilot never asks)
  "autoSwitchAgent": true,
  "verifyCommands": "auto",        // "auto" or [{ "name": "test", "command": "bun test" }]
  "captureObservedCommands": true,
  "releaseCommandPatterns": ["git push*", "npm publish*"],
  "loop": { "maxContinuations": 100, "maxStalled": 6, "maxRunMinutes": 480 }
}
```

See [docs/CONFIGURATION.md](docs/CONFIGURATION.md) for the full reference and auto-detection rules.

## Durflow integration

`opencode-lifecycle` works alongside [`opencode-durflow`](https://github.com/CodyEdwin/opencode-durflow) (Temporal-style durable execution for AI agents in OpenCode).

- **Lifecycle RPC (since 0.3.0).** The plugin registers an OpenCode cross-plugin RPC contract with id `opencode-lifecycle` and four methods: `list`, `get`, `status`, and `start`. `start` launches an Autopilot lifecycle run on a session and is idempotent per `(sessionID, goal)`, so retries never create duplicate runs. Registration is feature-detected: runtimes without `ctx.rpc` keep working normally.
- **In the Durflow dashboard.** When both plugins are installed, Durflow adds a **Lifecycle** view that lists lifecycle runs (phase, autonomy, target, task/criteria progress), shows full run detail (tasks, criteria, evidence, findings, decisions, transitions and Markdown artifacts), and can start a new Lifecycle run directly from the UI. Reading lifecycle state works with `opencode-lifecycle` 0.2.0+; starting runs from Durflow requires 0.3.0+.
- **From Durflow workflows.** `ctx.lifecycle.start()` and `ctx.lifecycle.wait()` are durable primitives, and the built-in `durflow/lifecycle-run` workflow launches a Lifecycle run in a child session and durably waits for its result (surviving crashes and restarts).
- **From the `durflow` tool and CLI.** `durflow` tool `action: "lifecycle"` (optional `goal` to start, `lifecycleRunId` to inspect) and `durflow lifecycle` / `durflow lifecycle-start` expose the same integration from the terminal.

> Enable only one copy of `opencode-lifecycle` in OpenCode (do not list both the npm package globally and a local checkout in a project): plugins are identified by id, and a duplicate id can cause the 0.3.0 copy (with RPC) to be skipped.

Enable both plugins in `opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-lifecycle", "opencode-durflow"]
}
```

## Documentation

- [docs/LIFECYCLE.md](docs/LIFECYCLE.md) — phases, gates, transitions, loops, evidence freshness, approvals.
- [docs/MODES.md](docs/MODES.md) — every mode, its permissions, prompt, and when to use it.
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — internals: engine, store, service, hooks, autopilot loop.
- [docs/CONFIGURATION.md](docs/CONFIGURATION.md) — all configuration fields and examples.
- [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) — setup, tests, manual end-to-end checks, extension guide.
- [AGENTS.md](AGENTS.md) — guide for AI agents contributing to this repository.
- [CONTRIBUTING.md](CONTRIBUTING.md) — contribution workflow.
- [CHANGELOG.md](CHANGELOG.md) — release history.

## Development

```bash
bun install
bun test
bun run typecheck
bun run build
```

## License

MIT © ReichArch
