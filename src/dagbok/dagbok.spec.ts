import {
  fetchDayWeather,
  formatDayWeather,
  weatherText,
} from "./dagbok-weather";
import { crewFromShifts } from "./dagbok-crew";
import { buildDagbokHtml } from "./templates/dagbok-pdf.template";
import { resolveModules } from "../company/modules";
import { isKnownPlan, isPerSeat } from "../billing/plans";

describe("dagbok weather", () => {
  it("maps WMO codes to Swedish", () => {
    expect(weatherText(0)).toBe("Klart");
    expect(weatherText(63)).toBe("Regn");
    expect(weatherText(73)).toBe("Snö");
    expect(weatherText(null)).toBe("");
  });

  it("formats a day: text, rain, wind and min–max", () => {
    expect(
      formatDayWeather({
        code: 61,
        tMin: 2.6,
        tMax: 7.8,
        precipitation: 4.2,
        windMax: 6.1,
      }),
    ).toEqual({ weather: "Regn, 4 mm, vind 6 m/s", temperature: "3–8 °C" });
    // under 0,5 mm is not mentioned
    expect(formatDayWeather({ code: 3, precipitation: 0.2 }).weather).toBe(
      "Mulet",
    );
  });

  it("reads Open-Meteo daily data", async () => {
    const fake = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        daily: {
          weather_code: [0],
          temperature_2m_min: [-3],
          temperature_2m_max: [1],
          precipitation_sum: [0],
          wind_speed_10m_max: [3],
        },
      }),
    });
    const today = new Date().toISOString().slice(0, 10);
    const w = await fetchDayWeather(59.3, 18.1, today, fake as never);
    expect(w).toEqual({
      weather: "Klart, vind 3 m/s",
      temperature: "\u22123–1 °C",
    });
    expect(String(fake.mock.calls[0][0])).toContain(
      "api.open-meteo.com/v1/forecast",
    );
  });

  it("uses the archive for old days and returns null on errors", async () => {
    const fake = jest.fn().mockResolvedValue({ ok: false });
    expect(
      await fetchDayWeather(59, 18, "2025-01-10", fake as never),
    ).toBeNull();
    expect(String(fake.mock.calls[0][0])).toContain(
      "archive-api.open-meteo.com",
    );
    expect(await fetchDayWeather(59, 18, "bad", fake as never)).toBeNull();
  });
});

describe("crew from shifts", () => {
  it("one line per worker, hours rounded to half, manual time wins", () => {
    const names = new Map([
      ["a", "Anna Berg"],
      ["b", "Ali K"],
    ]);
    const out = crewFromShifts(
      [
        { workerId: "a", durationMs: 4 * 36e5 },
        { workerId: "a", durationMs: 4 * 36e5 },
        { workerId: "b", durationMs: 1, manualDurationMs: 7.4 * 36e5 },
      ],
      names,
    );
    expect(out).toEqual({
      crewCount: 2,
      personnel: "Anna Berg 8 h, Ali K 7,5 h",
    });
  });

  it("empty day", () => {
    expect(crewFromShifts([], new Map())).toEqual({
      crewCount: 0,
      personnel: "",
    });
  });
});

describe("dagbok PDF", () => {
  const base = {
    companyName: "Bygg AB",
    projectName: "Villa <Ek>",
    from: "2026-12-01",
    to: "2026-12-02",
    generatedAt: "2026-12-08 10:00",
  };

  it("prints only filled rows, escapes text, shows the signature", () => {
    const html = buildDagbokHtml({
      ...base,
      entries: [
        {
          date: "2026-12-01",
          weather: "Regn",
          temperature: "3–8 °C",
          workPerformed: "Gjutning\nplatta",
          signedByName: "Kalle",
          signedAt: "2026-12-01 16:00",
        },
      ],
    });
    expect(html).toContain("Villa &lt;Ek&gt;");
    expect(html).toContain("Regn · 3–8 °C");
    expect(html).toContain("Gjutning<br />platta");
    expect(html).toContain("Signerad av Kalle, 2026-12-01 16:00");
    expect(html).not.toContain("Leveranser");
    expect(html).toContain("2026-12-01 – 2026-12-02");
  });

  it("says so when the period is empty", () => {
    expect(buildDagbokHtml({ ...base, entries: [] })).toContain(
      "Inga anteckningar",
    );
  });
});

describe("dagbok plan", () => {
  it("is a known per-seat plan with only projects + dagbok", () => {
    expect(isKnownPlan("dagbok")).toBe(true);
    expect(isPerSeat("dagbok")).toBe(true);
    const r = resolveModules({ plan: "dagbok" });
    expect(
      r.enabled.filter((k) =>
        ["projects", "dagbok", "shifts", "invoices"].includes(k),
      ),
    ).toEqual(["projects", "dagbok"]);
  });

  it("is part of Komplett and Projekt", () => {
    expect(resolveModules({ plan: "komplett" }).enabled).toContain("dagbok");
    expect(resolveModules({ plan: "projekt" }).enabled).toContain("dagbok");
  });
});
