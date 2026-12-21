# Configuration

Configuration is merged in this order (later wins):

1. built-in defaults;
2. project file `<project>/.opencode/lifecycle.json` (strict JSON);
3. plugin options in `opencode.jsonc`:

```jsonc
{
  "plugins": [
    {
      "package": "opencode-lifecycle",
      "options": {
        "approvals": "gates",
        "loop": { "maxStalled": 4 }
      }
    }
  ]
}
```

The project file is read when the plugin loads for a location. After editing `.opencode/lifecycle.json`, run `/reload` or `opencode reload` so the plugin re-reads it. Changing `opencode.jsonc` triggers a reload automatically.

An invalid JSON file is logged as a warning and defaults are used.

## Reference

| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `artifactDir` | `string` | `.opencode/lifecycle` | Directory (relative to the project, or absolute) holding `runs/<runId>/`. Excluded from workspace snapshots. |
| `approvals` | `"gates"` \| `"none"` | `"gates"` | Applies to **guided** runs only. When `"gates"`, leaving Plan forward and executing release actions require a human approval form; `"none"` makes guided gates evidence-only. **Autopilot runs always behave as `"none"`** (fully autonomous: no approval forms, release guard returns `allow` once preconditions pass). |
| `autoSwitchAgent` | `boolean` | `true` | Switch the session agent to the phase's mode on transitions (built-in `plan`/`build` or `lifecycle-*`). |
| `verifyCommands` | `"auto"` \| `{ name, command }[]` | `"auto"` | Required checks for the Verify gate. Explicit entries are used as-is. |
| `captureObservedCommands` | `boolean` | `true` | Record evidence automatically when a shell tool call matches a required verification command during Verify or Release. |
| `releaseCommandPatterns` | `string[]` | see below | Shell command patterns guarded by the release permission gate. `*` matches any characters. Guided runs escalate to `ask` once preconditions and approval pass; autopilot runs return `allow` once preconditions pass. An empty array disables the guard. |
| `loop.maxContinuations` | `integer` 1..10000 | `100` | Maximum autopilot continuations after early turn endings. |
| `loop.maxStalled` | `integer` 1..1000 | `6` | Consecutive continuations with no state or workspace change before blocking the run. |
| `loop.maxRunMinutes` | `integer` 1..43200 | `480` | Wall-clock budget from run creation before autopilot blocks. |

### Default `releaseCommandPatterns`

```text
git push*
npm publish*
pnpm publish*
yarn publish*
yarn npm publish*
bun publish*
cargo publish*
gem push*
twine upload*
poetry publish*
uv publish*
gh release create*
docker push*
kubectl apply*
kubectl delete*
helm upgrade*
helm install*
terraform apply*
terraform destroy*
vercel --prod*
vercel deploy*
fly deploy*
flyctl deploy*
wrangler deploy*
wrangler publish*
netlify deploy*
goreleaser release*
mvn deploy*
gradle publish*
```

Matching normalizes whitespace, strips leading `KEY=value` environment assignments, splits on `&&`, `||`, `;`, and newlines, and tests the whole command and each segment against each pattern. Add patterns for your own deploy tooling.

## Verification command auto-detection (`verifyCommands: "auto"`)

1. **`package.json` scripts** — checks these scripts in order: `test`, `typecheck`, `types` (reported as `typecheck`), `check`, `lint`, `build`. The npm-init placeholder (`"Error: no test specified"`) is ignored. Command form is `<package-manager> run <script>`.
   - Package manager: `packageManager` field, then lockfiles (`bun.lock`/`bun.lockb` → bun, `pnpm-lock.yaml` → pnpm, `yarn.lock` → yarn, `package-lock.json` → npm), then `bunfig.toml` → bun, else npm.
2. **`Makefile`** (only when no package scripts matched) — targets `test`, `check` (reported as `lint`), `build` → `make <target>`.
3. **Nothing found** — the Verify gate then requires at least one fresh passing evidence of kind `command`, `check`, or `manual`.

Explicit example for a mixed project:

```jsonc
{
  "verifyCommands": [
    { "name": "test", "command": "bun test" },
    { "name": "typecheck", "command": "bun run typecheck" },
    { "name": "e2e", "command": "bun run test:e2e" }
  ]
}
```

### Observed command matching

A shell call is treated as a required check when any normalized segment equals the required command or starts with it (`bun run test --watch=false`), or matches a package-manager alias for the script (`bun test`, `npm test`, `pnpm run test`, `yarn test` for `bun run test`). Chained commands such as `cd app && bun run test` and `true; echo done` are matched per segment.

Observed execution status:

- tool status `error` → fail evidence;
- tool status `completed` and the result text contains a non-zero exit line (`exit code 1`, `Exit code: 2`, `status=1`, …) → fail evidence;
- otherwise → pass evidence.

Explicit `lifecycle` evidence recorded by the Verify/Release agent remains available for anything not observed automatically.

## Examples

### Full autopilot on a JS package

Autopilot runs ignore `approvals` and never prompt, so `"approvals": "gates"` and `"none"` behave the same for them. Tighten the loop budgets for faster stalls:

```jsonc
{
  "approvals": "gates",
  "verifyCommands": "auto",
  "loop": { "maxContinuations": 80, "maxStalled": 5, "maxRunMinutes": 240 }
}
```

### Strict release workflow with extra deploy commands (guided runs)

```jsonc
{
  "approvals": "gates",
  "releaseCommandPatterns": [
    "git push*",
    "npm publish*",
    "make deploy*",
    "my-deploy-cli release*"
  ]
}
```

### Keep artifacts outside the repository

```jsonc
{
  "artifactDir": "../lifecycle-artifacts"
}
```

An absolute path works too. Keep the artifact directory outside project source if you do not want it to appear in `git status` at all.

### Plugin options form (global or project `opencode.jsonc`)

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    "opencode-lifecycle",
    {
      "package": "./plugins/opencode-lifecycle",
      "options": { "approvals": "gates", "loop": { "maxStalled": 4 } }
    }
  ]
}
```

## Environment variables

| Variable | Effect |
| --- | --- |
| `OPENCODE_LIFECYCLE_DEBUG=1` | Enables debug/info log lines from the plugin on stderr/server log. Warnings and errors are always logged. |
