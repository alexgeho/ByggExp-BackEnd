import {
  compactRoute,
  computeTripRoute,
  corridorKmOf,
  decodePolyline,
  simplifyRoute,
} from "./trip-route";

describe("trip-route", () => {
  it("decodes Google's encoded polyline", () => {
    // Google's own example.
    expect(decodePolyline("_p~iF~ps|U_ulLnnqC_mqNvxq`@")).toEqual([
      [38.5, -120.2],
      [40.7, -120.95],
      [43.252, -126.453],
    ]);
  });

  it("drops points on a straight road, keeps the turns", () => {
    const straight = Array.from(
      { length: 50 },
      (_, i) => [59 + i * 0.001, 18] as [number, number],
    );
    expect(simplifyRoute(straight)).toHaveLength(2);
    const turn: [number, number][] = [
      [59, 18],
      [59.01, 18],
      [59.01, 18.02],
    ];
    expect(simplifyRoute(turn)).toHaveLength(3);
  });

  it("compacts to at most 800 points", () => {
    const zigzag = Array.from(
      { length: 5000 },
      (_, i) => [59 + i * 0.001, 18 + (i % 2) * 0.01] as [number, number],
    );
    expect(compactRoute(zigzag).length).toBeLessThanOrEqual(800);
  });

  it("corridor defaults to 2 km and is capped", () => {
    expect(corridorKmOf(undefined)).toBe(2);
    expect(corridorKmOf("0")).toBe(2);
    expect(corridorKmOf("3,5")).toBe(3.5);
    expect(corridorKmOf(500)).toBe(50);
  });

  const input = {
    fromLatitude: 59.36,
    fromLongitude: 18.0,
    toLocation: "Storgatan 12, Uppsala",
    toLatitude: 59.86,
    toLongitude: 17.64,
    corridorKm: 2,
  };

  it("uses Google when the key works", async () => {
    const fetchFn = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        routes: [
          {
            distanceMeters: 67000,
            polyline: { encodedPolyline: "_p~iF~ps|U_ulLnnqC_mqNvxq`@" },
          },
        ],
      }),
    });
    const route = await computeTripRoute(input, { apiKey: "k", fetchFn });
    expect(route?.source).toBe("google");
    expect(route?.distanceKm).toBe(67);
    expect(route?.toLocation).toBe("Storgatan 12, Uppsala");
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("falls back to OSRM when Google says no", async () => {
    const fetchFn = jest
      .fn()
      .mockResolvedValueOnce({ ok: false, json: async () => ({}) })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          code: "Ok",
          routes: [
            {
              distance: 66950,
              geometry: {
                coordinates: [
                  [18.0, 59.36],
                  [17.8, 59.6],
                  [17.64, 59.86],
                ],
              },
            },
          ],
        }),
      });
    const route = await computeTripRoute(input, { apiKey: "k", fetchFn });
    expect(route?.source).toBe("osrm");
    expect(route?.points[0]).toEqual([59.36, 18]);
    expect(route?.distanceKm).toBe(67);
  });

  it("no coordinates or no router → no route", async () => {
    const fetchFn = jest.fn().mockRejectedValue(new Error("offline"));
    expect(
      await computeTripRoute({ ...input, toLatitude: null }, { fetchFn }),
    ).toBeNull();
    expect(await computeTripRoute(input, { fetchFn })).toBeNull();
  });
});
