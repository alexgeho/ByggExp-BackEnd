import {
  reconcileTrips,
  tripsForRepeat,
  buildKorjournal,
  sanitizeTrips,
  sumTripKm,
  tripCheck,
} from "./korjournal";

describe("körjournal", () => {
  it("cleans trips: trims, drops empty rows, km from odometer", () => {
    const trips = sanitizeTrips([
      { from: "  Hem ", to: "Bygget", purpose: "Arbete", km: 12.34 },
      { from: "", to: "", purpose: "", km: 0 },
      { odometerStart: 1000, odometerEnd: 1025, to: "Grossist" },
      { km: -5, to: "X" },
    ]);
    expect(trips).toHaveLength(3);
    expect(trips[0]).toMatchObject({ from: "Hem", km: 12.3 });
    expect(trips[1].km).toBe(25);
    expect(trips[2].km).toBe(0);
  });

  it("caps the number of trips and the km of one trip", () => {
    const many = Array.from({ length: 30 }, () => ({ km: 5000, to: "A" }));
    const trips = sanitizeTrips(many);
    expect(trips).toHaveLength(20);
    expect(trips[0].km).toBe(2000);
  });

  it("trips sent: travelKm is their sum; emptied list drops the old sum", () => {
    const shift: { trips?: never[]; travelKm?: number } = { travelKm: 7 };
    expect(reconcileTrips(shift as never, {})).toBe(false);
    expect(shift.travelKm).toBe(7);
    reconcileTrips(shift as never, { trips: [{ km: 10.2 }, { km: 4.9 }] });
    expect(shift.travelKm).toBe(15.1);
    reconcileTrips(shift as never, { trips: [] });
    expect(shift.trips).toEqual([]);
    expect(shift.travelKm).toBe(0);
    expect(sumTripKm([])).toBe(0);
  });

  it("emptied list with a typed km in the same save keeps that km", () => {
    const shift = {
      trips: [{ from: "", to: "A", purpose: "", km: 10 }],
      travelKm: 12,
    };
    reconcileTrips(shift, { trips: [], travelKm: 12 });
    expect(shift.travelKm).toBe(12);
  });

  it("only km sent: same as the trips keeps them, different clears them", () => {
    const trips = [{ from: "", to: "A", purpose: "", km: 30 }];
    const same = { trips: [...trips], travelKm: 30 };
    expect(reconcileTrips(same, { travelKm: 30 })).toBe(false);
    expect(same.trips).toHaveLength(1);
    const changed = { trips: [...trips], travelKm: 50 };
    expect(reconcileTrips(changed, { travelKm: 50 })).toBe(true);
    expect(changed.trips).toEqual([]);
    expect(changed.travelKm).toBe(50);
  });

  it("a km rounded to whole km keeps the trips and the exact sum", () => {
    const shift = {
      trips: [
        { from: "", to: "A", purpose: "", km: 7.5 },
        { from: "", to: "B", purpose: "", km: 4 },
      ],
      travelKm: 11.5,
    };
    expect(reconcileTrips(shift, { travelKm: 12 })).toBe(false);
    expect(shift.trips).toHaveLength(2);
    expect(shift.travelKm).toBe(11.5);
  });

  it("repeat copies trips without odometer", () => {
    expect(
      tripsForRepeat([
        {
          from: "Hem",
          to: "A",
          purpose: "P",
          km: 5,
          odometerStart: 1,
          odometerEnd: 6,
        },
      ]),
    ).toEqual([
      {
        from: "Hem",
        to: "A",
        purpose: "P",
        km: 5,
        source: "manual",
        gpsKm: null,
      },
    ]);
  });

  it("report: one row per trip, km-only day goes to the project address", () => {
    const report = buildKorjournal(
      [
        {
          shiftDate: "2026-11-03",
          projectId: "p1",
          projectNameSnapshot: "Villa Ek",
          travelKm: 30,
          trips: [
            { from: "Hem", to: "", purpose: "", km: 20 },
            { from: "Bygget", to: "Beijer", purpose: "Material", km: 10 },
          ],
        },
        { shiftDate: "2026-11-01", projectId: "p2", travelKm: 8 },
        { shiftDate: "2026-11-02", projectId: "p2", travelKm: 0 },
      ],
      (id) => (id === "p1" ? "Ekvägen 1" : "Storgatan 2"),
      120,
      450.5,
    );
    expect(report.rows.map((r) => r.date)).toEqual([
      "2026-11-01",
      "2026-11-03",
      "2026-11-03",
    ]);
    expect(report.rows[0]).toMatchObject({ to: "Storgatan 2", km: 8 });
    expect(report.rows[1]).toMatchObject({
      to: "Ekvägen 1",
      purpose: "Villa Ek",
    });
    expect(report.totalKm).toBe(38);
    expect(report.totalCo2Kg).toBe(4.56);
    expect(report.rows[0].co2Kg).toBe(0.96);
    expect(report.receiptsTotal).toBe(450.5);
  });

  it("no CO2 without the car's g/km", () => {
    const report = buildKorjournal(
      [{ shiftDate: "2026-11-01", travelKm: 10 }],
      () => "",
      null,
    );
    expect(report.totalCo2Kg).toBeNull();
    expect(report.rows[0].co2Kg).toBeNull();
  });

  describe("GPS trips", () => {
    it("keeps the phone's measurement; a gps trip without gpsKm is manual", () => {
      const [gps, fake] = sanitizeTrips([
        {
          from: "Hem",
          to: "Ekvägen 1",
          km: 12.34,
          source: "gps",
          gpsKm: 12.26,
          startedAt: "2026-11-29T06:10:00.000Z",
          endedAt: "2026-11-29T06:31:00.000Z",
        },
        { from: "A", to: "B", km: 9, source: "gps" },
      ]);
      expect(gps).toMatchObject({ source: "gps", gpsKm: 12.3, km: 12.3 });
      expect(gps.startedAt).toEqual(new Date("2026-11-29T06:10:00.000Z"));
      expect(fake).toMatchObject({
        source: "manual",
        gpsKm: null,
        startedAt: null,
      });
    });

    it("flags km entered above the GPS km (10 %, at least 1 km)", () => {
      expect(tripCheck({ source: "gps", gpsKm: 20, km: 22 })).toBe("gps");
      expect(tripCheck({ source: "gps", gpsKm: 20, km: 22.1 })).toBe(
        "gps-over",
      );
      expect(tripCheck({ source: "gps", gpsKm: 3, km: 4 })).toBe("gps");
      expect(tripCheck({ source: "gps", gpsKm: 3, km: 4.1 })).toBe("gps-over");
      expect(tripCheck({ source: "gps", gpsKm: 20, km: 5 })).toBe("gps");
      expect(tripCheck({ km: 50 })).toBe("manual");
    });

    it("report counts GPS-confirmed km only up to the measurement", () => {
      const report = buildKorjournal(
        [
          {
            shiftDate: "2026-11-29",
            trips: [
              {
                from: "Hem",
                to: "A",
                purpose: "P",
                km: 30,
                source: "gps",
                gpsKm: 20,
              },
              {
                from: "A",
                to: "B",
                purpose: "P",
                km: 10,
                source: "gps",
                gpsKm: 10,
              },
              { from: "B", to: "Hem", purpose: "P", km: 5 },
            ],
          },
          { shiftDate: "2026-11-30", travelKm: 7 },
        ],
        () => "",
        null,
      );
      expect(report.rows.map((r) => r.check)).toEqual([
        "gps-over",
        "gps",
        "manual",
        "manual",
      ]);
      expect(report.rows[0].gpsKm).toBe(20);
      expect(report.totalKm).toBe(52);
      expect(report.gpsKm).toBe(30);
      expect(report.manualKm).toBe(22);
      expect(report.overCount).toBe(1);
    });

    it("a copied GPS trip is manual", () => {
      expect(
        tripsForRepeat([
          {
            from: "Hem",
            to: "A",
            purpose: "P",
            km: 12,
            source: "gps",
            gpsKm: 12,
          },
        ])[0],
      ).toMatchObject({ source: "manual", gpsKm: null });
    });
  });
});

describe("private trips (owner 02.01.2027)", () => {
  it("keep private: true only when sent as true; old trips are tjänst", () => {
    const trips = sanitizeTrips([
      { to: "A", km: 5, private: true },
      { to: "B", km: 7, private: "yes" },
      { to: "C", km: 3 },
    ]);
    expect(trips.map((t) => t.private)).toEqual([true, false, false]);
  });

  it("travelKm (Bilersättning) counts tjänst trips only", () => {
    const shift: { trips?: never[]; travelKm?: number } = {};
    reconcileTrips(shift as never, {
      trips: [
        { to: "Bygget", km: 12 },
        { to: "IKEA", km: 30, private: true },
      ],
    });
    expect(shift.travelKm).toBe(12);
    expect(shift.trips).toHaveLength(2);
    // The app sends the tjänst sum with the trips untouched: trips stay.
    expect(reconcileTrips(shift as never, { travelKm: 12 })).toBe(false);
    expect(shift.trips).toHaveLength(2);
  });

  it("a day of only private trips pays no km", () => {
    const shift: { trips?: never[]; travelKm?: number } = { travelKm: 9 };
    reconcileTrips(shift as never, { trips: [{ km: 9, private: true }] });
    expect(shift.travelKm).toBe(0);
  });

  it("repeat keeps the trip type", () => {
    const [copy, work] = tripsForRepeat([
      { from: "", to: "A", purpose: "", km: 5, private: true },
      { from: "", to: "B", purpose: "", km: 6, private: false },
    ]);
    expect(copy.private).toBe(true);
    expect(work).not.toHaveProperty("private");
  });

  it("report lists private trips marked, totals are tjänst only", () => {
    const report = buildKorjournal(
      [
        {
          shiftDate: "2026-11-03",
          travelKm: 10,
          trips: [
            {
              from: "Hem",
              to: "Bygget",
              purpose: "Arbete",
              km: 10,
              source: "gps",
              gpsKm: 10,
            },
            {
              from: "Bygget",
              to: "IKEA",
              purpose: "",
              km: 25,
              private: true,
              source: "gps",
              gpsKm: 20,
            },
          ],
        },
      ],
      () => "",
      100,
    );
    expect(report.rows).toHaveLength(2);
    expect(report.rows.map((r) => r.private)).toEqual([false, true]);
    expect(report.totalKm).toBe(10);
    expect(report.gpsKm).toBe(10);
    expect(report.manualKm).toBe(0);
    expect(report.overCount).toBe(0);
    expect(report.totalCo2Kg).toBe(1);
    expect(report.privateKm).toBe(25);
  });
});

describe("sanitizeDeviation (route control, owner 05.12)", () => {
  const { sanitizeDeviation, sanitizeTrips } = require("./korjournal");

  it("keeps km, minutes and the points outside, rounded", () => {
    expect(
      sanitizeDeviation({
        km: 7.24,
        minutes: 19.4,
        maxDistanceKm: 3.44,
        points: [
          [59.123456, 18.123456],
          ["x", 1],
          [99, 1],
        ],
      }),
    ).toEqual({
      km: 7.2,
      minutes: 19,
      maxDistanceKm: 3.4,
      points: [[59.12346, 18.12346]],
    });
  });

  it("nothing outside → null", () => {
    expect(sanitizeDeviation(null)).toBeNull();
    expect(sanitizeDeviation({ km: 0, minutes: 0, points: [] })).toBeNull();
  });

  it("only a GPS trip carries a deviation", () => {
    const [gps, manual] = sanitizeTrips([
      {
        from: "A",
        to: "B",
        km: 10,
        source: "gps",
        gpsKm: 10,
        deviation: { km: 2, minutes: 5 },
      },
      { from: "A", to: "B", km: 10, deviation: { km: 2, minutes: 5 } },
    ]);
    expect(gps.deviation).toEqual({
      km: 2,
      minutes: 5,
      maxDistanceKm: 0,
      points: [],
    });
    expect(manual.deviation).toBeNull();
  });
});
