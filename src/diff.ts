import type { FieldDiff, MatchRule } from "./types.js";

/**
 * Deterministic field comparison between expected and actual read-back state.
 *
 * Rules, chosen by the shape of the expected value:
 * - **partial**: expected is a plain object -> only the keys present in expected are
 *   compared, recursively (nested objects, e.g. Stripe `metadata`).
 * - **includes**: expected is `{ $includes: [...] }`, or the field is a tag field
 *   (`tags`, `*.tags`) and expected is an array -> every expected element must be
 *   present in the actual array. Extra actual elements are allowed.
 * - **contains**: expected is `{ $contains: "text" }` -> actual string contains it.
 * - **exists**: expected is `{ $exists: true | false }`.
 * - **oneOf**: expected is `{ $oneOf: [...] }` -> actual equals one of the values.
 * - **numeric**: both sides are numbers, or one is a number and the other a numeric
 *   string (HubSpot returns numbers as strings) -> compared numerically.
 * - **exact**: everything else -> strict deep equality (arrays compared in full, in order).
 *
 * Dot paths in expected keys (e.g. `"metadata.plan"`) are resolved against actual.
 */

type Obj = Record<string, unknown>;

function isPlainObject(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isTagField(path: string): boolean {
  const leaf = path.split(".").pop() ?? path;
  return leaf === "tags" || leaf.endsWith("_tags");
}

function numericValue(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && v.trim() !== "" && /^-?\d+(\.\d+)?$/.test(v.trim())) {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    return ka.length === kb.length && ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]));
  }
  return false;
}

/** Read a dot path from an object. Returns `undefined` if any segment is missing. */
export function getPath(obj: unknown, path: string): unknown {
  if (!path) return obj;
  let cur: unknown = obj;
  for (const seg of path.split(".")) {
    if (cur === null || cur === undefined) return undefined;
    if (Array.isArray(cur) && /^\d+$/.test(seg)) {
      cur = cur[Number(seg)];
    } else if (typeof cur === "object") {
      cur = (cur as Obj)[seg];
    } else {
      return undefined;
    }
  }
  return cur;
}

function join(base: string, key: string): string {
  return base ? `${base}.${key}` : key;
}

function operatorOf(expected: unknown): string | null {
  if (!isPlainObject(expected)) return null;
  const keys = Object.keys(expected);
  if (keys.length === 1 && keys[0]!.startsWith("$")) return keys[0]!;
  return null;
}

function compareField(field: string, expected: unknown, actual: unknown, out: FieldDiff[]): void {
  const op = operatorOf(expected);

  if (op) {
    const arg = (expected as Obj)[op];
    switch (op) {
      case "$includes": {
        const wanted = Array.isArray(arg) ? arg : [arg];
        const ok = Array.isArray(actual) && wanted.every((w) => actual.some((a) => deepEqual(a, w) || numericEqualIfBoth(a, w)));
        push(out, field, expected, actual, ok, "includes", ok ? undefined : "actual array does not include every expected element");
        return;
      }
      case "$contains": {
        const ok = typeof actual === "string" && typeof arg === "string" && actual.includes(arg);
        push(out, field, expected, actual, ok, "contains", ok ? undefined : "actual string does not contain expected text");
        return;
      }
      case "$exists": {
        const present = actual !== undefined && actual !== null;
        const ok = present === Boolean(arg);
        push(out, field, expected, actual, ok, "exists", ok ? undefined : `expected field to ${arg ? "" : "not "}exist`);
        return;
      }
      case "$oneOf": {
        const options = Array.isArray(arg) ? arg : [arg];
        const ok = options.some((o) => deepEqual(o, actual) || numericEqualIfBoth(o, actual));
        push(out, field, expected, actual, ok, "oneOf", ok ? undefined : "actual value is not one of the expected values");
        return;
      }
      default:
        push(out, field, expected, actual, false, "exact", `unknown operator ${op}`);
        return;
    }
  }

  if (isPlainObject(expected)) {
    if (actual === undefined) {
      push(out, field, expected, actual, false, "partial", "field missing in read-back");
      return;
    }
    if (!isPlainObject(actual)) {
      push(out, field, expected, actual, false, "partial", "actual value is not an object");
      return;
    }
    for (const key of Object.keys(expected)) {
      compareField(join(field, key), expected[key], getPath(actual, key), out);
    }
    return;
  }

  if (Array.isArray(expected) && isTagField(field)) {
    const ok = Array.isArray(actual) && expected.every((w) => (actual as unknown[]).some((a) => deepEqual(a, w)));
    push(out, field, expected, actual, ok, "includes", ok ? undefined : "actual tags do not include every expected tag");
    return;
  }

  if (actual === undefined) {
    push(out, field, expected, actual, false, "exact", "field missing in read-back");
    return;
  }

  const ne = numericValue(expected);
  const na = numericValue(actual);
  const mixedNumeric =
    ne !== null && na !== null && (typeof expected === "number" || typeof actual === "number") && typeof expected !== typeof actual;
  const bothNumbers = typeof expected === "number" && typeof actual === "number";
  if (bothNumbers || mixedNumeric) {
    const ok = ne === na;
    push(out, field, expected, actual, ok, "numeric", ok ? undefined : "numeric values differ");
    return;
  }

  const ok = deepEqual(expected, actual);
  push(out, field, expected, actual, ok, "exact", ok ? undefined : "values differ");
}

function numericEqualIfBoth(a: unknown, b: unknown): boolean {
  const na = numericValue(a);
  const nb = numericValue(b);
  return na !== null && nb !== null && na === nb && (typeof a === "number" || typeof b === "number");
}

function push(out: FieldDiff[], field: string, expected: unknown, actual: unknown, match: boolean, rule: MatchRule, reason?: string): void {
  const d: FieldDiff = { field, expected, actual: actual === undefined ? null : actual, match, rule };
  if (!match && reason) d.reason = reason;
  out.push(d);
}

/**
 * Diff `expected` against the normalized `actual` snapshot.
 * Returns one FieldDiff per leaf comparison, in expected-key order.
 */
export function diffFields(expected: Record<string, unknown>, actual: Record<string, unknown> | null): FieldDiff[] {
  const out: FieldDiff[] = [];
  for (const key of Object.keys(expected)) {
    const value = expected[key];
    if (isPlainObject(value) && !operatorOf(value) && key.includes(".")) {
      // Dot-path key pointing at a nested object: compare the nested object partially.
      const target = actual ? getPath(actual, key) : undefined;
      compareField(key, value, target, out);
      continue;
    }
    compareField(key, value, actual ? getPath(actual, key) : undefined, out);
  }
  return out;
}

export function allMatch(diffs: FieldDiff[]): boolean {
  return diffs.every((d) => d.match);
}
