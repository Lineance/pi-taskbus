import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface ConfidenceThreshold {
  id: string;
  below: number;
  color: "warning" | "error";
  prompt: string;
}
export const MAX_BUDGET_SECONDS = 2_147_483_647;

export interface TaskbusConfig {
  decay: number;
  checkpointLimit: number;
  maxBudgetSeconds: number;
  reminderEvery: number;
  budgetsEnabled: boolean;
  /** Remaining-share percentages (array) or an attributed-call interval (number) for after-call countdown summaries; 1 is the original per-call behavior, [] disables them. */
  countdownReports: number[] | number;
  /** Initial Taskbus state for new sessions; false starts them disabled with tools released. */
  defaultEnabled: boolean;
  thresholds: ConfidenceThreshold[];
}

export const DEFAULT_CONFIG: TaskbusConfig = {
  decay: 0.95,
  checkpointLimit: 8,
  maxBudgetSeconds: 300,
  reminderEvery: 5,
  budgetsEnabled: true,
  countdownReports: 1,
  defaultEnabled: true,
  thresholds: [
    {
      id: "review",
      below: 0.6,
      color: "warning",
      prompt: "{checkpointId} ({title}) has granularity confidence {confidence} after {effort} work calls. Check for hidden work and consider splitting this checkpoint.",
    },
    {
      id: "split",
      below: 0.3,
      color: "error",
      prompt: "Strongly consider splitting {checkpointId} ({title}): granularity confidence is {confidence} after {effort} work calls. Identify hidden work and refine tracking with task_manage checkpoint_split.",
    },
  ],
};

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
export function validateConfig(value: unknown): TaskbusConfig {
  if (!object(value)) throw new Error("Taskbus configuration must be an object");
  const keys = ["decay", "checkpointLimit", "maxBudgetSeconds", "reminderEvery", "budgetsEnabled", "countdownReports", "defaultEnabled", "thresholds"];
  for (const key of Object.keys(value)) if (!keys.includes(key)) throw new Error(`Unknown configuration option: ${key}`);
  if (typeof value.decay !== "number" || !Number.isFinite(value.decay) || value.decay <= 0 || value.decay >= 1) {
    throw new Error("decay must be greater than 0 and less than 1");
  }
  for (const key of ["checkpointLimit", "reminderEvery"] as const) {
    if (!Number.isSafeInteger(value[key]) || (value[key] as number) < 1) throw new Error(`${key} must be a positive integer`);
  }
  // Older session snapshots did not store a cap.
  const maxBudgetSeconds = Object.hasOwn(value, "maxBudgetSeconds") ? value.maxBudgetSeconds : DEFAULT_CONFIG.maxBudgetSeconds;
  if (typeof maxBudgetSeconds !== "number" || !Number.isInteger(maxBudgetSeconds) || maxBudgetSeconds < 1 || maxBudgetSeconds > MAX_BUDGET_SECONDS) {
    throw new Error(`maxBudgetSeconds must be a positive integer (max ${MAX_BUDGET_SECONDS})`);
  }
  const budgetsEnabled = Object.hasOwn(value, "budgetsEnabled") ? value.budgetsEnabled : true;
  if (typeof budgetsEnabled !== "boolean") throw new Error("budgetsEnabled must be a boolean");
  const defaultEnabled = Object.hasOwn(value, "defaultEnabled") ? value.defaultEnabled : true;
  if (typeof defaultEnabled !== "boolean") throw new Error("defaultEnabled must be a boolean");
  const countdownReports = Object.hasOwn(value, "countdownReports") ? value.countdownReports : DEFAULT_CONFIG.countdownReports;
  let levels: number | number[];
  if (typeof countdownReports === "number") {
    if (!Number.isInteger(countdownReports) || countdownReports < 1 || countdownReports > 1000) {
      throw new Error("countdownReports call interval must be an integer from 1 to 1000");
    }
    levels = countdownReports;
  } else if (Array.isArray(countdownReports)) {
    if (countdownReports.length > 10) throw new Error("countdownReports accepts at most 10 thresholds");
    const seen = new Set<number>();
    for (const level of countdownReports) {
      if (typeof level !== "number" || !Number.isInteger(level) || level < 1 || level > 99) {
        throw new Error("countdownReports thresholds must be integers from 1 to 99");
      }
      if (seen.has(level)) throw new Error("countdownReports thresholds must be unique");
      seen.add(level);
    }
    levels = [...seen].sort((a, b) => b - a);
  } else {
    throw new Error("countdownReports must be a call interval or an array of remaining-share percentages");
  }
  if (!Array.isArray(value.thresholds)) throw new Error("thresholds must be an array");
  const ids = new Set<string>();
  const cutoffs = new Set<number>();
  for (const threshold of value.thresholds) {
    if (!object(threshold) || typeof threshold.id !== "string" || !/^[a-zA-Z][\w-]*$/.test(threshold.id)) {
      throw new Error("Threshold id must be a unique identifier starting with a letter");
    }
    if (ids.has(threshold.id)) throw new Error(`Duplicate threshold id: ${threshold.id}`);
    ids.add(threshold.id);
    if (typeof threshold.below !== "number" || !Number.isFinite(threshold.below) || threshold.below <= 0 || threshold.below >= 1 || cutoffs.has(threshold.below)) {
      throw new Error("Threshold below values must be unique and between 0 and 1");
    }
    cutoffs.add(threshold.below);
    if (threshold.color !== "warning" && threshold.color !== "error") throw new Error("Threshold color must be warning or error");
    if (typeof threshold.prompt !== "string" || !threshold.prompt.trim()) throw new Error("Threshold prompt must contain text");
  }
  const config = structuredClone({ ...value, maxBudgetSeconds, budgetsEnabled, defaultEnabled, countdownReports: levels }) as unknown as TaskbusConfig;
  config.thresholds.sort((a, b) => b.below - a.below);
  return config;
}

export function mergeConfig(base: TaskbusConfig, override: unknown): TaskbusConfig {
  if (!object(override)) throw new Error("Taskbus configuration must be an object");
  return validateConfig({ ...base, ...override });
}

/** Project thresholds replace the array; scalar options inherit. */
export function loadConfig(agentDir: string, cwd: string, configDir: string, trusted: boolean): TaskbusConfig {
  let config = structuredClone(DEFAULT_CONFIG);
  const paths = [join(agentDir, "taskbus.json")];
  if (trusted) paths.push(join(cwd, configDir, "taskbus.json"));
  for (const path of paths) {
    let text: string;
    try { text = readFileSync(path, "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    try { config = mergeConfig(config, JSON.parse(text)); }
    catch (error) { throw new Error(`${path}: ${(error as Error).message}`); }
  }
  return config;
}

export function confidenceColor(value: number, config: TaskbusConfig): "success" | "warning" | "error" {
  let color: "success" | "warning" | "error" = "success";
  for (const threshold of config.thresholds) if (value < threshold.below) color = threshold.color;
  return color;
}

export function renderPrompt(template: string, values: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) => values[key] ?? match);
}
