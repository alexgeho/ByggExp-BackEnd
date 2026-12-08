import { isoWeekKey, leadWeeks } from "./lead-weeks";

describe("isoWeekKey", () => {
  it("numbers ISO weeks (week 1 holds the first Thursday)", () => {
    expect(isoWeekKey(new Date("2026-12-07T00:00:00Z"))).toBe("2026-W50");
    expect(isoWeekKey(new Date("2026-12-28T00:00:00Z"))).toBe("2026-W53");
    expect(isoWeekKey(new Date("2027-01-04T00:00:00Z"))).toBe("2027-W01");
    expect(isoWeekKey(new Date("2024-12-30T00:00:00Z"))).toBe("2025-W01");
  });
});

describe("leadWeeks", () => {
  const now = new Date("2026-12-08T10:00:00Z"); // Tuesday, week 50

  it("returns the last 12 weeks, newest first, zeros for empty weeks", () => {
    const rows = leadWeeks([], [], now);
    expect(rows).toHaveLength(12);
    expect(rows[0]).toEqual({
      week: "2026-W50",
      start: "2026-12-07",
      registrations: 0,
      demoRequests: 0,
    });
    expect(rows[11].start).toBe("2026-09-21");
  });

  it("counts by Stockholm week and drops older leads", () => {
    const rows = leadWeeks(
      [
        new Date("2026-12-07T08:00:00Z"),
        new Date("2026-12-06T23:30:00Z"), // Monday 00:30 in Stockholm → week 50
        new Date("2026-12-01T12:00:00Z"),
        new Date("2025-01-01T12:00:00Z"), // too old
      ],
      [new Date("2026-12-06T22:30:00Z")], // Sunday 23:30 in Stockholm → week 49
      now,
    );
    expect(rows[0]).toMatchObject({ registrations: 2, demoRequests: 0 });
    expect(rows[1]).toMatchObject({
      week: "2026-W49",
      registrations: 1,
      demoRequests: 1,
    });
    const total = rows.reduce((s, r) => s + r.registrations, 0);
    expect(total).toBe(3);
  });
});
