// Swedish public holidays plus the eves that are days off in construction
// (julafton, nyårsafton, midsommarafton). The planned-hours baseline skips
// these days the same way it skips Saturday/Sunday (owner 2026-12-30).

const cache = new Map<number, Set<string>>();

function key(y: number, m: number, d: number): string {
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

function shift(y: number, m: number, d: number, days: number): string {
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return t.toISOString().slice(0, 10);
}

// Easter Sunday (Gregorian, anonymous algorithm) as [month, day].
export function easterSunday(y: number): [number, number] {
  const a = y % 19;
  const b = Math.floor(y / 100);
  const c = y % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return [month, day];
}

export function swedishDaysOff(y: number): Set<string> {
  const hit = cache.get(y);
  if (hit) return hit;
  const [em, ed] = easterSunday(y);
  // Midsommarafton = the Friday between 19 and 25 June.
  let midsummerEve = 19;
  while (new Date(Date.UTC(y, 5, midsummerEve)).getUTCDay() !== 5) midsummerEve += 1;
  // Alla helgons dag = the Saturday between 31 Oct and 6 Nov.
  const allSaints = shift(y, 10, 31, (6 - new Date(Date.UTC(y, 9, 31)).getUTCDay() + 7) % 7);
  const set = new Set<string>([
    key(y, 1, 1), // Nyårsdagen
    key(y, 1, 6), // Trettondedag jul
    shift(y, em, ed, -2), // Långfredagen
    key(y, em, ed), // Påskdagen
    shift(y, em, ed, 1), // Annandag påsk
    key(y, 5, 1), // Första maj
    shift(y, em, ed, 39), // Kristi himmelsfärdsdag
    shift(y, em, ed, 49), // Pingstdagen
    key(y, 6, 6), // Nationaldagen
    key(y, 6, midsummerEve), // Midsommarafton
    key(y, 6, midsummerEve + 1), // Midsommardagen
    allSaints, // Alla helgons dag
    key(y, 12, 24), // Julafton
    key(y, 12, 25), // Juldagen
    key(y, 12, 26), // Annandag jul
    key(y, 12, 31), // Nyårsafton
  ]);
  cache.set(y, set);
  return set;
}

// "YYYY-MM-DD" → true on a Swedish public holiday / day-off eve.
export function isSwedishDayOff(date: string): boolean {
  const y = Number(date.slice(0, 4));
  if (!Number.isFinite(y)) return false;
  return swedishDaysOff(y).has(date.slice(0, 10));
}
