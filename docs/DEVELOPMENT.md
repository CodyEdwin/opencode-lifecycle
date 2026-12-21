# Development

## Requirements

- [Bun](https://bun.sh) 1.2+ (build, tests, type checking, publishing)
- Git (snapshot freshness and tests)
- OpenCode V2 for manual end-to-end checks

## Setup

```bash
bun install
bun run typecheck
bun test
bun run build
```

| Script | What it does |
| --- | --- |
| `bun test` | Runs all unit/integration tests (`tests/*.test.ts`). |
| `bun run typecheck` | `tsc --noEmit` across `src` and `tests`. |
| `bun run build` | Bundles `src/plugin.ts` to `dist/plugin.js` (ESM, bun target, packages external) and emits `.d.ts` files. |
| `bun run build:types` | Type declarations only. |
| `bun run prepack` | Runs the build before packing/publishing. |

No runtime dependencies are shipped; `@opencode/plugin` is a dev dependency used only for types (the plugin exports a plain object implementing the `Plugin` interface).

## Source map

- `src/engine/` — pure domain logic. No OpenCode or filesystem imports. Covered by `tests/engine.test.ts`.
- `src/store/snapshot.ts` — workspace snapshot hashing. Covered by `tests/snapshot.test.ts` (real git repos + non-git dirs).
- `src/store/run-store.ts` — atomic writes, artifact rendering, run listing/reading.
- `src/config.ts` — config merge, verification auto-detection, release/verify command matchers. Covered by `tests/config.test.ts`.
- `src/service.ts` — `LifecycleService`, the orchestration core. Covered by `tests/service.test.ts` using `FakeHost`.
- `src/opencode-host.ts` + `src/plugin.ts` — OpenCode adapter and registrations. Covered by `tests/plugin.test.ts` using `makeFakeOpencode`.
- `src/tool.ts`, `src/agents.ts`, `src/prompts.ts`, `src/artifacts.ts` — schema, modes, prompts, Markdown rendering.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the full design.

## Testing strategy

1. **Engine tests** construct `RunState` objects directly and check every gate check, transition rule, freshness rule, and id helper.
2. **Snapshot tests** initialize real temporary git repositories, verify HEAD/diff/untracked hashing, and confirm artifact writes do not change the hash.
3. **Service tests** use `FakeHost` (in-memory forms, prompts, continuations, switchAgent, instructions, controllable snapshot/clock/verify commands) and drive full flows:
   - plan → approval form → build → verify → review → release → operate → done;
   - rejections, cancellations, form failure fallback;
   - stale evidence after edits/commits;
   - debug loops and archived rounds;
   - autopilot idle auto-advance, continuations, stall/budget/time blocking, pause/resume;
   - observed verification capture and release permission guards;
   - every slash command handler.
4. **Plugin tests** build an in-memory OpenCode `ctx` and exercise registration, cleanup, tool dispatch, commands, idle hook, event handling, tool hook, permission hook, and context fallback.

Keep tests deterministic: `FakeHost` uses a fixed clock (`2026-01-01T00:00:00Z`) unless a test advances it, and a controllable snapshot object instead of the filesystem.

## Manual end-to-end check with a real OpenCode runtime

This is how the plugin was validated against OpenCode 2.4.5. Use a throwaway project.

```bash
rm -rf /tmp/lc-e2e && mkdir -p /tmp/lc-e2e/.opencode
cd /tmp/lc-e2e
git init -q -b main && git config user.name Test && git config user.email test@example.com
cat > opencode.json <<'EOF'
{ "$schema": "https://opencode.ai/config.json", "plugins": ["/absolute/path/to/opencode-lifecycle"] }
EOF
cat > .opencode/lifecycle.json <<'EOF'
{ "approvals": "none", "verifyCommands": [{ "name": "test", "command": "true" }], "loop": { "maxContinuations": 10, "maxStalled": 3 } }
EOF
echo "# E2E" > README.md && git add . && git commit -q -m init
opencode run --agent lifecycle-autopilot -m <provider/model> \
  "Goal: create x.txt containing 'x'. This is an implemented-target task: use the lifecycle tool and finish the run."
cat .opencode/lifecycle/runs/*/state.json
```

What to verify:

- `phase` ends at `review` and `status` is `done` for `--target implemented` runs (final phase depends on target).
- All agent headers in the output show `> lifecycle-autopilot` (no switches to Plan/Build/Verify/...).
- `approvals` is `{}` and `pendingApproval` is absent even when `.opencode/lifecycle.json` sets `"approvals": "gates"`.
- `transitions` show forwards through the phases; evidence includes `source: "observed"` entries for configured checks that were run through the shell tool during Verify.
- `dist/plugin.js` is loaded (see the OpenCode server log: `msg="loading plugin" ... entrypoint=.../dist/plugin.js`).
- `[opencode-lifecycle]` error/warn lines do not appear.

Approval form check: set `"approvals": "gates"` in a fresh project directory (the config is read at plugin load; use a new directory to guarantee a fresh instance), start a guided `/goal`, wait for the plan phase to advance, and fetch the form:

```bash
opencode api get /api/session/<sessionID>/form
opencode api post /api/session/<sessionID>/form/<formID>/reply \
  --data '{"answer":{"decision":"approve","notes":"Looks good"}}'
```

The run should record the approval and move to Build.

Idle continuation check: in a fresh project, create a session at that location (`POST /api/session` with `location.directory`) and send `/goal --target implemented <goal>` through `POST /api/session/<id>/command`. If the model's first reply ends the turn early, the context should show a `synthetic` message `Autopilot continuation #1 ...` and `counters.continuations` should increase.

To stop a live autopilot test: `opencode api post /api/session/<id>/command --data '{"name":"lifecycle","text":"pause"}'`.

## Adding or changing a gate check

1. Add the check in `evaluateGate` (`src/engine/gates.ts`) with a stable `id`, human label, `kind`, and actionable `detail`.
2. Add or update engine tests for pass/fail/stale cases.
3. If the check is excluded from approval-request blockers (like `release-evidence`), update `readyForApproval` and `advanceInternal` in `src/service.ts`, and add a service test.
4. Update [docs/LIFECYCLE.md](docs/LIFECYCLE.md) and the gate table in [README.md](README.md).

## Adding a phase or mode

1. Add the phase to `PHASES` in `src/engine/types.ts`.
2. Add metadata + agent id/color in `PHASE_META` (`src/engine/phases.ts`) and update `requiredPhases`/`nextPhase`/`allowedTargets` and `tests/engine.test.ts`.
3. Add a gate branch in `evaluateGate`.
4. Add a custom agent definition to `modeDefinitions` (`src/agents.ts`), its prompt to `AGENT_PROMPTS` and phase guidance to `PHASE_GUIDANCE` (`src/prompts.ts`).
5. Update phase artifact rendering if the phase produces new state (`src/artifacts.ts`, `src/engine/format.ts`).
6. Update [docs/MODES.md](docs/MODES.md), [docs/LIFECYCLE.md](docs/LIFECYCLE.md), and README mode/gate tables.

## Adding a tool action

1. Extend the JSON schema and dispatch in `src/tool.ts`, and update the description.
2. Add a service method (serialized with `this.exclusive`) that validates input, mutates state, calls `this.persist`, and returns a `changeMessage`.
3. Cover it in `tests/service.test.ts` and `tests/plugin.test.ts`.
4. Document it in README and `docs/MODES.md` where relevant.

## Pitfalls to keep in mind

- **Autopilot is single-agent.** `switchForPhase` must return immediately for `autonomy === "autopilot"`; only `ensureRunAgent` selects `lifecycle-autopilot` at start/resume. `approvalsFor(run)` returns `"none"` for autopilot regardless of config. Do not add approval checks, ask rules, or env-read asks to the Autopilot agent — it intentionally has one allow-all rule. Guided runs keep per-phase mode switching, approvals, and confirmation prompts.
- **Never nest `exclusive`.** Public methods that call other public methods will deadlock. `startRun`, `handoff`, `advanceTool`, `status`, etc. wrap internal (`*Internal`) or non-serialized helpers; `commandGoal`/`commandLifecycle` are already inside `exclusive` and call `startRunInternal`, `handoffInternal`, `advanceInternal`, `approveInternal`, and `status` (non-serialized).
- **Form payload.** OpenCode's `Form.CreatePayload` has `additionalProperties: false` and only `id`, `title`, `metadata`, `fields`. Never add other top-level fields; put summaries in `metadata` and field descriptions.
- **Snapshot exclusion.** Artifact/state writes must never affect the snapshot. Keep lifecycle artifacts under `artifactDir`; the snapshot excludes it by path.
- **Approval ordering for Release.** Approval is requested before release evidence exists. `readyForApproval` and the approval-blocker filter in `advanceInternal` exclude `release-evidence`; the full `passed` gate still requires it.
- **Evidence is never auto-deleted.** Freshness is computed on read; stale evidence remains visible in artifacts and `status` with a stale marker.
- **Instructions fallback.** `session.instructions.entry.put` is preferred; keep the `context` hook fallback working for runtimes without it.
- **Runtime compatibility.** `@opencode/plugin` may be newer than the installed OpenCode server. Prefer feature checks (`typeof sessionApi.x === "function"`) and try/catch around optional hooks.
- **Config is read at plugin load.** Edits to `.opencode/lifecycle.json` need `/reload`/`opencode reload`.

## Release process

1. Ensure `bun run typecheck && bun test && bun run build` are green.
2. Update `CHANGELOG.md` and bump `package.json` + `PLUGIN_VERSION` in `src/plugin.ts`.
3. Update docs/AGENTS.md for any behavior changes.
4. Commit and push to GitHub; tag `vX.Y.Z`.
5. Publish to npm (`bun publish` or `npm publish`; `prepack` builds `dist/`). Requires npm authentication (`npm login` or `NPM_TOKEN`). For a brand-new package name, npm's staged-publishing flow first reserves `0.0.0-stage` and holds the submitted version until a maintainer approves it with 2FA on npmjs.com (Account → Staged Packages); after approval `latest` points at the new version.
6. Verify the published package (`npm view opencode-lifecycle version`, install it in a temp OpenCode project and check the server log shows `loading plugin id=opencode-lifecycle`).

The GitHub workflow in `.github/workflows/ci.yml` runs typecheck, tests, and build on pushes and pull requests. A tag-triggered publish workflow is included and requires an `NPM_TOKEN` repository secret.
