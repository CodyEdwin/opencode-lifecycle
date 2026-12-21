import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { captureSnapshot } from "../src/store/snapshot.js";
import { git, initGitProject, tempDir } from "./helpers.js";

describe("captureSnapshot", () => {
  test("hashes a non-git workspace and reacts to file changes", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "a.txt"), "one");
    const first = captureSnapshot(dir);
    expect(first.head).toBeUndefined();
    const again = captureSnapshot(dir);
    expect(again.dirtyHash).toBe(first.dirtyHash);

    writeFileSync(join(dir, "a.txt"), "two");
    const changed = captureSnapshot(dir);
    expect(changed.dirtyHash).not.toBe(first.dirtyHash);
  });

  test("ignores lifecycle artifact writes in a non-git workspace", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "a.txt"), "one");
    const before = captureSnapshot(dir, ".opencode/lifecycle");
    mkdirSync(join(dir, ".opencode/lifecycle/runs/r1"), { recursive: true });
    writeFileSync(join(dir, ".opencode/lifecycle/runs/r1/state.json"), "{}");
    const after = captureSnapshot(dir, ".opencode/lifecycle");
    expect(after.dirtyHash).toBe(before.dirtyHash);
  });

  test("captures git HEAD and changes when tracked, staged or untracked files change", () => {
    const dir = initGitProject();
    const clean = captureSnapshot(dir, ".opencode/lifecycle");
    expect(clean.head).toBe(git(dir, ["rev-parse", "HEAD"]).trim());
    expect(captureSnapshot(dir, ".opencode/lifecycle").dirtyHash).toBe(clean.dirtyHash);

    writeFileSync(join(dir, "README.md"), "# Demo\nchanged\n");
    const modified = captureSnapshot(dir, ".opencode/lifecycle");
    expect(modified.head).toBe(clean.head);
    expect(modified.dirtyHash).not.toBe(clean.dirtyHash);

    git(dir, ["add", "README.md"]);
    const staged = captureSnapshot(dir, ".opencode/lifecycle");
    expect(staged.dirtyHash).toBe(modified.dirtyHash);

    writeFileSync(join(dir, "new-file.txt"), "hello");
    const untracked = captureSnapshot(dir, ".opencode/lifecycle");
    expect(untracked.dirtyHash).not.toBe(staged.dirtyHash);

    writeFileSync(join(dir, "new-file.txt"), "hello again");
    const untrackedChanged = captureSnapshot(dir, ".opencode/lifecycle");
    expect(untrackedChanged.dirtyHash).not.toBe(untracked.dirtyHash);
  });

  test("ignores lifecycle artifact writes inside a git repository", () => {
    const dir = initGitProject();
    const before = captureSnapshot(dir, ".opencode/lifecycle");
    mkdirSync(join(dir, ".opencode/lifecycle/runs/r1"), { recursive: true });
    writeFileSync(join(dir, ".opencode/lifecycle/runs/r1/state.json"), JSON.stringify({ x: 1 }));
    const after = captureSnapshot(dir, ".opencode/lifecycle");
    expect(after.dirtyHash).toBe(before.dirtyHash);
    // The artifact directory itself is still untracked in git status, just excluded from the snapshot.
    expect(git(dir, ["status", "--porcelain"])).toContain("?? .opencode/");
  });

  test("changes when a commit is created", () => {
    const dir = initGitProject();
    const before = captureSnapshot(dir, ".opencode/lifecycle");
    writeFileSync(join(dir, "README.md"), "# Demo\nv2\n");
    git(dir, ["add", "README.md"]);
    git(dir, ["commit", "-q", "-m", "second"]);
    const after = captureSnapshot(dir, ".opencode/lifecycle");
    expect(after.head).not.toBe(before.head);
    expect(after.dirtyHash).not.toBe(before.dirtyHash);
  });
});
