# Modes

`opencode-lifecycle` registers six custom agents and reuses the built-in `plan` and `build` agents. Custom modes keep OpenCode's default agent prompt (including environment/tool guidance) and add their role instructions via `Agent.Info.instructions`, so core behaviour is preserved.

**Autopilot is the single-agent path.** An autopilot run stays in `lifecycle-autopilot` from start to finish: phases are internal checkpoints, never mode switches. The phase modes below are used by **guided** runs (the plugin switches to them as phases change) or when you select them manually.

| Mode | Agent ID | Kind | Edit files? | Shell? | Registered |
| --- | --- | --- | --- | --- | --- |
| Plan | `plan` | primary (built-in) | plan artifacts only | permission-controlled | reused |
| Build | `build` | primary (built-in) | yes | yes | reused |
| Verify | `lifecycle-verify` | all (primary + subagent) | **no** (deny edit) | yes | custom |
| Debug | `lifecycle-debug` | all | yes (repro/instrumentation) | yes | custom |
| Review | `lifecycle-review` | all | **no** (deny edit) | yes (read-only checks) | custom |
| Release | `lifecycle-release` | all | yes (version/docs/changelog) | yes + guarded commands ask | custom |
| Operate | `lifecycle-operate` | all | **no** (deny edit) | yes | custom |
| Autopilot | `lifecycle-autopilot` | primary | yes | yes (single allow-all rule, no prompts) | custom |

Every custom agent starts from OpenCode's default permission base (allow all, sensitive `.env` reads ask) and appends its role-specific rules.

## Plan (`plan`, built-in)

Used automatically when a run enters the Plan phase. The plugin injects the phase guidance and gate checklist into the session, so the built-in Plan agent:

1. inspects the repository;
2. writes `brief`, `summary`, acceptance `criteria` and `tasks` with `lifecycle` action `plan`;
3. records important choices with `decision`;
4. calls `advance` when the plan is complete, which (in guided runs with approvals enabled) opens the plan approval form.

Built-in Plan's own safety (no edits to project source) is preserved. Artifacts are written by the plugin, not by edit tools, so they work in read-only Plan sessions.

## Build (`build`, built-in)

Used automatically in the Build phase. The injected context shows the task board, criteria and gate. Build:

- marks tasks `doing` and then `done` through the lifecycle tool;
- adds discovered tasks with `task`;
- records decisions and deviations;
- routes unclear failures to Debug with a reason;
- calls `advance` when all tasks are done or skipped with a reason.

## Verify (`lifecycle-verify`)

**Purpose:** independently prove the current workspace passes verification. No code edits.

- Read `status` to see required commands.
- Run every required command fresh.
- Record real results with `evidence` (`name`, `status`, `command`, `exitCode`, `summary`); observed runs of configured commands are also captured automatically.
- All pass → `advance`. Any fail → record fail evidence and `advance to=debug reason="<symptom>"` (or `to=build` for a trivial already-understood fix, with the reason explaining why).
- Missing tooling is a `block` with the exact dependency — never a fake pass.

## Debug (`lifecycle-debug`)

**Purpose:** find the true root cause with evidence before a fix.

1. Reproduce and capture it (`evidence name=reproduction status=fail`, add/identify a failing regression test where practical).
2. Test hypotheses with focused experiments.
3. Record `root_cause` with `summary`, `reproduction`, `fixPlan`.
4. `advance` to Build. If the design is wrong, `advance to=plan` with a reason.

Debug may edit files to add a reproduction test or temporary instrumentation, but the fix belongs in Build and follows the fix plan.

## Review (`lifecycle-review`)

**Purpose:** independent read-only review against the plan and actual diff.

- Inspect `git status`, tracked and untracked diffs, tests and acceptance criteria.
- Record findings with `finding` (`blocker | major | minor | nit`) with file/line detail where possible.
- Fixable findings stay open; `advance to=build` (or `to=plan` for design flaws) with a reason.
- When acceptable, record `evidence kind=review status=pass` and `advance`. Only minor/nit findings may be accepted with rationale.

Review is denied edit permission. It never "fixes" what it finds.

## Release (`lifecycle-release`)

**Purpose:** finalize, get approval, publish/deploy when supported, verify and record it.

- Follow existing project conventions (package manifest, changelog, tags, CI workflows); never invent a registry or deploy target.
- Finalization edits make prior evidence stale: re-run Verify checks so evidence is fresh again (and Review evidence must also be fresh; if code changed, go back through Verify/Review).
- In guided runs, `advance` requests release approval once criteria/tasks/fresh verification/fresh review are green. Stop and wait for the form. (Autopilot never uses this mode or approval forms.)
- After approval, run only the release actions the project supports, verify the result, record `evidence kind=release status=pass`, then `advance`.
- Failures are recorded honestly and either fixed through the lifecycle or reported with `block`.

Guarded shell commands (see `releaseCommandPatterns`) are asked to confirm when the release preconditions pass and denied otherwise.

## Operate (`lifecycle-operate`)

**Purpose:** confirm the released result works in operation and capture follow-ups.

- Read release evidence from `status`.
- Check health/smoke/install/CI using available tools and record evidence.
- Production issues become findings; urgent ones route `advance to=debug`, next-iteration ones `to=plan` (or stay as findings/handoff notes).
- When checks pass and no blocker/major is open, `advance` completes the run.

Operate is denied edit permission.

## Autopilot (`lifecycle-autopilot`)

**Purpose:** the single autonomous mode — "set it and go" until the ultimate end goal is reached.

Its prompt contains the **full workout** for every phase (Plan, Build, Verify, Debug, Review, Release, Operate), so it does not depend on switching to other agents. Select it in the mode picker and describe the goal, or use `/goal` from any session. If no run exists, the model calls `lifecycle action=start` with `autonomy=autopilot` (and `target=released` unless the user asked for a different scope).

What makes it autonomous:

- **One agent for the whole run.** `/goal` switches the session to `lifecycle-autopilot` once; phase changes never call `switchAgent`. The updated `<context key="lifecycle">` guidance tells the model what phase it is in and what the gate needs.
- **No approvals.** Autopilot runs are evaluated with approvals disabled: no plan form, no release form, no `awaiting-approval` state.
- **No permission prompts from the plugin.** Autopilot has a single allow-all permission rule (no env-read ask, no release-command ask). Once release preconditions are green, the release guard returns `allow` instead of `ask`.
- **Keeps going.** When the session is about to go idle, `handleIdle` either auto-advances a passed gate or injects a synthetic continuation describing the open gate checks. When `advance` changes phase mid-turn, the tool result tells the model to continue immediately with the new phase guidance rather than ending its turn.
- **Stops only for:** the definition of done, an explicit `block` with a concrete user-only question, an exhausted budget (continuations, stalls, time), or user pause/interrupt.

Autopilot is a primary-only mode (`mode: "primary"`). The underlying loop works on any session bound to an autopilot run (for example after `/lifecycle resume`), and resume re-selects the Autopilot mode.

## Guided mode

Any run with `autonomy: "guided"` (started with `/goal --guided` or `lifecycle action=start autonomy=guided`) uses the individual phase modes, human approval forms, and confirmation prompts for guarded release commands, but gets no automatic continuation or auto-advance. The session mode switches as phases change. The user drives progress with `/lifecycle next`, `/lifecycle back`, `/lifecycle approve|reject`, or by prompting the agent to call `advance`. This is the right choice when you want to review each phase yourself.

## Using a mode without a run

You can select Verify, Review, Debug, Release, or Operate directly and work ad hoc. The injected lifecycle context only appears when a run is bound to the session; the role instructions still apply. Calling `lifecycle` actions without a run returns a clear error telling the agent to start one (`action=start`) or attach one (`/lifecycle resume <runId>`).
