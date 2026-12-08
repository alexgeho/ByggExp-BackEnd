// Per-week lead counts for the superadmin "Leads" view: ISO weeks in
// Stockholm time, newest week first, always `weeks` rows (empty weeks = 0).

const DAY = 86_400_000;

// Stockholm calendar day of an instant, as a UTC-midnight Date.
const stockholmDay = (d: Date) =>
  new Date(
    `${d.toLocaleDateString("sv-SE", { timeZone: "Europe/Stockholm" })}T00:00:00Z`,
  );

// Monday of the ISO week of a UTC-midnight day.
const mondayOf = (day: Date) =>
  new Date(day.getTime() - ((day.getUTCDay() + 6) % 7) * DAY);

// "2026-W49" for the ISO week starting on `monday`.
export function isoWeekKey(monday: Date): string {
  const thursday = new Date(monday.getTime() + 3 * DAY);
  const year = thursday.getUTCFullYear();
  const jan1 = Date.UTC(year, 0, 1);
  const week = Math.floor((thursday.getTime() - jan1) / DAY / 7) + 1;
  return `${year}-W${String(week).padStart(2, "0")}`;
}

export type LeadWeek = {
  week: string; // ISO week, e.g. "2026-W49"
  start: string; // Monday, "YYYY-MM-DD"
  registrations: number;
  demoRequests: number;
};

export function leadWeeks(
  registrations: Date[],
  demoRequests: Date[],
  now: Date,
  weeks = 12,
): LeadWeek[] {
  const thisMonday = mondayOf(stockholmDay(now));
  const rows: LeadWeek[] = [];
  const byStart = new Map<string, LeadWeek>();
  for (let i = 0; i < weeks; i++) {
    const monday = new Date(thisMonday.getTime() - i * 7 * DAY);
    const start = monday.toISOString().slice(0, 10);
    const row = {
      week: isoWeekKey(monday),
      start,
      registrations: 0,
      demoRequests: 0,
    };
    rows.push(row);
    byStart.set(start, row);
  }
  const count = (dates: Date[], key: "registrations" | "demoRequests") => {
    for (const d of dates) {
      const start = mondayOf(stockholmDay(d)).toISOString().slice(0, 10);
      const row = byStart.get(start);
      if (row) row[key]++;
    }
  };
  count(registrations, "registrations");
  count(demoRequests, "demoRequests");
  return rows;
}
