import { computeLonebesked, payOut } from "./lonebesked";
import { mergeLonearter } from "./lonearter";
import { skvRatesFor } from "./skv-rates";

const ctx = (over = {}) => ({
  lonearter: mergeLonearter([]),
  hourlyRate: 216.5,
  year: 2026,
  oneTimeTaxPercent: 30,
  ...over,
});

describe("Skatteverket amounts", () => {
  it("2026: heldag 300, halvdag 150, 70 % 210, måltider 60 / 105", () => {
    expect(skvRatesFor(2026)).toMatchObject({
      fullDay: 300,
      halfDay: 150,
      night: 150,
      fullDay70: 210,
      fullDay50: 150,
      mealBreakfast: 60,
      mealLunch: 105,
      carPrivate: 25,
    });
    expect(skvRatesFor(2025).fullDay).toBe(290);
    expect(skvRatesFor(2031).year).toBe(2026);
  });
});

describe("lönebesked (mockup: Ingus, november 2026)", () => {
  const rows = [
    { code: "11", quantity: 160 },
    { code: "1431", quantity: 8 },
    { code: "224" },
    { code: "811", quantity: 5 },
    { code: "862", quantity: 2 },
    { code: "821", quantity: 42 },
    { code: "61", amount: 500 },
    { code: "9351", amount: 2000 },
  ];

  it("prices every row; semesterersättning 224 takes 12 % by default", () => {
    const t = computeLonebesked(rows, ctx());
    const by = Object.fromEntries(t.rows.map((r) => [r.code, r]));
    expect(by["11"]).toMatchObject({ price: 216.5, amount: 34640 });
    expect(by["1431"]).toMatchObject({ price: 324.75, amount: 2598 });
    expect(by["224"]).toMatchObject({
      quantity: 12,
      price: 37238,
      amount: 4468.56,
      auto: false,
    });
    expect(by["811"]).toMatchObject({ price: 300, amount: 1500 });
    expect(by["862"]).toMatchObject({ price: -105, amount: -210 });
    expect(by["821"]).toMatchObject({ price: 25, amount: 1050 });
    expect(by["61"].amount).toBe(-500);
    expect(by["9351"].amount).toBe(-2000);
    expect(t).toMatchObject({
      hours: 168,
      gross: 41706.56,
      tableBase: 41706.56,
      taxFree: 2340,
      netDeductions: -2000,
      extraTax: 500,
      feeBasis: 41706.56,
      agi050: true,
      agi051: true,
    });
  });

  it("pays out 33 089 kr with tabellskatt 8 458 (nearest krona, owner 21.12)", () => {
    const t = computeLonebesked(rows, ctx());
    expect(payOut(t, 8458)).toEqual({ tax: 8958, net: 33089, rounding: 0.44 });
  });
});

describe("lönebesked rules", () => {
  it("semesterersättning never appears by itself (owner 14.12, like Fortnox)", () => {
    const t = computeLonebesked([{ code: "11", quantity: 160 }], ctx());
    expect(t.rows.map((r) => r.code)).toEqual(["11"]);
  });

  it("no semesterersättning for månadslön, or when 224 is set to 0 %", () => {
    expect(
      computeLonebesked([{ code: "12", amount: 30000 }], ctx()).rows,
    ).toHaveLength(1);
    const t = computeLonebesked(
      [
        { code: "11", quantity: 10 },
        { code: "224", quantity: 0 },
      ],
      ctx(),
    );
    expect(t.rows.map((r) => r.code)).toEqual(["11"]);
  });

  it("a typed % wins over the löneart's default", () => {
    const t = computeLonebesked(
      [
        { code: "11", quantity: 100, price: 200 },
        { code: "224", quantity: 13 },
      ],
      ctx(),
    );
    expect(t.rows.find((r) => r.code === "224")).toMatchObject({
      amount: 2600,
      auto: false,
    });
  });

  it("deductions lower the pay whatever sign is typed", () => {
    const t = computeLonebesked(
      [
        { code: "12", amount: 30000 },
        { code: "411", quantity: 8, price: 180 },
        { code: "91", amount: -1500 },
      ],
      ctx(),
    );
    expect(t.gross).toBe(28560);
    expect(t.netDeductions).toBe(-1500);
  });

  it("bonus with engångsskatt is taxed apart from the table", () => {
    const t = computeLonebesked(
      [
        { code: "12", amount: 30000 },
        { code: "133", amount: 10000 },
      ],
      ctx({ oneTimeTaxPercent: 34 }),
    );
    expect(t).toMatchObject({
      gross: 40000,
      tableBase: 30000,
      oneTimeBase: 10000,
      oneTimeTax: 3400,
    });
  });

  it("förmån is taxed and carries avgift, but is not paid", () => {
    const t = computeLonebesked(
      [
        { code: "12", amount: 30000 },
        { code: "31", amount: 2500 },
        { code: "32", quantity: 10, price: 60 },
      ],
      ctx(),
    );
    expect(t).toMatchObject({
      gross: 30000,
      benefits: 3100,
      benefitsCar: 2500,
      benefitsOther: 600,
      tableBase: 33100,
      feeBasis: 33100,
    });
    expect(payOut(t, 9000).net).toBe(21000);
  });

  it("a company's change to a löneart is used", () => {
    const t = computeLonebesked(
      [{ code: "11", quantity: 10 }, { code: "224" }],
      ctx({ lonearter: mergeLonearter([{ code: "224", priceValue: 13 }]) }),
    );
    expect(t.rows.find((r) => r.code === "224")?.amount).toBe(281.45);
  });

  it("rejects an unknown löneart and an hour row without timlön", () => {
    expect(() =>
      computeLonebesked([{ code: "99999", amount: 1 }], ctx()),
    ).toThrow("unknown-loneart");
    expect(() =>
      computeLonebesked([{ code: "11", quantity: 8 }], ctx({ hourlyRate: 0 })),
    ).toThrow("price-missing");
  });

  it("traktamente 70 % after three months and 2025 amounts", () => {
    const t = computeLonebesked(
      [
        { code: "8131", quantity: 4 },
        { code: "811", quantity: 1 },
      ],
      ctx({ year: 2025 }),
    );
    expect(t.rows.map((r) => r.amount)).toEqual([812, 290]);
  });
});

describe("payOut nearest krona (owner 2026-12-21)", () => {
  it("Mykola: 31 152,96 − 6 180 = 24 972,96 → 24 973", () => {
    const t = { gross: 31152.96, oneTimeTax: 0, extraTax: 0, taxFree: 0, netDeductions: 0 } as any;
    expect(payOut(t, 6180)).toEqual({ tax: 6180, net: 24973, rounding: 0.04 });
  });
});
