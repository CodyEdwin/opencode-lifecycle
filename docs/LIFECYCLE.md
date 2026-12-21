# The lifecycle

A **run** is a durable work item with a goal, a definition of done, a task board, acceptance criteria and recorded evidence. A session is bound to one active run at a time; the current phase determines which mode should be working and what must be true before moving on.

## Definitions of done (targets)

| Target | Required phases |
| --- | --- |
| `implemented` | Plan → Build → Verify → Review → Done |
| `released` (default) | Plan → Build → Verify → Review → Release → Done |
| `operated` | Plan → Build → Verify → Review → Release → Operate → Done |

`Debug` is an off-lane phase that can be entered from Build, Verify, Review, Release, or Operate and always returns to Build (or Plan when the design itself is wrong). Plan can be re-entered from any phase to replan.

## Phases and gates

Every transition has a direction:

- **Forward** (`advance` without `to`, or the immediate next phase) requires the current phase's gate to pass.
- **Backward / debug / replan** (`to` any other allowed phase) skips the current gate but requires a non-empty `reason`.
- Forward transitions never skip a phase. For example Plan cannot jump to Release.

### Plan

Gate to leave:

- goal recorded;
- `brief` non-empty;
- `summary` (approach) non-empty;
- at least one acceptance criterion;
- at least one task;
- plan approval by a human in guided runs when `approvals: "gates"` (autopilot runs skip approval).

Editing the plan (brief/summary/criteria/task structure) after approval is recorded — or while an approval form is pending — invalidates that approval and cancels the pending form.

### Build

Gate to leave:

- at least one task exists;
- no task is `todo` or `doing`;
- every `skipped` task has a reason in `detail`.

Adding a task while in Plan invalidates plan approval. Adding tasks during Build is normal and does not.

### Verify

Gate to leave:

- for every required verification command (from config or auto-detected): the latest evidence for that command name is `pass`, and its snapshot matches the current workspace;
- when no commands are detected: at least one fresh `pass` evidence of kind `command`, `check`, or `manual`.

Required commands are auto-detected from `package.json` scripts (`test`, `typecheck`/`types`, `check`, `lint`, `build`), using the repository's package manager, with Makefile targets as a fallback (`test`, `check`, `build`). See [CONFIGURATION.md](CONFIGURATION.md).

Verify agent runs are captured automatically through the `execute.after` tool hook when a shell command matches a required command (`bun run test`, `bun test`, `npm run lint`, chained commands like `true; echo ...`, ...). Explicit `lifecycle` action `evidence` records anything else.

### Debug

Entering Debug requires a reason (the symptom). The transition creates a debug round; earlier rounds move to `debugHistory`.

Gate to leave Debug:

- symptom recorded;
- root cause recorded (`action=root_cause summary=...`);
- reproduction or failing regression test recorded (`action=root_cause reproduction=...`).

Debug hands back to Build with the fix plan; Build implements the fix and regression test. Re-entering Debug from Build/Verify/Review/Release is how loops work.

### Review

Gate to leave:

- the latest `kind=review` evidence is `pass` and fresh for the current workspace;
- there are no open findings;
- no `blocker` or `major` finding was marked `accepted` (blocker/major findings must be `resolved`; only `minor`/`nit` may be accepted with rationale).

When review finds issues, the reviewer leaves them open and transitions back to Build (or Plan for design flaws) with a reason. The open-findings check does not block that backward transition. After fixes, Build → Verify → Review runs again, and the previous review evidence is stale.

### Release

In guided runs, release approval is requested **before** the publish/deploy happens, but the release outcome is recorded **after** it. Autopilot runs skip the approval step entirely and go straight from green preconditions to release actions. Therefore, when approval is required (`guided` + `approvals: "gates"`), requesting it (`advance`) requires every check except the release outcome to pass:

- all acceptance criteria `met` (with evidence references);
- all tasks done or skipped with a reason;
- fresh passing Verify checks;
- fresh passing Review checks with no open findings;
- approval check not yet satisfied.

If preconditions fail, `advance` returns the failing checks instead of opening a form. If they pass, a release approval form is opened and the run enters `awaiting-approval`. (Autopilot runs never take this branch: `approvalsFor(run)` is `none` for autopilot.)

After approval, the Release agent performs the project's real release actions, verifies them, records `kind=release` evidence with `status=pass`, and calls `advance` again. The gate that finishes Release checks:

- all of the above preconditions;
- release approval recorded as `approved` (guided runs only);
- latest `kind=release` evidence is `pass` and fresh.

The guarded shell permission hook uses the same preconditions: release commands are denied outside Release and denied until tasks/criteria/verification/review are green. Then:

- **guided runs:** approval must be recorded, and the command is escalated to a confirmation prompt (`ask`);
- **autopilot runs:** no approval is needed and the hook returns `allow`, so publishing/deploying proceeds without a prompt.

A project with no publish/deploy target is not forced to invent one: the release outcome can state that there is no publish target, along with whatever finalization (commit, tag, release notes) happened.

### Operate

Gate to leave:

- at least one fresh `pass` evidence was recorded in the Operate phase;
- no open `blocker` or `major` findings.

Operational problems route back to Debug (urgent) or Plan (next iteration) and never patch code directly in Operate.

## Approvals

Human approval gates exist for **guided runs** when `approvals` is `"gates"` (default). **Autopilot runs are fully autonomous and never open approval forms or enter `awaiting-approval`.**

Guided approval flow:

1. `advance` creates a form (title, summary in metadata, decision field with Approve/Reject options, optional notes) and sets `pendingApproval`, status `awaiting-approval`.
2. The form belongs to the session. The user's reply arrives as a `form.replied` event; `form.cancelled` pauses the run.
3. On approval of Plan: the transition to Build happens immediately, the agent switches to Build, and a prompt tells the model to continue.
4. On rejection: the decision and notes are recorded, the run stays in the current phase, and a prompt asks the model to address the feedback and request approval again. Re-requesting opens a new form.
5. On approval of Release: the run stays in Release; a prompt tells the model to perform the release actions, verify, record release evidence, and advance.

Forms are optional infrastructure: if the host cannot create one, the run still enters `awaiting-approval` without a form ID and the user can run `/lifecycle approve` or `/lifecycle reject`. Those commands record the same approval with `source: "command"`.

Autopilot runs evaluate every gate with `approvals: "none"`, so Plan and Release gates depend only on work and fresh evidence. `/lifecycle approve` / `reject` have nothing to approve in an autopilot run.

## Evidence freshness

Each snapshot is `{ head, dirtyHash, at }`:

- `head` is `git rev-parse HEAD` when available;
- `dirtyHash` hashes `git diff --binary HEAD`, content hashes of untracked files, and the lifecycle artifact directory is excluded;
- in a non-git directory a bounded content hash of the workspace is used, excluding common build/vendor directories and the artifact directory.

An evidence record stores the snapshot captured at the moment it was recorded. It is **fresh** when head and dirty hash both match the current workspace. Any project edit, untracked file change, stage or new commit makes earlier evidence stale. Recording evidence, state updates, and rendered artifacts never change the snapshot because the artifact directory is excluded.

Implications:

- Verify evidence must be re-run after fixes.
- Review evidence must be re-recorded after any code change.
- Release evidence must be recorded last (or re-recorded if finalization touches files).
- Old failing evidence for an optional check does not block gates; only required checks' latest evidence and required review/release/operate evidence are evaluated.

## Transitions reference

| From | Allowed `to` |
| --- | --- |
| plan | build, debug |
| build | verify, debug, plan |
| verify | review, debug, plan, build |
| debug | build, plan |
| review | release (or done for `implemented`), debug, plan, build, verify |
| release | operate (or done for `released`), debug, plan, build, verify, review |
| operate | done, debug, plan, build, verify, review, release |

Notes:

- `to` must be one of the allowed targets; anything else returns an error listing allowed targets.
- Entering `plan` clears plan and release approvals.
- Entering `build`, `verify`, `debug` or `review` clears release approval.
- Crash recovery: state is written atomically (`state.json.tmp` → rename) before artifacts are re-rendered.

## Handoff and resume

`handoff` (tool action or `/lifecycle handoff`) writes `handoff.md` containing the goal, status, gate checklist, tasks, criteria, findings, recent evidence and decisions, and returns it.

To continue in a new session:

```text
/lifecycle resume [runId]
```

Without a run id, resume uses the session's bound run, then the latest active run, then the latest paused/blocked run. With a run id it attaches that run to the current session, selects the run's mode (Autopilot for autopilot runs, the current phase mode for guided runs), and writes the lifecycle context instructions for the new session. Old sessions remain intact; the run's `sessionID` points at the newest session.
