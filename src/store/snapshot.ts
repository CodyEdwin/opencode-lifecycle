import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Snapshot } from "../engine/types.js";

const FALLBACK_IGNORES = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "coverage",
  ".next",
  ".turbo",
  ".cache",
  ".venv",
  "venv",
  "__pycache__",
  "target",
]);

function toPosix(path: string): string {
  return path.split(sep).join("/");
}

export function normalizeRelativeDir(dir: string): string {
  const posix = toPosix(dir.trim()).replace(/^\.\//, "").replace(/\/+$/, "");
  return posix === "." ? "" : posix;
}

function isExcluded(relPath: string, excludedRelDir: string): boolean {
  if (!excludedRelDir) return false;
  const normalized = toPosix(relPath).replace(/^\.\//, "");
  return normalized === excludedRelDir || normalized.startsWith(`${excludedRelDir}/`);
}

function sha256(...parts: Array<string | Buffer>): string {
  const hash = createHash("sha256");
  for (const part of parts) {
    hash.update(part);
    hash.update("\0");
  }
  return hash.digest("hex");
}

function git(cwd: string, args: string[]): Buffer {
  return execFileSync("git", ["-C", cwd, ...args], {
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
  });
}

interface StatusEntry {
  status: string;
  path: string;
}

function parsePorcelain(buffer: Buffer): StatusEntry[] {
  const tokens = buffer.toString("utf8").split("\0");
  const entries: StatusEntry[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token || token.length < 4) continue;
    const status = token.slice(0, 2);
    const path = token.slice(3);
    entries.push({ status, path });
    // Rename/copy entries include the original path as the next token.
    if (status.includes("R") || status.includes("C")) index += 1;
  }
  return entries;
}

function hashFileForFallback(path: string): string {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile()) return `stat:${stat.size}:${stat.mtimeMs}`;
    if (stat.size > 1024 * 1024) return `big:${stat.size}:${stat.mtimeMs}`;
    return sha256(readFileSync(path));
  } catch {
    return "unreadable";
  }
}

function fallbackSnapshot(directory: string, artifactAbs: string, at: string): Snapshot {
  const parts: string[] = [];
  let fileCount = 0;
  const walk = (dir: string, depth: number) => {
    if (depth > 12 || fileCount > 5000) return;
    let entries: string[];
    try {
      entries = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry === ".git" || FALLBACK_IGNORES.has(entry)) continue;
      const abs = join(dir, entry);
      if (abs === artifactAbs || abs.startsWith(`${artifactAbs}${sep}`)) continue;
      let stat;
      try {
        stat = lstatSync(abs);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) {
        parts.push(`link:${toPosix(relative(directory, abs))}`);
        continue;
      }
      if (stat.isDirectory()) {
        walk(abs, depth + 1);
        continue;
      }
      if (!stat.isFile()) continue;
      fileCount += 1;
      parts.push(`${toPosix(relative(directory, abs))}:${hashFileForFallback(abs)}`);
    }
  };
  walk(directory, 0);
  return { dirtyHash: sha256(...parts), at };
}

/**
 * Capture a content-based fingerprint of the workspace. Changes inside the lifecycle
 * artifact directory are intentionally excluded so recording evidence never makes
 * that evidence stale.
 */
export function captureSnapshot(directory: string, artifactDir = ".opencode/lifecycle"): Snapshot {
  const at = new Date().toISOString();
  const absoluteDirectory = resolve(directory);
  const artifactAbs = isAbsolute(artifactDir)
    ? resolve(artifactDir)
    : resolve(absoluteDirectory, artifactDir);

  let insideGit = false;
  let gitRoot = absoluteDirectory;
  try {
    insideGit = git(absoluteDirectory, ["rev-parse", "--is-inside-work-tree"]).toString("utf8").trim() === "true";
    if (insideGit) {
      gitRoot = git(absoluteDirectory, ["rev-parse", "--show-toplevel"]).toString("utf8").trim();
    }
  } catch {
    insideGit = false;
  }
  if (!insideGit) return fallbackSnapshot(absoluteDirectory, artifactAbs, at);

  try {
    let head: string | undefined;
    try {
      head = git(gitRoot, ["rev-parse", "--verify", "HEAD"]).toString("utf8").trim() || undefined;
    } catch {
      head = undefined;
    }

    const rawStatus = git(gitRoot, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
    const entries = parsePorcelain(rawStatus);
    const artifactInsideRepo = artifactAbs === gitRoot || (!relative(gitRoot, artifactAbs).startsWith("..") && !isAbsolute(relative(gitRoot, artifactAbs)));
    const excludeDir = artifactInsideRepo
      ? artifactAbs === gitRoot
        ? ""
        : normalizeRelativeDir(relative(gitRoot, artifactAbs))
      : "";

    const visible = entries.filter((entry) => !isExcluded(entry.path, excludeDir));

    let diffHash = "";
    if (head) {
      const args = ["diff", "--binary", "HEAD", "--", "."];
      if (excludeDir) args.push(`:(exclude)${excludeDir}`);
      try {
        diffHash = sha256(git(gitRoot, args));
      } catch {
        const fallbackArgs = ["diff", "--binary", "--", "."];
        if (excludeDir) fallbackArgs.push(`:(exclude)${excludeDir}`);
        diffHash = sha256(git(gitRoot, fallbackArgs));
      }
    }

    const untrackedParts: string[] = [];
    for (const entry of visible) {
      if (entry.status !== "??") continue;
      const abs = join(gitRoot, entry.path);
      let contentHash = "missing";
      try {
        if (existsSync(abs)) {
          const stat = lstatSync(abs);
          if (stat.isFile()) {
            contentHash = stat.size > 5 * 1024 * 1024 ? `big:${stat.size}:${stat.mtimeMs}` : sha256(readFileSync(abs));
          } else if (stat.isSymbolicLink()) {
            contentHash = "symlink";
          }
        }
      } catch {
        contentHash = "unreadable";
      }
      untrackedParts.push(`${entry.path}:${contentHash}`);
    }
    untrackedParts.sort();

    const dirtyHash = sha256(head ?? "no-head", diffHash, untrackedParts.join("\n"));
    return { head, dirtyHash, at };
  } catch {
    return fallbackSnapshot(absoluteDirectory, artifactAbs, at);
  }
}
