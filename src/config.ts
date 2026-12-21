import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { LifecycleConfig, VerifyCommand } from "./engine/types.js";
import { log } from "./logger.js";

export interface RawLoopConfig {
  maxContinuations?: number;
  maxStalled?: number;
  maxRunMinutes?: number;
}

export interface RawLifecycleConfig {
  artifactDir?: string;
  approvals?: "gates" | "none";
  autoSwitchAgent?: boolean;
  verifyCommands?: VerifyCommand[] | "auto";
  captureObservedCommands?: boolean;
  releaseCommandPatterns?: string[];
  loop?: RawLoopConfig;
}

export const DEFAULT_RELEASE_COMMAND_PATTERNS = [
  "git push*",
  "npm publish*",
  "pnpm publish*",
  "yarn publish*",
  "yarn npm publish*",
  "bun publish*",
  "cargo publish*",
  "gem push*",
  "twine upload*",
  "poetry publish*",
  "uv publish*",
  "gh release create*",
  "docker push*",
  "kubectl apply*",
  "kubectl delete*",
  "helm upgrade*",
  "helm install*",
  "terraform apply*",
  "terraform destroy*",
  "vercel --prod*",
  "vercel deploy*",
  "fly deploy*",
  "flyctl deploy*",
  "wrangler deploy*",
  "wrangler publish*",
  "netlify deploy*",
  "goreleaser release*",
  "mvn deploy*",
  "gradle publish*",
];

export const DEFAULT_CONFIG: LifecycleConfig = {
  artifactDir: ".opencode/lifecycle",
  approvals: "gates",
  autoSwitchAgent: true,
  verifyCommands: "auto",
  captureObservedCommands: true,
  releaseCommandPatterns: DEFAULT_RELEASE_COMMAND_PATTERNS,
  loop: {
    maxContinuations: 100,
    maxStalled: 6,
    maxRunMinutes: 480,
  },
};

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.round(value)));
}

function parseVerifyCommands(value: unknown): VerifyCommand[] | "auto" | undefined {
  if (value === "auto") return "auto";
  if (!Array.isArray(value)) return undefined;
  const commands: VerifyCommand[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const name = typeof (entry as any).name === "string" ? (entry as any).name.trim() : "";
    const command = typeof (entry as any).command === "string" ? (entry as any).command.trim() : "";
    if (!name || !command) continue;
    commands.push({ name, command });
  }
  return commands;
}

export function mergeConfig(base: LifecycleConfig, raw: RawLifecycleConfig | undefined): LifecycleConfig {
  if (!raw || typeof raw !== "object") return base;
  const artifactDir =
    typeof raw.artifactDir === "string" && raw.artifactDir.trim()
      ? raw.artifactDir.trim()
      : base.artifactDir;
  const approvals = raw.approvals === "none" || raw.approvals === "gates" ? raw.approvals : base.approvals;
  const autoSwitchAgent =
    typeof raw.autoSwitchAgent === "boolean" ? raw.autoSwitchAgent : base.autoSwitchAgent;
  const verifyCommands = parseVerifyCommands(raw.verifyCommands) ?? base.verifyCommands;
  const captureObservedCommands =
    typeof raw.captureObservedCommands === "boolean"
      ? raw.captureObservedCommands
      : base.captureObservedCommands;
  const releaseCommandPatterns = Array.isArray(raw.releaseCommandPatterns)
    ? raw.releaseCommandPatterns.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : base.releaseCommandPatterns;
  const loopRaw = raw.loop && typeof raw.loop === "object" ? raw.loop : {};
  return {
    artifactDir,
    approvals,
    autoSwitchAgent,
    verifyCommands,
    captureObservedCommands,
    releaseCommandPatterns,
    loop: {
      maxContinuations: clampInt(loopRaw.maxContinuations, base.loop.maxContinuations, 1, 10_000),
      maxStalled: clampInt(loopRaw.maxStalled, base.loop.maxStalled, 1, 1_000),
      maxRunMinutes: clampInt(loopRaw.maxRunMinutes, base.loop.maxRunMinutes, 1, 60 * 24 * 30),
    },
  };
}

export function projectConfigPath(directory: string): string {
  return join(directory, ".opencode", "lifecycle.json");
}

/** Load defaults <- project config file (<project>/.opencode/lifecycle.json) <- plugin options. */
export function loadConfig(directory: string, options?: unknown): LifecycleConfig {
  let config = { ...DEFAULT_CONFIG, loop: { ...DEFAULT_CONFIG.loop } };
  const path = projectConfigPath(directory);
  if (existsSync(path)) {
    try {
      const raw = JSON.parse(readFileSync(path, "utf8")) as RawLifecycleConfig;
      config = mergeConfig(config, raw);
    } catch (error) {
      log("warn", `Could not parse ${path}; using defaults`, { error: String(error) });
    }
  }
  if (options && typeof options === "object") {
    config = mergeConfig(config, options as RawLifecycleConfig);
  }
  return config;
}

export function detectPackageManager(directory: string, pkg: any): "bun" | "pnpm" | "yarn" | "npm" {
  const declared = typeof pkg?.packageManager === "string" ? pkg.packageManager.split("@")[0] : "";
  if (declared === "bun" || declared === "pnpm" || declared === "yarn" || declared === "npm") return declared;
  if (existsSync(join(directory, "bun.lock")) || existsSync(join(directory, "bun.lockb"))) return "bun";
  if (existsSync(join(directory, "pnpm-lock.yaml"))) return "pnpm";
  if (existsSync(join(directory, "yarn.lock"))) return "yarn";
  if (existsSync(join(directory, "package-lock.json"))) return "npm";
  return existsSync(join(directory, "bunfig.toml")) ? "bun" : "npm";
}

const SCRIPT_PRIORITY = ["test", "typecheck", "types", "check", "lint", "build"];

function packageJsonVerifyCommands(directory: string): VerifyCommand[] {
  const path = join(directory, "package.json");
  if (!existsSync(path)) return [];
  let pkg: any;
  try {
    pkg = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return [];
  }
  const scripts = pkg?.scripts;
  if (!scripts || typeof scripts !== "object") return [];
  const pm = detectPackageManager(directory, pkg);
  const commands: VerifyCommand[] = [];
  for (const name of SCRIPT_PRIORITY) {
    const script = scripts[name];
    if (typeof script !== "string" || !script.trim()) continue;
    if (/no test specified/i.test(script)) continue;
    commands.push({ name: name === "types" ? "typecheck" : name, command: `${pm} run ${name}` });
  }
  return commands;
}

function makefileVerifyCommands(directory: string): VerifyCommand[] {
  const path = join(directory, "Makefile");
  if (!existsSync(path)) return [];
  let content = "";
  try {
    content = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  const commands: VerifyCommand[] = [];
  for (const target of ["test", "check", "build"]) {
    const pattern = new RegExp(`^${target}\\s*:`, "m");
    if (pattern.test(content)) {
      commands.push({ name: target === "check" ? "lint" : target, command: `make ${target}` });
    }
  }
  return commands;
}

/** Resolve the verification commands required by the Verify gate. */
export function resolveVerifyCommands(config: LifecycleConfig, directory: string): VerifyCommand[] {
  if (config.verifyCommands !== "auto") return config.verifyCommands;
  const fromPackage = packageJsonVerifyCommands(directory);
  if (fromPackage.length > 0) return fromPackage;
  return makefileVerifyCommands(directory);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function matchesPattern(text: string, pattern: string): boolean {
  const regex = new RegExp(`^${escapeRegExp(pattern.trim()).replace(/\\\*/g, ".*")}$`);
  return regex.test(text.trim());
}

const ENV_ASSIGNMENT = /^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+)+/;

function normalizeCommand(command: string): string {
  return command.trim().replace(ENV_ASSIGNMENT, "").replace(/\s+/g, " ");
}

/** True when a shell command contains a release/publish/deploy action matching the guarded patterns. */
export function matchesReleaseCommand(command: string, patterns: ReadonlyArray<string>): boolean {
  if (!command.trim()) return false;
  const segments = command
    .split(/&&|\|\||;|\n/)
    .map((segment) => normalizeCommand(segment))
    .filter(Boolean);
  const candidates = [normalizeCommand(command), ...segments];
  return candidates.some((candidate) => patterns.some((pattern) => matchesPattern(candidate, pattern)));
}

/** True when an observed shell command corresponds to one of the configured verification commands. */
export function matchesVerifyCommand(command: string, verify: VerifyCommand): boolean {
  const expected = normalizeCommand(verify.command);
  if (!expected) return false;
  const scriptName = expected.match(/(?:run\s+)?([^\s]+)$/)?.[1];
  const segments = [command, ...command.split(/&&|\|\||;|\n/)].map((segment) => normalizeCommand(segment)).filter(Boolean);
  for (const normalized of segments) {
    if (!normalized) continue;
    if (normalized === expected || normalized.startsWith(`${expected} `)) return true;
    // Common equivalent invocations for package scripts, e.g. `bun run test` vs `bun test`.
    if (scriptName) {
      const pmAlias = new RegExp(
        `^(?:bun|npm|pnpm|yarn)\\s+(?:run\\s+)?${escapeRegExp(scriptName)}(?:\\s|$)`,
      );
      if (pmAlias.test(normalized)) return true;
    }
  }
  return false;
}
