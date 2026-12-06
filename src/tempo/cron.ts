/**
 * Moventum Tempo — tz-aware cron parser (zero dependencies, ~150 lines).
 *
 * Standard 5-field cron: minute hour day-of-month month day-of-week.
 * Supported per-field syntax: star | number | "a-b" | "star/n" (star over step) | "a-b/n" | comma lists.
 * DOM/DOW semantics follow vixie cron: when BOTH are restricted, the union (OR) fires.
 *
 * Timezone handling: a moment matches if its wall-clock fields in `tz` (via
 * Intl.DateTimeFormat.formatToParts, full-icu is default since Node 13) satisfy the fields.
 * nextDue() walks forward minute-by-minute from the start point (fast in practice: the worst
 * common case, "next 09:00", scans ~1440 minutes; hard cap 366 days guards degenerate exprs
 * like "0 0 30 2 *" that never match).
 */

// ── Field parsing ────────────────────────────────────────
const RANGES: Array<{ min: number; max: number; names?: Record<string, number> }> = [
  { min: 0, max: 59 }, // minute
  { min: 0, max: 23 }, // hour
  { min: 1, max: 31 }, // day of month
  { min: 1, max: 12, names: { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 } }, // month
  { min: 0, max: 6, names: { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 } }, // day of week
];

export interface ParsedCron {
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  domRestricted: boolean; // dom field is not "*"
  dowRestricted: boolean; // dow field is not "*"
}

function parseField(field: string, idx: number): { values: Set<number>; star: boolean } {
  const range = RANGES[idx];
  const expand = (part: string): Set<number> => {
    let [body, stepStr] = part.split("/");
    const step = stepStr !== undefined ? Number(stepStr) : 1;
    if (!Number.isInteger(step) || step < 1) throw new Error(`cron: invalid step in "${part}"`);
    let lo: number, hi: number;
    if (body === "*") {
      lo = range.min;
      hi = range.max;
    } else if (body.includes("-")) {
      const [a, b] = body.split("-");
      lo = resolveName(a, range);
      hi = resolveName(b, range);
    } else {
      lo = resolveName(body, range);
      hi = stepStr !== undefined ? range.max : lo; // "5/2" == "5-max/2" (vixie cron)
    }
    if (lo < range.min || hi > range.max || lo > hi) throw new Error(`cron: value out of range in "${part}" (field ${idx})`);
    const out = new Set<number>();
    for (let v = lo; v <= hi; v += step) out.add(v);
    return out;
  };
  const star = field.trim() === "*";
  const values = new Set<number>();
  for (const part of field.split(",")) {
    for (const v of expand(part.trim())) values.add(v);
  }
  return { values, star };
}

function resolveName(token: string, range: { min: number; max: number; names?: Record<string, number> }): number {
  const t = token.toLowerCase();
  if (range.names && t in range.names) return range.names[t];
  const n = Number(token);
  if (!Number.isInteger(n)) throw new Error(`cron: invalid value "${token}"`);
  return n === 7 && range.max === 6 ? 0 : n; // dow: 7 == Sunday == 0
}

/** Parse a 5-field cron expression (throws with a locatable message on any malformation). */
export function parseCron(expr: string): ParsedCron {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) throw new Error(`cron: expected 5 fields, got ${fields.length} in "${expr}"`);
  const [min, hour, dom, mon, dow] = fields.map(parseField);
  return {
    minutes: min.values,
    hours: hour.values,
    daysOfMonth: dom.values,
    months: mon.values,
    daysOfWeek: dow.values,
    domRestricted: !dom.star,
    dowRestricted: !dow.star,
  };
}

// ── Matching ─────────────────────────────────────────────
export interface WallClock {
  minute: number;
  hour: number;
  day: number;
  month: number; // 1-12
  dow: number; // 0-6, Sunday = 0
}

function dayMatches(p: ParsedCron, f: WallClock): boolean {
  const domOk = p.daysOfMonth.has(f.day);
  const dowOk = p.daysOfWeek.has(f.dow);
  if (p.domRestricted && p.dowRestricted) return domOk || dowOk; // vixie cron union rule
  if (p.domRestricted) return domOk;
  if (p.dowRestricted) return dowOk;
  return true;
}

export function cronMatches(p: ParsedCron, f: WallClock): boolean {
  return p.minutes.has(f.minute) && p.hours.has(f.hour) && p.months.has(f.month) && dayMatches(p, f);
}

// ── Timezone wall-clock fields ───────────────────────────
const partsCache = new Map<string, Intl.DateTimeFormat>();

/** Wall-clock fields of a UTC instant as seen in `tz` (cached formatter per zone). */
export function tzWallClock(atMs: number, tz: string): WallClock {
  let fmt = partsCache.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hour12: false,
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
    });
    partsCache.set(tz, fmt);
  }
  const parts = Object.fromEntries(fmt.formatToParts(new Date(atMs)).map((p) => [p.type, p.value]));
  return {
    minute: Number(parts.minute),
    hour: Number(parts.hour) % 24, // "24:xx" midnight quirk on some ICU builds
    day: Number(parts.day),
    month: Number(parts.month),
    dow: tzDow(new Date(atMs), tz),
  };
}

function tzDow(at: Date, tz: string): number {
  // weekday is timezone-dependent; derive it from the zone's date string (en-US gives a weekday part)
  let fmt = weekdayCache.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short" });
    weekdayCache.set(tz, fmt);
  }
  const short = fmt.format(at).slice(0, 3).toLowerCase();
  const map: Record<string, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
  return map[short] ?? 0;
}

const weekdayCache = new Map<string, Intl.DateTimeFormat>();

/** Validate a tz string without computing anything (throws RangeError on unknown zone). */
export function assertValidTz(tz: string): void {
  new Intl.DateTimeFormat("en-US", { timeZone: tz }); // throws for unknown zones
}

// ── Next due ─────────────────────────────────────────────
/** SQLite datetime string ("YYYY-MM-DD HH:MM:SS", UTC) — the Barrel's canonical timestamp format. */
export function toSqliteTs(ms: number): string {
  return new Date(ms).toISOString().replace("T", " ").slice(0, 19);
}

/** Parse a SQLite datetime string (or ISO) to epoch ms; NaN on garbage. */
export function fromSqliteTs(ts: string): number {
  return Date.parse(ts.includes("T") ? ts : ts.replace(" ", "T") + "Z");
}

/**
 * Next epoch-ms (aligned to a whole minute) strictly after `fromMs` at which the cron fires in `tz`.
 * Returns null when nothing matches within 366 days (degenerate expression).
 */
export function nextDue(p: ParsedCron, fromMs: number, tz: string): number | null {
  let t = Math.floor(fromMs / 60000) * 60000 + 60000; // next whole minute
  const limit = t + 366 * 24 * 60 * 60000;
  for (; t < limit; t += 60000) {
    if (cronMatches(p, tzWallClock(t, tz))) return t;
  }
  return null;
}
