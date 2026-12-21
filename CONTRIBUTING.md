# Contributing

Thanks for helping improve `opencode-lifecycle`.

## Workflow

1. Open an issue or start a discussion for significant changes (new phases, gate semantics, config fields, breaking state changes).
2. Fork or branch from `main`.
3. Make the change with tests.
4. Run the full check locally:

   ```bash
   bun install
   bun run typecheck
   bun test
   bun run build
   ```

5. Update documentation in the same pull request. Docs are part of the product:
   - `README.md`
   - `docs/LIFECYCLE.md`, `docs/MODES.md`, `docs/ARCHITECTURE.md`, `docs/CONFIGURATION.md`, `docs/DEVELOPMENT.md`
   - `AGENTS.md` when invariants, layout, commands, or release steps change
   - `CHANGELOG.md` under `Unreleased`
6. Open a pull request describing the problem, the behavior change, and how you tested it (unit tests + manual OpenCode check when relevant).

## Design expectations

- Domain logic belongs in `src/engine/` and stays pure.
- State mutations go through `LifecycleService` and persist through `persist()`.
- Gate checks must be deterministic and give actionable details.
- API registrations must be defensive: feature-detect optional OpenCode APIs and keep cleanup idempotent.
- Keep prompts explicit about evidence honesty, stale evidence, approvals, and not asking "should I continue?" in autopilot.
- Preserve backwards compatibility of `state.json` where practical; normalize older files on read.

See [AGENTS.md](AGENTS.md) and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for invariants and architecture, and [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) for testing and live validation recipes.

## Commit style

Short imperative summaries, for example:

- `Add stale-evidence blocking for release gate`
- `Fix approval form payload for OpenCode 2.4`
- `Document release command guard patterns`

## Reporting issues

Include:

- OpenCode version (`opencode --version`) and `@opencode/plugin` version if known;
- the relevant `.opencode/lifecycle/runs/<id>/state.json` (redact anything sensitive);
- server log lines containing `opencode-lifecycle`;
- what you expected vs what happened.

Never include secrets, tokens, or private source code in issues.

## License

By contributing you agree that your contributions are licensed under the MIT License.
