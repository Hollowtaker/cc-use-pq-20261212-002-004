export type Supply = "reclaimed" | "rain" | "desalinated";
export type Purpose = "cooling" | "rinsing" | "process";
export type Direction = "intake" | "discharge";

interface Common {
  site: string;
  period: number;
}

export interface Approval extends Common {
  kind: "approval";
  water: Supply;
  purpose: Purpose;
  validFrom: number;
  validUntil: number;
  revision: number;
  maximum: number;
}

export interface Calibration extends Common {
  kind: "calibration";
  meter: string;
  revision: number;
  validFrom: number;
  validUntil: number;
  numerator: number;
  denominator: number;
  direction: Direction;
}

export interface Counter extends Common {
  kind: "counter";
  meter: string;
  minute: number;
  value: number;
  calibration: number;
  water: Supply;
  purpose: Purpose;
  direction: Direction;
}

export interface PeriodStatement extends Common {
  kind: "statement";
  purpose: Purpose;
  start: number;
  end: number;
  openingStock: number;
  closingStock: number;
  maximumDeficit: number;
}

export type Entry = Approval | Calibration | Counter | PeriodStatement;
export type Kind = Entry["kind"];

const KINDS = ["approval", "calibration", "counter", "statement"] as const;
const SUPPLIES = ["reclaimed", "rain", "desalinated"] as const;
const PURPOSES = ["cooling", "rinsing", "process"] as const;
const DIRECTIONS = ["intake", "discharge"] as const;
const ID_PATTERN = /^[A-Z][A-Z0-9-]{0,19}$/u;

export function kindCode(kind: Kind): number {
  const code = KINDS.indexOf(kind) + 1;
  if (code === 0) {
    throw new RangeError("unknown record kind");
  }
  return code;
}

export function kindName(code: number): Kind {
  const value = KINDS[code - 1];
  if (!value) {
    throw new RangeError("unknown record kind");
  }
  return value;
}

function object(input: unknown): Record<string, unknown> {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new RangeError("record must be an object");
  }
  return input as Record<string, unknown>;
}

function fields(input: Record<string, unknown>, keys: string[]): void {
  const names = ["kind", "site", "period", ...keys];
  if (Object.keys(input).length !== names.length || !names.every(key => Object.hasOwn(input, key))) {
    throw new RangeError("record fields do not match its format");
  }
}

export function siteId(value: unknown): string {
  if (typeof value !== "string" || !ID_PATTERN.test(value)) {
    throw new RangeError("invalid identifier");
  }
  return value;
}

export function integer(value: unknown, min: number, max: number, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError("invalid " + field);
  }
  return value;
}

function member<T extends string>(input: unknown, allowed: readonly T[], field: string): T {
  if (typeof input !== "string" || !allowed.some(value => value === input)) {
    throw new RangeError("invalid " + field);
  }
  return input as T;
}

export function minute(value: unknown, field = "minute"): number {
  return integer(value, 0, 44_640, field);
}

export function periodNumber(value: unknown): number {
  return integer(value, 1, 999_999, "period");
}

export function purposeName(value: unknown): Purpose {
  return member(value, PURPOSES, "purpose");
}

function interval(from: unknown, until: unknown): { validFrom: number; validUntil: number } {
  const validFrom = minute(from, "validFrom");
  const validUntil = minute(until, "validUntil");
  if (validFrom >= validUntil) {
    throw new RangeError("empty validity interval");
  }
  return { validFrom, validUntil };
}

export function parseEntry(expected: Kind, input: unknown): Entry {
  const row = object(input);
  if (row.kind !== expected) {
    throw new RangeError("payload kind does not match directory");
  }
  const shared = { site: siteId(row.site), period: periodNumber(row.period) };
  if (expected === "approval") {
    fields(row, ["water", "purpose", "revision", "validFrom", "validUntil", "maximum"]);
    return {
      kind: expected, ...shared,
      water: member(row.water, SUPPLIES, "water"),
      purpose: purposeName(row.purpose),
      revision: integer(row.revision, 1, 65_535, "revision"),
      ...interval(row.validFrom, row.validUntil),
      maximum: integer(row.maximum, 1, 1_000_000_000, "maximum"),
    };
  }
  if (expected === "calibration") {
    fields(row, ["meter", "revision", "validFrom", "validUntil", "numerator", "denominator", "direction"]);
    return {
      kind: expected, ...shared, meter: siteId(row.meter),
      revision: integer(row.revision, 1, 65_535, "revision"),
      ...interval(row.validFrom, row.validUntil),
      numerator: integer(row.numerator, 1, 1_000, "numerator"),
      denominator: integer(row.denominator, 1, 1_000, "denominator"),
      direction: member(row.direction, DIRECTIONS, "direction"),
    };
  }
  if (expected === "counter") {
    fields(row, ["meter", "minute", "value", "calibration", "water", "purpose", "direction"]);
    return {
      kind: expected, ...shared, meter: siteId(row.meter),
      minute: minute(row.minute),
      value: integer(row.value, 0, 1_000_000_000, "value"),
      calibration: integer(row.calibration, 1, 65_535, "calibration"),
      water: member(row.water, SUPPLIES, "water"),
      purpose: purposeName(row.purpose),
      direction: member(row.direction, DIRECTIONS, "direction"),
    };
  }
  fields(row, ["purpose", "start", "end", "openingStock", "closingStock", "maximumDeficit"]);
  const { validFrom: start, validUntil: end } = interval(row.start, row.end);
  return {
    kind: expected, ...shared, purpose: purposeName(row.purpose), start, end,
    openingStock: integer(row.openingStock, 0, 1_000_000_000, "opening stock"),
    closingStock: integer(row.closingStock, 0, 1_000_000_000, "closing stock"),
    maximumDeficit: integer(row.maximumDeficit, 0, 1_000_000_000, "maximum deficit"),
  };
}
