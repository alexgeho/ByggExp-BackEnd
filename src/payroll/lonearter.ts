// Lönearter — what one row of a lönebesked is and how it counts (Lön block 1,
// owner approved the mockups 2026-12-11). Numbers follow Fortnox so the
// Fortnox export keeps working. Each löneart decides: tax (table /
// engångsskatt / none), arbetsgivaravgift, semestergrundande, bokföringskonto
// and the AGI box. A company can change a built-in löneart or add its own
// (PayrollLoneart overrides); the defaults below are used otherwise.

// Typ av rad — how the amount affects the pay.
export const LONEART_KINDS = [
  "gross", // Bruttolön: tax + avgift
  "grossDeduction", // Bruttoavdrag: lowers pay before tax (stored negative)
  "benefit", // Förmån: taxed, nothing paid out
  "taxFree", // Skattefri ersättning: added after tax
  "netDeduction", // Avdrag efter skatt (stored negative)
  "extraTax", // Frivillig skatt: extra tax (stored negative)
  "time", // Endast tid: hours without money
] as const;
export type LoneartKind = (typeof LONEART_KINDS)[number];

export const LONEART_TAX = ["table", "oneTime", "none"] as const;
export type LoneartTax = (typeof LONEART_TAX)[number];

export const LONEART_GROUPS = [
  "lon",
  "overtid",
  "semester",
  "sjuk",
  "resor",
  "forman",
  "avdrag",
] as const;
export type LoneartGroup = (typeof LONEART_GROUPS)[number];

// Where the à-pris comes from when the row does not give one.
//   hourlyRate — the worker's timlön × factor
//   skv:<key>  — Skatteverket's amount for the year × factor (skv-rates.ts)
//   percent    — value % of the semestergrundande pay (224)
//   fixed      — value kr per unit
//   amount     — the row's amount is typed in
export const PRICE_SOURCES = [
  "hourlyRate",
  "skv",
  "percent",
  "fixed",
  "amount",
] as const;
export type PriceSource = (typeof PRICE_SOURCES)[number];

export const AGI_BOXES = ["011", "012", "013", "050", "051", "001"] as const;
export type AgiBox = (typeof AGI_BOXES)[number];

export const LONEART_UNITS = ["tim", "dag", "st", "mil", "%", "kr", "mån"];

export type Loneart = {
  code: string;
  name: string;
  group: LoneartGroup;
  kind: LoneartKind;
  unit: string;
  priceSource: PriceSource;
  // hourlyRate: multiplier (1.5 = övertid 50 %); skv: multiplier (−1 for a
  // måltidsreduktion); percent: the %; fixed: kr per unit.
  priceValue: number;
  skvKey?: string | null;
  tax: LoneartTax;
  employerFee: boolean;
  vacationBasis: boolean;
  account: string;
  agi: AgiBox | null;
  showOnPayslip: boolean;
  active: boolean;
  employeeCanRegister: boolean;
  builtIn: boolean;
};

type Def = Partial<Loneart> &
  Pick<Loneart, "code" | "name" | "group" | "kind" | "unit">;

// Defaults by kind; each entry below only says what differs.
function make(d: Def): Loneart {
  const cash = d.kind === "gross" || d.kind === "grossDeduction";
  const base: Loneart = {
    code: d.code,
    name: d.name,
    group: d.group,
    kind: d.kind,
    unit: d.unit,
    priceSource: "amount",
    priceValue: 0,
    skvKey: null,
    tax: cash || d.kind === "benefit" ? "table" : "none",
    employerFee: cash || d.kind === "benefit",
    vacationBasis: cash,
    account:
      d.kind === "netDeduction"
        ? "2890"
        : d.kind === "extraTax"
          ? "2710"
          : d.kind === "benefit"
            ? "7390"
            : "7010",
    agi:
      d.kind === "extraTax"
        ? "001"
        : cash
          ? "011"
          : d.kind === "benefit"
            ? "012"
            : null,
    showOnPayslip: true,
    active: true,
    employeeCanRegister: false,
    builtIn: true,
  };
  return { ...base, ...d, builtIn: true };
}

const hour = (factor: number) => ({
  priceSource: "hourlyRate" as const,
  priceValue: factor,
});
const skv = (key: string, factor = 1) => ({
  priceSource: "skv" as const,
  skvKey: key,
  priceValue: factor,
});
const fixedPerUnit = { priceSource: "fixed" as const, priceValue: 0 };

// prettier-ignore
export const DEFAULT_LONEARTER: Loneart[] = [
  // ---- Lön
  make({ code: "11", name: "Timlön", group: "lon", kind: "gross", unit: "tim", ...hour(1) }),
  make({ code: "12", name: "Månadslön", group: "lon", kind: "gross", unit: "mån" }),
  make({ code: "110", name: "Lönetillägg per timme", group: "lon", kind: "gross", unit: "tim", ...fixedPerUnit }),
  make({ code: "121", name: "Lönetillägg, fast", group: "lon", kind: "gross", unit: "kr" }),
  make({ code: "123", name: "Månadslön, del av månad", group: "lon", kind: "gross", unit: "kr" }),
  make({ code: "132", name: "Bonus, tabellskatt", group: "lon", kind: "gross", unit: "kr" }),
  make({ code: "133", name: "Bonus, engångsskatt", group: "lon", kind: "gross", unit: "kr", tax: "oneTime" }),
  make({ code: "135", name: "Övrig bruttolön, semestergrundande", group: "lon", kind: "gross", unit: "kr" }),
  make({ code: "136", name: "Övrig bruttolön, ej semestergrundande", group: "lon", kind: "gross", unit: "kr", vacationBasis: false }),
  // ---- Övertid och OB
  make({ code: "1431", name: "Övertid 50 %, timlön", group: "overtid", kind: "gross", unit: "tim", ...hour(1.5) }),
  make({ code: "1433", name: "Övertid 100 %, timlön", group: "overtid", kind: "gross", unit: "tim", ...hour(2) }),
  make({ code: "1450", name: "Mertid", group: "overtid", kind: "gross", unit: "tim", ...hour(1) }),
  make({ code: "147", name: "OB enkel", group: "overtid", kind: "gross", unit: "tim", ...fixedPerUnit }),
  make({ code: "1471", name: "OB kvalificerad", group: "overtid", kind: "gross", unit: "tim", ...fixedPerUnit }),
  make({ code: "1472", name: "OB helg", group: "overtid", kind: "gross", unit: "tim", ...fixedPerUnit }),
  make({ code: "15", name: "Restid", group: "overtid", kind: "gross", unit: "tim", ...fixedPerUnit }),
  make({ code: "180", name: "Beredskap", group: "overtid", kind: "gross", unit: "tim", ...fixedPerUnit }),
  make({ code: "148", name: "Jour", group: "overtid", kind: "gross", unit: "tim", ...fixedPerUnit }),
  make({ code: "10", name: "Arbetstid", group: "overtid", kind: "time", unit: "tim", account: "", agi: null }),
  // ---- Semester
  make({ code: "224", name: "Semesterersättning", group: "semester", kind: "gross", unit: "%", priceSource: "percent", priceValue: 12, vacationBasis: false }),
  make({ code: "22", name: "Semesterlön", group: "semester", kind: "gross", unit: "dag", ...fixedPerUnit, vacationBasis: false }),
  make({ code: "221", name: "Semesterlönetillägg", group: "semester", kind: "gross", unit: "dag", ...fixedPerUnit, vacationBasis: false }),
  make({ code: "220", name: "Sparad semesterlön", group: "semester", kind: "gross", unit: "dag", ...fixedPerUnit, vacationBasis: false }),
  make({ code: "225", name: "Semesterlöneavdrag", group: "semester", kind: "grossDeduction", unit: "dag", ...fixedPerUnit, vacationBasis: false }),
  make({ code: "226", name: "Obetald semester, avdrag", group: "semester", kind: "grossDeduction", unit: "dag", ...fixedPerUnit }),
  make({ code: "229", name: "Semesterersättning vid slutlön", group: "semester", kind: "gross", unit: "kr", tax: "oneTime", vacationBasis: false }),
  make({ code: "25", name: "Förskottssemester", group: "semester", kind: "gross", unit: "dag", ...fixedPerUnit, vacationBasis: false }),
  // ---- Sjuk och frånvaro
  make({ code: "440", name: "Karensavdrag", group: "sjuk", kind: "grossDeduction", unit: "kr", account: "7081" }),
  make({ code: "411", name: "Sjukavdrag, timlön", group: "sjuk", kind: "grossDeduction", unit: "tim", ...hour(1), account: "7081" }),
  make({ code: "432", name: "Sjuklön dag 2–14, timlön", group: "sjuk", kind: "gross", unit: "tim", ...hour(0.8), account: "7081" }),
  make({ code: "421", name: "Sjukavdrag, månadslön", group: "sjuk", kind: "grossDeduction", unit: "kr", account: "7081" }),
  make({ code: "442", name: "Sjuklön dag 2–14, månadslön", group: "sjuk", kind: "gross", unit: "kr", account: "7081" }),
  make({ code: "434", name: "Vård av sjukt barn, avdrag", group: "sjuk", kind: "grossDeduction", unit: "tim", ...hour(1) }),
  make({ code: "4341", name: "Föräldraledighet, avdrag", group: "sjuk", kind: "grossDeduction", unit: "tim", ...hour(1) }),
  make({ code: "451", name: "Tjänstledighet, avdrag", group: "sjuk", kind: "grossDeduction", unit: "tim", ...hour(1) }),
  make({ code: "418", name: "Närståendevård, avdrag", group: "sjuk", kind: "grossDeduction", unit: "tim", ...hour(1) }),
  make({ code: "419", name: "Smittbärare, avdrag", group: "sjuk", kind: "grossDeduction", unit: "tim", ...hour(1) }),
  make({ code: "470", name: "Permittering, avdrag", group: "sjuk", kind: "grossDeduction", unit: "tim", ...hour(1) }),
  make({ code: "4811", name: "Övrig frånvaro, avdrag", group: "sjuk", kind: "grossDeduction", unit: "tim", ...hour(1) }),
  // ---- Traktamente och resor
  make({ code: "811", name: "Traktamente inrikes, heldag", group: "resor", kind: "taxFree", unit: "dag", ...skv("fullDay"), account: "7321", agi: "051", employeeCanRegister: true }),
  make({ code: "8113", name: "Traktamente inrikes, halvdag", group: "resor", kind: "taxFree", unit: "dag", ...skv("halfDay"), account: "7321", agi: "051", employeeCanRegister: true }),
  make({ code: "8118", name: "Nattraktamente inrikes", group: "resor", kind: "taxFree", unit: "st", ...skv("night"), account: "7321", agi: "051", employeeCanRegister: true }),
  make({ code: "8131", name: "Traktamente efter 3 mån (70 %)", group: "resor", kind: "taxFree", unit: "dag", ...skv("fullDay70"), account: "7321", agi: "051" }),
  make({ code: "8130", name: "Traktamente efter 2 år (50 %)", group: "resor", kind: "taxFree", unit: "dag", ...skv("fullDay50"), account: "7321", agi: "051" }),
  make({ code: "8132", name: "Traktamente utrikes", group: "resor", kind: "taxFree", unit: "dag", ...fixedPerUnit, account: "7323", agi: "051" }),
  make({ code: "861", name: "Måltidsreduktion, frukost", group: "resor", kind: "taxFree", unit: "st", ...skv("mealBreakfast", -1), account: "7321" }),
  make({ code: "862", name: "Måltidsreduktion, lunch eller middag", group: "resor", kind: "taxFree", unit: "st", ...skv("mealLunch", -1), account: "7321" }),
  make({ code: "812", name: "Traktamente, skattepliktig del", group: "resor", kind: "gross", unit: "kr", vacationBasis: false, account: "7322" }),
  make({ code: "821", name: "Milersättning egen bil, skattefri", group: "resor", kind: "taxFree", unit: "mil", ...skv("carPrivate"), account: "7331", agi: "050", employeeCanRegister: true }),
  make({ code: "822", name: "Milersättning, skattepliktig del", group: "resor", kind: "gross", unit: "kr", vacationBasis: false, account: "7332" }),
  make({ code: "89", name: "Utlägg, kostnadsersättning", group: "resor", kind: "taxFree", unit: "kr", account: "2890" }),
  // ---- Förmåner
  make({ code: "31", name: "Bilförmån", group: "forman", kind: "benefit", unit: "kr", agi: "013" }),
  make({ code: "313", name: "Drivmedelsförmån", group: "forman", kind: "benefit", unit: "kr" }),
  make({ code: "32", name: "Kostförmån", group: "forman", kind: "benefit", unit: "dag", ...fixedPerUnit }),
  make({ code: "351", name: "Bostadsförmån", group: "forman", kind: "benefit", unit: "kr" }),
  make({ code: "391", name: "Övrig förmån", group: "forman", kind: "benefit", unit: "kr" }),
  // ---- Avdrag efter skatt
  make({ code: "61", name: "Frivillig skatt", group: "avdrag", kind: "extraTax", unit: "kr" }),
  make({ code: "91", name: "Utmätning av lön (Kronofogden)", group: "avdrag", kind: "netDeduction", unit: "kr", account: "2750" }),
  make({ code: "9351", name: "Förskott, återbetalning", group: "avdrag", kind: "netDeduction", unit: "kr", account: "1610" }),
  make({ code: "933", name: "Personallån, avdrag", group: "avdrag", kind: "netDeduction", unit: "kr", account: "1682" }),
  make({ code: "68", name: "Fackavgift", group: "avdrag", kind: "netDeduction", unit: "kr", account: "2794" }),
  make({ code: "90", name: "Nettoavdrag, övrigt", group: "avdrag", kind: "netDeduction", unit: "kr" }),
];

// Fields a company may change on a löneart (code never changes).
export const LONEART_EDITABLE = [
  "name",
  "group",
  "kind",
  "unit",
  "priceSource",
  "priceValue",
  "skvKey",
  "tax",
  "employerFee",
  "vacationBasis",
  "account",
  "agi",
  "showOnPayslip",
  "active",
  "employeeCanRegister",
] as const;

export type LoneartOverride = Partial<
  Pick<Loneart, (typeof LONEART_EDITABLE)[number]>
> & {
  code: string;
  custom?: boolean;
};

// Built-ins with the company's changes on top, then the company's own
// lönearter, sorted by group then number.
export function mergeLonearter(overrides: LoneartOverride[]): Loneart[] {
  const byCode = new Map(DEFAULT_LONEARTER.map((l) => [l.code, { ...l }]));
  for (const o of overrides || []) {
    const cur = byCode.get(o.code);
    const picked: Partial<Loneart> = {};
    for (const k of LONEART_EDITABLE) {
      if (o[k] !== undefined && o[k] !== null)
        (picked as Record<string, unknown>)[k] = o[k];
      if (k === "agi" && o.agi === null) picked.agi = null;
      if (k === "skvKey" && o.skvKey === null) picked.skvKey = null;
    }
    if (cur) {
      byCode.set(o.code, { ...cur, ...picked, builtIn: true });
    } else if (o.custom) {
      byCode.set(
        o.code,
        make({
          code: o.code,
          name: o.name || o.code,
          group: (o.group as LoneartGroup) || "lon",
          kind: (o.kind as LoneartKind) || "gross",
          unit: o.unit || "kr",
          ...picked,
        }),
      );
      byCode.get(o.code)!.builtIn = false;
    }
  }
  const order = (g: string) => LONEART_GROUPS.indexOf(g as LoneartGroup);
  return [...byCode.values()].sort(
    (a, b) =>
      order(a.group) - order(b.group) ||
      Number(a.code) - Number(b.code) ||
      a.code.localeCompare(b.code),
  );
}

// Old manual-run row types → löneart (runs typed in before block 1).
export const LEGACY_TYPE_CODES: Record<string, string> = {
  normal: "11",
  overtime: "1431",
  ob: "147",
  monthly: "12",
  other: "135",
};
