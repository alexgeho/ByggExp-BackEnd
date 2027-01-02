// Körjournal — pure rules shared by Dagens rapport (saving trips) and the
// körjournal report (PDF / Excel). No database access here, so it is unit
// tested on its own.

import type { ShiftTrip } from "./schemas/shift.schema";

export const MAX_TRIPS_PER_DAY = 20;

const round1 = (n: number) => Math.round(n * 10) / 10;

const text = (value: unknown, max = 200) =>
  typeof value === "string" ? value.trim().slice(0, max) : "";

const odometer = (value: unknown): number | null => {
  const n = Number(value);
  return value === null || value === undefined || value === "" || !(n >= 0)
    ? null
    : Math.round(n);
};

const date = (value: unknown): Date | null => {
  if (typeof value !== "string" && !(value instanceof Date)) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
};

// A GPS trip only counts as one when the phone sent a measurement.
const gpsKmOf = (raw: Record<string, unknown>): number | null => {
  if (raw?.source !== "gps") return null;
  const n = Number(raw?.gpsKm);
  return raw?.gpsKm === null || raw?.gpsKm === undefined || !(n >= 0)
    ? null
    : round1(Math.min(n, 2000));
};

// Route control (owner 05.12): the part of a GPS trip driven outside the
// planned route's corridor — km, minutes, how far off at most and the points
// of that part (for the red piece on the admin's map). Null when none.
const MAX_DEVIATION_POINTS = 300;
export function sanitizeDeviation(raw: unknown): ShiftTrip["deviation"] {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const num = (v: unknown, max: number) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? round1(Math.min(n, max)) : 0;
  };
  const points = Array.isArray(r.points)
    ? (r.points as unknown[])
        .slice(0, MAX_DEVIATION_POINTS)
        .map((p) => (Array.isArray(p) ? [Number(p[0]), Number(p[1])] : null))
        .filter(
          (p): p is number[] =>
            !!p &&
            Number.isFinite(p[0]) &&
            Number.isFinite(p[1]) &&
            Math.abs(p[0]) <= 90 &&
            Math.abs(p[1]) <= 180,
        )
        .map(([lat, lng]) => [
          Math.round(lat * 1e5) / 1e5,
          Math.round(lng * 1e5) / 1e5,
        ])
    : [];
  const km = num(r.km, 2000);
  const minutes = Math.round(num(r.minutes, 24 * 60));
  const maxDistanceKm = num(r.maxDistanceKm, 2000);
  if (!km && !minutes && !points.length) return null;
  return { km, minutes, maxDistanceKm, points };
}

// Cleans what the app sent: trims text, drops empty rows, takes km from the
// odometer when km is missing, never lets a negative distance through.
export function sanitizeTrips(input: unknown): ShiftTrip[] {
  if (!Array.isArray(input)) return [];
  return input
    .slice(0, MAX_TRIPS_PER_DAY)
    .map((raw: Record<string, unknown>) => {
      const odometerStart = odometer(raw?.odometerStart);
      const odometerEnd = odometer(raw?.odometerEnd);
      const gpsKm = gpsKmOf(raw);
      let km = Math.max(0, Number(raw?.km) || 0);
      if (!km && odometerStart != null && odometerEnd != null) {
        km = Math.max(0, odometerEnd - odometerStart);
      }
      return {
        from: text(raw?.from),
        to: text(raw?.to),
        purpose: text(raw?.purpose),
        km: round1(Math.min(km, 2000)),
        odometerStart,
        odometerEnd,
        private: raw?.private === true,
        source: gpsKm === null ? ("manual" as const) : ("gps" as const),
        gpsKm,
        startedAt: gpsKm === null ? null : date(raw?.startedAt),
        endedAt: gpsKm === null ? null : date(raw?.endedAt),
        deviation: gpsKm === null ? null : sanitizeDeviation(raw?.deviation),
      };
    })
    .filter((t) => t.km > 0 || t.from || t.to || t.purpose);
}

// The day's tjänst km — what travelKm (Bilersättning) holds. Private trips
// stay in the körjournal but are never paid or counted here.
export function sumTripKm(trips: ShiftTrip[]): number {
  return round1(
    trips.reduce((sum, t) => sum + (t.private ? 0 : Number(t.km) || 0), 0),
  );
}

// Keeps trips and travelKm (what payroll pays) in step after a save:
// - trips sent: with trips, travelKm is their sum; an emptied list drops the
//   old sum unless a km was typed in the same save;
// - only km sent and it differs from the trips: the typed km wins and the
//   trips no longer describe it, so they are cleared (a km that only differs
//   by rounding to whole km is the same km).
// Call after travelKm itself has been applied.
export function reconcileTrips(
  shift: { trips?: ShiftTrip[]; travelKm?: number },
  dto: { trips?: unknown; travelKm?: number },
): boolean {
  if (dto.trips !== undefined) {
    const hadTrips = (shift.trips || []).length > 0;
    const clean = sanitizeTrips(dto.trips);
    shift.trips = clean;
    if (clean.length) shift.travelKm = sumTripKm(clean);
    else if (hadTrips && dto.travelKm === undefined) shift.travelKm = 0;
    return true;
  }
  const trips = shift.trips || [];
  if (dto.travelKm === undefined || !trips.length) return false;
  const sum = sumTripKm(trips);
  // Older screens send the day's km rounded to whole km: that is the same
  // km, so the trips stay and the exact sum is kept.
  if (Math.round(Number(dto.travelKm) || 0) === Math.round(sum)) {
    shift.travelKm = sum;
    return false;
  }
  shift.trips = [];
  return true;
}

// "↺ som förra gången": yesterday's trips without odometer readings or GPS
// measurement — those are unique to each trip, a copy is typed by hand.
export function tripsForRepeat(trips: ShiftTrip[] = []): ShiftTrip[] {
  return trips.map(({ from, to, purpose, km, private: isPrivate }) => ({
    from,
    to,
    purpose,
    km,
    ...(isPrivate ? { private: true } : {}),
    source: "manual" as const,
    gpsKm: null,
  }));
}

// How far the km may exceed the GPS measurement before it is flagged: GPS
// cuts corners a little, so 10 % and at least 1 km.
export const gpsTolerance = (gpsKm: number) => Math.max(1, gpsKm * 0.1);

// What the employer sees on a trip:
// - "gps": measured by the phone, km as measured (or less);
// - "gps-over": measured, but the km entered is higher than the GPS km;
// - "manual": typed by hand, nothing to compare with.
export type TripCheck = "gps" | "gps-over" | "manual";

export function tripCheck(trip: Partial<ShiftTrip>): TripCheck {
  if (trip?.source !== "gps" || trip.gpsKm === null || trip.gpsKm === undefined)
    return "manual";
  const km = Number(trip.km) || 0;
  return km > Number(trip.gpsKm) + gpsTolerance(Number(trip.gpsKm))
    ? "gps-over"
    : "gps";
}

export type KorjournalShift = {
  shiftDate: string;
  projectId?: string | null;
  projectNameSnapshot?: string;
  travelKm?: number;
  trips?: ShiftTrip[];
};

export type KorjournalRow = {
  date: string;
  from: string;
  to: string;
  purpose: string;
  km: number;
  odometerStart: number | null;
  odometerEnd: number | null;
  co2Kg: number | null;
  gpsKm: number | null;
  check: TripCheck;
  // true when the day only has km (no trips typed): to/purpose come from the
  // project, so the report marks the row instead of passing it off as typed.
  estimated: boolean;
  // The order of the day — the admin's Körjournal page filters on it.
  projectId?: string | null;
  // Privat resa: shown marked «Privat», left out of every total.
  private?: boolean;
};

export type KorjournalReport = {
  rows: KorjournalRow[];
  totalKm: number;
  totalCo2Kg: number | null;
  receiptsTotal: number;
  // Km confirmed by GPS (as measured, never more) vs the rest.
  gpsKm: number;
  manualKm: number;
  overCount: number;
  // Km of private trips — listed, never in totalKm.
  privateKm: number;
};

// One row per trip. A day with km but no trips (typed before the körjournal
// existed, or by an admin) becomes one row to the project's address, so the
// report and payroll never disagree on the kilometres.
export function buildKorjournal(
  shifts: KorjournalShift[],
  projectAddress: (projectId?: string | null) => string,
  co2GPerKm: number | null,
  receiptsTotal = 0,
): KorjournalReport {
  const co2 = (km: number) =>
    co2GPerKm && co2GPerKm > 0 ? Math.round(km * co2GPerKm) / 1000 : null;
  const rows: KorjournalRow[] = [];
  const sorted = [...shifts].sort((a, b) =>
    String(a.shiftDate).localeCompare(String(b.shiftDate)),
  );
  for (const s of sorted) {
    const trips = s.trips || [];
    if (trips.length) {
      for (const t of trips) {
        rows.push({
          date: s.shiftDate,
          from: t.from || "",
          to: t.to || projectAddress(s.projectId),
          purpose: t.purpose || s.projectNameSnapshot || "",
          km: Number(t.km) || 0,
          odometerStart: t.odometerStart ?? null,
          odometerEnd: t.odometerEnd ?? null,
          co2Kg: co2(Number(t.km) || 0),
          gpsKm: t.source === "gps" ? (t.gpsKm ?? null) : null,
          check: tripCheck(t),
          estimated: false,
          projectId: s.projectId ? String(s.projectId) : null,
          private: t.private === true,
        });
      }
    } else if ((Number(s.travelKm) || 0) > 0) {
      const km = Number(s.travelKm);
      rows.push({
        date: s.shiftDate,
        from: "",
        to: projectAddress(s.projectId),
        purpose: s.projectNameSnapshot || "",
        km,
        odometerStart: null,
        odometerEnd: null,
        co2Kg: co2(km),
        gpsKm: null,
        check: "manual",
        estimated: true,
        projectId: s.projectId ? String(s.projectId) : null,
        private: false,
      });
    }
  }
  // Totals are tjänst only: private trips are listed but never counted.
  const work = rows.filter((r) => !r.private);
  const totalKm = round1(work.reduce((sum, r) => sum + r.km, 0));
  // Sum of the tjänst rows, so "Totalt" always equals what is printed above.
  const totalCo2Kg =
    co2GPerKm && co2GPerKm > 0
      ? Math.round(work.reduce((sum, r) => sum + (r.co2Kg || 0), 0) * 1000) /
        1000
      : null;
  const gpsKm = round1(
    work.reduce(
      (sum, r) =>
        sum + (r.check === "manual" ? 0 : Math.min(r.km, r.gpsKm || 0)),
      0,
    ),
  );
  return {
    rows,
    totalKm,
    totalCo2Kg,
    gpsKm,
    manualKm: round1(totalKm - gpsKm),
    overCount: work.filter((r) => r.check === "gps-over").length,
    privateKm: round1(rows.reduce((sum, r) => sum + (r.private ? r.km : 0), 0)),
    receiptsTotal: Math.round(receiptsTotal * 100) / 100,
  };
}
