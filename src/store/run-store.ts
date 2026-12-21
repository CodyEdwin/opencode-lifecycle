import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { renderArtifacts, renderHandoff, type ArtifactView } from "../artifacts.js";
import type { LifecycleConfig, RunState } from "../engine/types.js";

export function artifactRoot(directory: string, artifactDir: string): string {
  return resolve(directory, artifactDir);
}

export function runsRoot(directory: string, artifactDir: string): string {
  return join(artifactRoot(directory, artifactDir), "runs");
}

export function runDirectory(directory: string, artifactDir: string, runId: string): string {
  return join(runsRoot(directory, artifactDir), runId);
}

export function runStatePath(directory: string, artifactDir: string, runId: string): string {
  return join(runDirectory(directory, artifactDir, runId), "state.json");
}

function normalizeRunState(raw: any): RunState | undefined {
  if (!raw || typeof raw !== "object" || typeof raw.id !== "string" || typeof raw.goal !== "string") {
    return undefined;
  }
  return {
    ...raw,
    version: 1,
    status: raw.status ?? "active",
    phase: raw.phase ?? "plan",
    target: raw.target ?? "released",
    autonomy: raw.autonomy ?? "guided",
    directory: raw.directory ?? "",
    approvals: raw.approvals ?? {},
    criteria: Array.isArray(raw.criteria) ? raw.criteria : [],
    tasks: Array.isArray(raw.tasks) ? raw.tasks : [],
    evidence: Array.isArray(raw.evidence) ? raw.evidence : [],
    findings: Array.isArray(raw.findings) ? raw.findings : [],
    decisions: Array.isArray(raw.decisions) ? raw.decisions : [],
    debugHistory: Array.isArray(raw.debugHistory) ? raw.debugHistory : [],
    transitions: Array.isArray(raw.transitions) ? raw.transitions : [],
    counters: {
      continuations: raw.counters?.continuations ?? 0,
      stalled: raw.counters?.stalled ?? 0,
      gatePasses: raw.counters?.gatePasses ?? 0,
      lastSignature: raw.counters?.lastSignature,
    },
  } as RunState;
}

async function atomicWrite(path: string, content: string): Promise<void> {
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, content, "utf8");
  await rename(tmp, path);
}

export async function writeRunState(
  run: RunState,
  config: Pick<LifecycleConfig, "artifactDir">,
  view: ArtifactView = {},
): Promise<void> {
  const directory = runDirectory(run.directory, config.artifactDir, run.id);
  await mkdir(directory, { recursive: true });
  await atomicWrite(join(directory, "state.json"), `${JSON.stringify(run, null, 2)}\n`);
  const artifacts = renderArtifacts(run, view);
  await Promise.all(
    Object.entries(artifacts).map(([name, content]) => atomicWrite(join(directory, name), content)),
  );
}

export async function writeHandoffFile(
  run: RunState,
  config: Pick<LifecycleConfig, "artifactDir">,
  view: ArtifactView = {},
): Promise<string> {
  const directory = runDirectory(run.directory, config.artifactDir, run.id);
  await mkdir(directory, { recursive: true });
  const content = renderHandoff(run, view);
  await atomicWrite(join(directory, "handoff.md"), content);
  return join(directory, "handoff.md");
}

export async function readRunState(
  directory: string,
  artifactDir: string,
  runId: string,
): Promise<RunState | undefined> {
  const path = runStatePath(directory, artifactDir, runId);
  if (!existsSync(path)) return undefined;
  try {
    const raw = JSON.parse(await readFile(path, "utf8"));
    return normalizeRunState(raw);
  } catch {
    return undefined;
  }
}

export async function listRuns(directory: string, artifactDir: string): Promise<RunState[]> {
  const root = runsRoot(directory, artifactDir);
  if (!existsSync(root)) return [];
  let entries: string[];
  try {
    entries = await readdir(root);
  } catch {
    return [];
  }
  const runs: RunState[] = [];
  for (const runId of entries) {
    const run = await readRunState(directory, artifactDir, runId);
    if (run) runs.push(run);
  }
  runs.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
  return runs;
}

export async function findRunBySession(
  directory: string,
  artifactDir: string,
  sessionID: string,
): Promise<RunState | undefined> {
  const runs = (await listRuns(directory, artifactDir)).filter((run) => run.sessionID === sessionID);
  if (runs.length === 0) return undefined;
  return (
    runs.find((run) => run.status === "active" || run.status === "awaiting-approval") ?? runs[0]
  );
}

export async function findLatestActiveRun(
  directory: string,
  artifactDir: string,
): Promise<RunState | undefined> {
  const runs = await listRuns(directory, artifactDir);
  return runs.find((run) => run.status === "active" || run.status === "awaiting-approval");
}
