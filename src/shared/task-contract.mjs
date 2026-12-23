export const TASK_STATUSES = new Set(["queued", "accepted", "completed", "failed", "uncertain"]);

export const EFFORTS = Object.freeze(["medium", "high", "max"]);
export const EFFORT_SET = new Set(EFFORTS);
export const DEFAULT_EFFORT = "high";

export function isValidEffort(value) {
  return typeof value === "string" && EFFORT_SET.has(value);
}

export function normalizeEffort(value) {
  if (value === undefined || value === null) return null;

  if (!isValidEffort(value)) {
    throw new Error(`effort must be one of: ${EFFORTS.join(", ")}`);
  }

  return value;
}

export const MAX_MODEL_LENGTH = 200;
export const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export function isValidModel(value) {
  return typeof value === "string" && value.length <= MAX_MODEL_LENGTH && MODEL_PATTERN.test(value);
}

export function parseModel(value) {
  if (!isValidModel(value)) return null;

  const slash = value.indexOf("/");
  return { providerID: value.slice(0, slash), modelID: value.slice(slash + 1) };
}

export const MAX_TASK_ASSIGNMENT = 512;
export const MAX_TASK_PROMPT = 20000;
export const MAX_RESULT_TEXT = 20000;

export function isTaskId(value) {
  return typeof value === "string" && /^task_[A-Za-z0-9_-]+$/.test(value);
}

export function isAssignment(value) {
  return typeof value === "string" && value.trim().length > 0 && value.trim().length <= MAX_TASK_ASSIGNMENT;
}

export function normalizeAssignment(value) {
  return value.trim().toLowerCase().replace(/\\/g, "/").replace(/\/+$/, "");
}
