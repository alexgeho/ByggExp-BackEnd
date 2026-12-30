import { easterSunday, isSwedishDayOff, swedishDaysOff } from "./swedish-holidays";

describe("swedish holidays", () => {
  it("computes Easter", () => {
    expect(easterSunday(2026)).toEqual([4, 5]);
    expect(easterSunday(2027)).toEqual([3, 28]);
  });

  it("lists 2027 days off", () => {
    expect([...swedishDaysOff(2027)].sort()).toEqual([
      "2027-01-01", "2027-01-06", "2027-03-26", "2027-03-28", "2027-03-29",
      "2027-05-01", "2027-05-06", "2027-05-16", "2027-06-06", "2027-06-25",
      "2027-06-26", "2027-11-06", "2027-12-24", "2027-12-25", "2027-12-26",
      "2027-12-31",
    ]);
  });

  it("flags Christmas 2026 but not ordinary weekdays", () => {
    expect(isSwedishDayOff("2026-12-24")).toBe(true);
    expect(isSwedishDayOff("2026-12-31")).toBe(true);
    expect(isSwedishDayOff("2026-12-22")).toBe(false);
    expect(isSwedishDayOff("2026-12-28")).toBe(false);
    expect(isSwedishDayOff("2026-06-19")).toBe(true); // midsommarafton 2026
  });
});
