/**
 * Tiny structured logger. Human-readable line + a JSON tail so logs are both
 * greppable and parseable. PII should be masked by callers before it gets here.
 */
type Level = "debug" | "info" | "warn" | "error";

const COLORS: Record<Level, string> = {
  debug: "\x1b[90m",
  info: "\x1b[36m",
  warn: "\x1b[33m",
  error: "\x1b[31m",
};
const RESET = "\x1b[0m";

const LEVEL_ORDER: Record<Level, number> = { debug: 0, info: 1, warn: 2, error: 3 };
const threshold = LEVEL_ORDER[(process.env.NUDNIK_LOG_LEVEL as Level) ?? "info"] ?? 1;

function emit(level: Level, event: string, data?: Record<string, unknown>) {
  if (LEVEL_ORDER[level] < threshold) return;
  const ts = new Date().toISOString();
  const tail = data && Object.keys(data).length ? " " + JSON.stringify(data) : "";
  const color = process.stdout.isTTY ? COLORS[level] : "";
  const reset = process.stdout.isTTY ? RESET : "";
  const line = `${color}${ts} ${level.toUpperCase().padEnd(5)} ${event}${reset}${tail}`;
  (level === "error" || level === "warn" ? process.stderr : process.stdout).write(line + "\n");
}

export const log = {
  debug: (event: string, data?: Record<string, unknown>) => emit("debug", event, data),
  info: (event: string, data?: Record<string, unknown>) => emit("info", event, data),
  warn: (event: string, data?: Record<string, unknown>) => emit("warn", event, data),
  error: (event: string, data?: Record<string, unknown>) => emit("error", event, data),
};

/** Mask an email for logs/audit: j***@example.com */
export function maskEmail(email: string | null | undefined): string {
  if (!email) return "(none)";
  const [user, domain] = email.split("@");
  if (!domain || !user) return "(invalid)";
  const head = user.length <= 1 ? user : user[0] + "***";
  return `${head}@${domain}`;
}
