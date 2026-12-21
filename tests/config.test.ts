import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_CONFIG,
  loadConfig,
  matchesReleaseCommand,
  matchesVerifyCommand,
  mergeConfig,
  resolveVerifyCommands,
} from "../src/config.js";
import { tempDir } from "./helpers.js";

describe("loadConfig", () => {
  test("returns defaults when no config exists", () => {
    const dir = tempDir();
    const config = loadConfig(dir);
    expect(config.artifactDir).toBe(DEFAULT_CONFIG.artifactDir);
    expect(config.approvals).toBe("gates");
    expect(config.loop.maxContinuations).toBe(DEFAULT_CONFIG.loop.maxContinuations);
  });

  test("merges project file and plugin options with options winning", () => {
    const dir = tempDir();
    mkdirSync(join(dir, ".opencode"), { recursive: true });
    writeFileSync(
      join(dir, ".opencode", "lifecycle.json"),
      JSON.stringify({
        approvals: "none",
        artifactDir: ".lifecycle",
        loop: { maxContinuations: 12 },
        releaseCommandPatterns: ["make deploy*"],
      }),
    );
    const fromFile = loadConfig(dir);
    expect(fromFile.approvals).toBe("none");
    expect(fromFile.artifactDir).toBe(".lifecycle");
    expect(fromFile.loop.maxContinuations).toBe(12);
    expect(fromFile.releaseCommandPatterns).toEqual(["make deploy*"]);

    const withOptions = loadConfig(dir, { approvals: "gates", loop: { maxStalled: 2 } });
    expect(withOptions.approvals).toBe("gates");
    expect(withOptions.loop.maxContinuations).toBe(12);
    expect(withOptions.loop.maxStalled).toBe(2);
  });

  test("ignores an invalid config file", () => {
    const dir = tempDir();
    mkdirSync(join(dir, ".opencode"), { recursive: true });
    writeFileSync(join(dir, ".opencode", "lifecycle.json"), "{ not json");
    const config = loadConfig(dir);
    expect(config).toEqual(DEFAULT_CONFIG);
  });

  test("clamps loop values and validates fields", () => {
    const config = mergeConfig(DEFAULT_CONFIG, {
      approvals: "bogus" as any,
      loop: { maxContinuations: -5, maxStalled: 0, maxRunMinutes: 99999999 },
      verifyCommands: [{ name: " test ", command: " bun test " }, { name: "", command: "x" } as any],
    });
    expect(config.approvals).toBe("gates");
    expect(config.loop.maxContinuations).toBe(1);
    expect(config.loop.maxStalled).toBe(1);
    expect(config.loop.maxRunMinutes).toBe(60 * 24 * 30);
    expect(config.verifyCommands).toEqual([{ name: "test", command: "bun test" }]);
  });
});

describe("resolveVerifyCommands", () => {
  test("auto-detects package scripts in priority order with the right package manager", () => {
    const dir = tempDir();
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({
        name: "demo",
        scripts: {
          build: "tsc",
          lint: "eslint .",
          test: "bun test",
          typecheck: "tsc --noEmit",
          start: "bun run index.ts",
        },
      }),
    );
    writeFileSync(join(dir, "bun.lock"), "");
    const commands = resolveVerifyCommands(DEFAULT_CONFIG, dir);
    expect(commands).toEqual([
      { name: "test", command: "bun run test" },
      { name: "typecheck", command: "bun run typecheck" },
      { name: "lint", command: "bun run lint" },
      { name: "build", command: "bun run build" },
    ]);
  });

  test("skips the npm init placeholder test script and respects packageManager", () => {
    const dir = tempDir();
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({
        packageManager: "pnpm@10.0.0",
        scripts: { test: 'echo "Error: no test specified" && exit 1', check: "vitest run" },
      }),
    );
    expect(resolveVerifyCommands(DEFAULT_CONFIG, dir)).toEqual([{ name: "check", command: "pnpm run check" }]);
  });

  test("falls back to Makefile targets", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "Makefile"), "test:\n\tgo test ./...\n\nbuild:\n\tgo build ./...\n");
    expect(resolveVerifyCommands(DEFAULT_CONFIG, dir)).toEqual([
      { name: "test", command: "make test" },
      { name: "build", command: "make build" },
    ]);
  });

  test("returns no commands for projects without recognised checks", () => {
    const dir = tempDir();
    expect(resolveVerifyCommands(DEFAULT_CONFIG, dir)).toEqual([]);
  });

  test("uses explicit verifyCommands when configured", () => {
    const config = mergeConfig(DEFAULT_CONFIG, { verifyCommands: [{ name: "unit", command: "pytest -q" }] });
    expect(resolveVerifyCommands(config, tempDir())).toEqual([{ name: "unit", command: "pytest -q" }]);
  });
});

describe("command matching", () => {
  const patterns = DEFAULT_CONFIG.releaseCommandPatterns;

  test("matches guarded release commands", () => {
    expect(matchesReleaseCommand("npm publish", patterns)).toBe(true);
    expect(matchesReleaseCommand("git push origin main", patterns)).toBe(true);
    expect(matchesReleaseCommand("FOO=1 npm publish --access public", patterns)).toBe(true);
    expect(matchesReleaseCommand("cd dist && git push --tags", patterns)).toBe(true);
    expect(matchesReleaseCommand("bun publish", patterns)).toBe(true);
  });

  test("does not match ordinary development commands", () => {
    expect(matchesReleaseCommand("git status", patterns)).toBe(false);
    expect(matchesReleaseCommand("npm test", patterns)).toBe(false);
    expect(matchesReleaseCommand("git commit -m 'prepare publish'", patterns)).toBe(false);
    expect(matchesReleaseCommand("bun run build", patterns)).toBe(false);
  });

  test("matches equivalent verification command invocations", () => {
    expect(matchesVerifyCommand("bun run test", { name: "test", command: "bun run test" })).toBe(true);
    expect(matchesVerifyCommand("bun test --watch=false", { name: "test", command: "bun run test" })).toBe(true);
    expect(matchesVerifyCommand("bun run test", { name: "test", command: "bun run test" })).toBe(true);
    expect(matchesVerifyCommand("npm run lint -- --fix", { name: "lint", command: "npm run lint" })).toBe(true);
    expect(matchesVerifyCommand("bun run build", { name: "test", command: "bun run test" })).toBe(false);
    expect(matchesVerifyCommand("git status", { name: "test", command: "bun run test" })).toBe(false);
    expect(matchesVerifyCommand("true; echo done", { name: "test", command: "true" })).toBe(true);
    expect(matchesVerifyCommand("cd app && bun run test", { name: "test", command: "bun run test" })).toBe(true);
  });
});
