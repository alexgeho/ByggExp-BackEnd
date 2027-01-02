import { buildKorjournalHtml, svNumber } from "./korjournal-pdf.template";

const base = {
  workerName: "Anna <A>",
  companyName: "Bygg AB",
  carRegNumber: "ABC123",
  from: "2026-11-01",
  to: "2026-11-30",
  generatedAt: "2026-11-27 20:00",
  receiptsTotal: 1234.5,
  gpsKm: 0,
  manualKm: 0,
  overCount: 0,
  privateKm: 0,
};

describe("körjournal PDF", () => {
  it("lists trips, escapes text, shows totals", () => {
    const html = buildKorjournalHtml({
      ...base,
      rows: [
        {
          date: "2026-11-03",
          from: "Hem",
          to: "Ekvägen 1",
          purpose: "Villa Ek",
          km: 12.5,
          odometerStart: 1000,
          odometerEnd: 1012,
          co2Kg: 1.5,
          gpsKm: null,
          check: "manual" as const,
          estimated: true,
        },
      ],
      totalKm: 12.5,
      totalCo2Kg: 1.5,
    });
    expect(html).toContain("Anna &lt;A&gt;");
    expect(html).toContain("Ekvägen 1");
    expect(html).toContain("12,5");
    expect(html).toContain("CO₂ kg");
    expect(html).toContain("ABC123");
    expect(html).toContain("Endast km angivet");
  });

  it("hides the CO2 column without g/km and says when empty", () => {
    const html = buildKorjournalHtml({
      ...base,
      rows: [],
      totalKm: 0,
      totalCo2Kg: null,
    });
    expect(html).not.toContain("CO₂ kg");
    expect(html).toContain("Inga resor för perioden.");
  });

  it("formats numbers the Swedish way", () => {
    expect(svNumber(null)).toBe("—");
    expect(svNumber(1.25, 2)).toBe("1,25");
  });

  it("shows the source: GPS, GPS ↑ when more km than measured, Manuell", () => {
    const row = {
      date: "2026-11-29",
      from: "Hem",
      to: "A",
      purpose: "P",
      odometerStart: null,
      odometerEnd: null,
      co2Kg: null,
      estimated: false,
    };
    const html = buildKorjournalHtml({
      ...base,
      rows: [
        { ...row, km: 20, gpsKm: 20, check: "gps" as const },
        { ...row, km: 30, gpsKm: 12.5, check: "gps-over" as const },
        { ...row, km: 5, gpsKm: null, check: "manual" as const },
      ],
      totalKm: 55,
      totalCo2Kg: null,
      gpsKm: 32.5,
      manualKm: 22.5,
      overCount: 1,
    });
    expect(html).toContain("<th>Källa</th>");
    expect(html).toContain("GPS ↑ 12,5");
    expect(html).toContain("Manuell");
    expect(html).toContain("GPS-bekräftat 32,5 km, manuellt 22,5 km, 1 resor");
  });

  it("marks private trips «Privat» and says they are not in Totalt", () => {
    const row = {
      date: "2026-11-03",
      from: "Hem",
      to: "IKEA",
      purpose: "",
      km: 20,
      odometerStart: null,
      odometerEnd: null,
      co2Kg: null,
      gpsKm: null,
      check: "manual" as const,
      estimated: false,
    };
    const html = buildKorjournalHtml({
      ...base,
      rows: [
        { ...row, to: "Bygget", km: 10 },
        { ...row, private: true },
      ],
      totalKm: 10,
      totalCo2Kg: null,
      privateKm: 20,
    });
    expect(html).toContain("<th>Typ</th>");
    expect(html).toContain('class="private"');
    expect(html).toContain("Tjänst");
    expect(html).toContain("Privata resor 20 km — ingår inte i Totalt");
    const plain = buildKorjournalHtml({
      ...base,
      rows: [row],
      totalKm: 20,
      totalCo2Kg: null,
    });
    expect(plain).not.toContain("<th>Typ</th>");
    expect(plain).not.toContain("Privata resor");
  });
});
