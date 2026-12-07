import type { ToolParameterSchema } from "./tool-types.js";

export type toolArgValidationResult =
  | { ok: true; args: Record<string, unknown> }
  | { ok: false; error: string; issues: string[] };

const INTEGER_STR_RE = /^[+-]?\d+$/;

function describeValueType(val: unknown): string {
  if (val === null) return "null";
  if (Array.isArray(val)) return "array";
  if (typeof val === "number" && !Number.isFinite(val)) return String(val);
  return typeof val;
}

function tryCoerceToType(
  val: unknown,
  expectedType: string,
): { matched: true; value: unknown } | { matched: false } {
  switch (expectedType) {
    case "string":
      return typeof val === "string" ? { matched: true, value: val } : { matched: false };

    case "boolean":
      if (typeof val === "boolean") return { matched: true, value: val };
      if (typeof val === "string") {
        const lower = val.trim().toLowerCase();
        if (lower === "true") return { matched: true, value: true };
        if (lower === "false") return { matched: true, value: false };
      }
      return { matched: false };

    case "integer":
      if (typeof val === "number" && Number.isInteger(val)) {
        return { matched: true, value: val };
      }
      if (typeof val === "string") {
        const trimmed = val.trim();
        if (INTEGER_STR_RE.test(trimmed)) {
          const parsed = Number(trimmed);
          if (Number.isSafeInteger(parsed)) return { matched: true, value: parsed };
        }
      }
      return { matched: false };

    case "number":
      if (typeof val === "number" && Number.isFinite(val)) {
        return { matched: true, value: val };
      }
      if (typeof val === "string") {
        const trimmed = val.trim();
        if (trimmed.length > 0) {
          const parsed = Number(trimmed);
          if (Number.isFinite(parsed)) return { matched: true, value: parsed };
        }
      }
      return { matched: false };

    case "array":
      return Array.isArray(val) ? { matched: true, value: val } : { matched: false };

    case "object":
      return typeof val === "object" && val !== null && !Array.isArray(val)
        ? { matched: true, value: val }
        : { matched: false };

    case "null":
      return val === null ? { matched: true, value: null } : { matched: false };

    default:
      // Unknown JSON-Schema type keyword: pass through rather than falsely rejecting
      return { matched: true, value: val };
  }
}

function describeExpectedSchema(propSchema: Record<string, any> | undefined): string {
  if (!propSchema || typeof propSchema !== "object") return "";
  const parts: string[] = [];
  if (typeof propSchema.type === "string") {
    parts.push(propSchema.type);
  } else if (Array.isArray(propSchema.type) && propSchema.type.length > 0) {
    parts.push(propSchema.type.join(" | "));
  }
  if (Array.isArray(propSchema.enum) && propSchema.enum.length > 0) {
    parts.push(`enum(${propSchema.enum.map((v: unknown) => JSON.stringify(v)).join(", ")})`);
  }
  return parts.length > 0 ? ` (expected ${parts.join(", ")})` : "";
}

/**
 * Central JSON-Schema argument validation & safe scalar coercion for ToolExecutor.
 *
 * - Never mutates caller input; returns a shallow-cloned coerced args object.
 * - Validates `required` keys, declared primitive types (string, number, integer,
 *   boolean, array, object), and `enum` constraints.
 * - Safely coerces stringified scalars ("true"/"false" -> boolean, "42" -> number/integer)
 *   when the declared schema expects those types.
 */
export function validateAndCoerceToolArgs(
  toolName: string,
  rawArgs: unknown,
  schema?: ToolParameterSchema | null,
): toolArgValidationResult {
  if (rawArgs !== undefined && rawArgs !== null) {
    if (typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
      const issue = `expected an object, got ${describeValueType(rawArgs)}`;
      return {
        ok: false,
        issues: [issue],
        error: `Invalid arguments for ${toolName}: ${issue}`,
      };
    }
  }

  const coerced: Record<string, unknown> =
    rawArgs && typeof rawArgs === "object"
      ? { ...(rawArgs as Record<string, unknown>) }
      : {};

  if (!schema || typeof schema !== "object") {
    return { ok: true, args: coerced };
  }

  const properties =
    schema.properties && typeof schema.properties === "object" ? schema.properties : {};
  const required = Array.isArray(schema.required) ? schema.required : [];
  const issues: string[] = [];

  // 1. Required fields
  for (const key of required) {
    if (coerced[key] === undefined || coerced[key] === null) {
      const hint = describeExpectedSchema(properties[key]);
      issues.push(`missing required field '${key}'${hint}`);
    }
  }

  // 2. Declared property types, safe coercion, and enums
  for (const [key, propSchema] of Object.entries(properties)) {
    const val = coerced[key];
    if (val === undefined || val === null) continue;
    if (!propSchema || typeof propSchema !== "object") continue;

    const declaredTypes: string[] =
      typeof propSchema.type === "string"
        ? [propSchema.type]
        : Array.isArray(propSchema.type)
          ? propSchema.type.filter((t: unknown): t is string => typeof t === "string")
          : [];

    if (declaredTypes.length > 0) {
      let matched = false;
      for (const expectedType of declaredTypes) {
        const res = tryCoerceToType(val, expectedType);
        if (res.matched) {
          coerced[key] = res.value;
          matched = true;
          break;
        }
      }
      if (!matched) {
        issues.push(
          `field '${key}': expected ${declaredTypes.join(" | ")}, got ${describeValueType(val)}`,
        );
        continue;
      }
    }

    if (Array.isArray(propSchema.enum) && propSchema.enum.length > 0) {
      if (!propSchema.enum.includes(coerced[key])) {
        const allowed = propSchema.enum.map((v: unknown) => JSON.stringify(v)).join(", ");
        issues.push(
          `field '${key}': expected one of [${allowed}], got ${JSON.stringify(coerced[key])}`,
        );
      }
    }
  }

  if (issues.length > 0) {
    return {
      ok: false,
      issues,
      error: `Invalid arguments for ${toolName}: ${issues.join("; ")}`,
    };
  }

  return { ok: true, args: coerced };
}
