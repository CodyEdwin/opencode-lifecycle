type Level = "debug" | "info" | "warn" | "error";

function debugEnabled(): boolean {
  const value = process.env.OPENCODE_LIFECYCLE_DEBUG;
  return value === "1" || value === "true";
}

export function log(level: Level, message: string, meta?: Record<string, unknown>): void {
  if (level === "debug" && !debugEnabled()) return;
  if (level === "info" && !debugEnabled()) return;
  const suffix = meta && Object.keys(meta).length > 0 ? ` ${JSON.stringify(meta)}` : "";
  const line = `[opencode-lifecycle] ${level}: ${message}${suffix}`;
  console.error(line);
}
