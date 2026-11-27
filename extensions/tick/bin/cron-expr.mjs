// cron-expr.mjs — standard 5-field cron expressions: parsing, validation,
// launchd calendar expansion, and next/previous-fire math.
//
// Grammar per field (numeric only; no JAN/MON names):
//   *  |  a  |  a-b  |  */n  |  a-b/n  |  comma-separated lists of those
// Fields: minute (0-59), hour (0-23), day-of-month (1-31), month (1-12),
// day-of-week (0-7; both 0 and 7 mean Sunday, deduplicated to 0).
//
// Day semantics follow Vixie cron: when BOTH day-of-month and day-of-week
// are restricted (neither field starts with `*`), a day matches when EITHER
// field matches (OR). When at least one starts with `*` — including `*/n` —
// the two day bitmaps are ANDed: a plain `*` bitmap is full (so only the
// other field restricts), but `*/n` keeps its stepped bitmap, so
// `0 9 */2 * 5` fires on odd-numbered Fridays only (cronie cron.c:
// DOM_STAR || DOW_STAR ? dom && dow : dom || dow).
// launchd has no OR within one StartCalendarInterval dict, so the OR case
// expands to two dict groups; the AND case fits one group (dict keys AND).
//
// This module is the single shared interpretation used by the launchd
// backend (calendar dicts), the cron backend (expression passthrough), and
// next/previous-fire in schedule.mjs.

import { fail } from "./errors.mjs";

// Upper bound on StartCalendarInterval dicts generated for one job, so a
// wide expression cannot produce thousands of launchd entries. The cron
// backend renders one line and is not subject to this cap.
export const MAX_CRON_CALENDAR_ENTRIES = 1024;

const FIELD_SPECS = [
  { name: "minute", min: 0, max: 59, fullCount: 60 },
  { name: "hour", min: 0, max: 23, fullCount: 24 },
  { name: "day-of-month", min: 1, max: 31, fullCount: 31 },
  { name: "month", min: 1, max: 12, fullCount: 12 },
  // 0 and 7 both mean Sunday, so a full week is 7 distinct values.
  { name: "day-of-week", min: 0, max: 7, fullCount: 7 },
];

const ITEM_REGEX = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/;

function parseField(text, spec, expr) {
  // Vixie cron sets DOM_STAR/DOW_STAR from the field's first character, so
  // `*/2` counts as a star for the AND/OR decision even though its bitmap
  // is restricted.
  const star = text.startsWith("*");
  const values = new Set();
  for (const item of text.split(",")) {
    const m = item.match(ITEM_REGEX);
    if (!m) {
      fail(`invalid cron expression '${expr}': bad ${spec.name} item '${item}' (allowed: *, a, a-b, */n, a-b/n, comma lists)`, 2);
    }
    const [, base, stepText] = m;
    const step = stepText === undefined ? 1 : Number(stepText);
    if (step < 1) {
      fail(`invalid cron expression '${expr}': ${spec.name} step must be >= 1 (got '${item}')`, 2);
    }
    let lo;
    let hi;
    if (base === "*") {
      lo = spec.min;
      hi = spec.max;
    } else if (base.includes("-")) {
      const [a, b] = base.split("-").map(Number);
      if (a > b) {
        fail(`invalid cron expression '${expr}': ${spec.name} range '${base}' is reversed (a-b needs a <= b)`, 2);
      }
      lo = a;
      hi = b;
    } else {
      if (stepText !== undefined) {
        fail(`invalid cron expression '${expr}': ${spec.name} item '${item}': a single value with a step needs a range (use ${base}-${spec.max}/${stepText})`, 2);
      }
      lo = Number(base);
      hi = lo;
    }
    if (lo < spec.min || hi > spec.max) {
      fail(`invalid cron expression '${expr}': ${spec.name} '${item}' out of range ${spec.min}-${spec.max}`, 2);
    }
    for (let v = lo; v <= hi; v += step) {
      values.add(spec.name === "day-of-week" && v === 7 ? 0 : v);
    }
  }
  return { values: [...values].sort((a, b) => a - b), star };
}

// Parse and validate a 5-field expression. Throws PiTickError (code 2) on
// any invalid input. Returns sorted value sets, the Vixie star flags, and
// full-range flags (a field covering its whole range renders as a wildcard).
export function parseCronExpr(expr) {
  if (typeof expr !== "string" || expr.trim() === "") {
    fail(`invalid cron expression: expected a non-empty 5-field string`, 2);
  }
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) {
    fail(`invalid cron expression '${expr}': expected 5 fields (minute hour day-of-month month day-of-week), got ${fields.length}`, 2);
  }
  const parsed = fields.map((text, i) => parseField(text, FIELD_SPECS[i], expr));
  const [minute, hour, dom, month, dow] = parsed;
  return {
    expr: fields.join(" "),
    minutes: minute.values,
    hours: hour.values,
    doms: dom.values,
    months: month.values,
    dows: dow.values,
    domStar: dom.star,
    dowStar: dow.star,
    minutesFull: minute.values.length === FIELD_SPECS[0].fullCount,
    hoursFull: hour.values.length === FIELD_SPECS[1].fullCount,
    domsFull: dom.values.length === FIELD_SPECS[2].fullCount,
    monthsFull: month.values.length === FIELD_SPECS[3].fullCount,
    dowsFull: dow.values.length === FIELD_SPECS[4].fullCount,
  };
}

// Expand to launchd StartCalendarInterval dicts. A field covering its full
// range is omitted (launchd treats a missing key as a wildcard). Returns
// { dicts } or { error } when the expansion exceeds MAX_CRON_CALENDAR_ENTRIES.
export function cronCalendarDicts(p) {
  const monthVals = p.monthsFull ? [null] : p.months;
  const hourVals = p.hoursFull ? [null] : p.hours;
  const minuteVals = p.minutesFull ? [null] : p.minutes;

  // Day groups: with either star flag set (field starts with `*`, including
  // `*/n`), Vixie ANDs the two day bitmaps — one group; a full bitmap is a
  // wildcard, a stepped `*/n` bitmap still restricts. With neither star, the
  // fields OR — two groups (Day-only dicts + Weekday-only dicts) — unless a
  // full set on either side collapses OR to "every day".
  let dayGroups;
  if (p.domStar || p.dowStar) {
    dayGroups = [{ day: p.domsFull ? null : p.doms, weekday: p.dowsFull ? null : p.dows }];
  } else if (p.domsFull || p.dowsFull) {
    dayGroups = [{ day: null, weekday: null }];
  } else {
    dayGroups = [{ day: p.doms, weekday: null }, { day: null, weekday: p.dows }];
  }

  const groupCount = (g) => monthVals.length
    * (g.day ? g.day.length : 1)
    * (g.weekday ? g.weekday.length : 1)
    * hourVals.length * minuteVals.length;
  const total = dayGroups.reduce((n, g) => n + groupCount(g), 0);
  if (total > MAX_CRON_CALENDAR_ENTRIES) {
    return { error: `cron expression '${p.expr}' expands to ${total} launchd calendar entries (max ${MAX_CRON_CALENDAR_ENTRIES}); narrow the fields` };
  }

  const dicts = [];
  for (const g of dayGroups) {
    for (const mo of monthVals) {
      for (const d of g.day ?? [null]) {
        for (const wd of g.weekday ?? [null]) {
          for (const h of hourVals) {
            for (const mi of minuteVals) {
              const dict = {};
              if (mo !== null) dict.Month = mo;
              if (d !== null) dict.Day = d;
              if (wd !== null) dict.Weekday = wd;
              if (h !== null) dict.Hour = h;
              if (mi !== null) dict.Minute = mi;
              dicts.push(dict);
            }
          }
        }
      }
    }
  }
  return { dicts };
}

// Does this local calendar day match the expression's month/day fields?
function dayMatches(p, d) {
  if (!p.months.includes(d.getMonth() + 1)) return false;
  const domOk = p.doms.includes(d.getDate());
  const dowOk = p.dows.includes(d.getDay());
  // Vixie: either star flag -> AND of both bitmaps (a plain `*` bitmap is
  // full; `*/n` still restricts). Neither star -> OR.
  if (p.domStar || p.dowStar) return domOk && dowOk;
  return domOk || dowOk;
}

// 8 years of days covers the longest real gap (Feb 29 across a skipped
// century leap year, e.g. 2096 -> 2104). Expressions with no match inside
// this horizon (e.g. Feb 31) never fire and are rejected at add time.
const DAY_HORIZON = 366 * 8 + 2;

// First fire strictly after `now`, as a local-wall-clock Date (or null when
// the expression never fires). Walks days, then the sorted hour/minute pairs
// of the first matching day — no minute-by-minute scan over years.
export function nextCronFire(p, now) {
  const t = new Date(now);
  t.setSeconds(0, 0);
  t.setMinutes(t.getMinutes() + 1);
  const day = new Date(t);
  day.setHours(0, 0, 0, 0);
  for (let i = 0; i < DAY_HORIZON; i++) {
    if (dayMatches(p, day)) {
      for (const h of p.hours) {
        for (const m of p.minutes) {
          const cand = new Date(day);
          cand.setHours(h, m, 0, 0);
          if (cand.getTime() >= t.getTime()) return cand;
        }
      }
    }
    day.setDate(day.getDate() + 1);
  }
  return null;
}

// Most recent fire at or before `now` (used by doctor), or null.
export function prevCronFire(p, now) {
  const t = new Date(now);
  t.setSeconds(0, 0);
  const day = new Date(t);
  day.setHours(0, 0, 0, 0);
  for (let i = 0; i < DAY_HORIZON; i++) {
    if (dayMatches(p, day)) {
      for (let hi = p.hours.length - 1; hi >= 0; hi--) {
        for (let mi = p.minutes.length - 1; mi >= 0; mi--) {
          const cand = new Date(day);
          cand.setHours(p.hours[hi], p.minutes[mi], 0, 0);
          if (cand.getTime() <= t.getTime()) return cand;
        }
      }
    }
    day.setDate(day.getDate() - 1);
  }
  return null;
}