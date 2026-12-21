// One worker's lönebesked from its rows (Lön block 1). Pure: tabellskatt
// comes in from outside (async table lookup), everything else is here.
//
//   Bruttolön       = gross + grossDeduction rows (all tax kinds) → AGI 011
//   Förmåner        = benefit rows (taxed, not paid) → AGI 012 / 013
//   Tabellskatt     on table-taxed cash + förmåner
//   Engångsskatt    on oneTime rows × the worker's engångsskatt %
//   Frivillig skatt extraTax rows; with the above → AGI 001
//   Skattefritt     taxFree rows, added after tax (050 / 051 crosses)
//   Avdrag          netDeduction rows, after tax
//   Att utbetala    rounded to whole kronor (öresavrundning)
//   Semesterersättning (224) only when the row is added (owner 14.12, as in
//   Fortnox): its % of the semestergrundande rows in the period.

import { AgiBox, Loneart, LoneartKind } from "./lonearter";
import { skvAmount } from "./skv-rates";

export const round2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;

export type LonebeskedRowInput = {
  code: string;
  quantity?: number | null;
  price?: number | null;
  amount?: number | null;
  label?: string | null;
  note?: string | null;
  fromDate?: string | null;
  toDate?: string | null;
  projectId?: string | null;
};

export type LonebeskedRow = {
  code: string;
  name: string;
  label: string;
  note: string;
  fromDate?: string | null;
  toDate?: string | null;
  projectId?: string | null;
  kind: LoneartKind;
  unit: string;
  quantity: number;
  price: number;
  amount: number; // signed: what it does to the pay
  account: string;
  agi: AgiBox | null;
  tax: string;
  employerFee: boolean;
  vacationBasis: boolean;
  auto: boolean; // added by the system (semesterersättning)
  // Kept for the old readers (CSV, payslip): hours on hour rows.
  type: string;
  hours: number;
  rate: number;
  multiplier: number;
};

export type LonebeskedContext = {
  lonearter: Loneart[];
  hourlyRate: number;
  year: number;
  oneTimeTaxPercent: number;
};

export type LonebeskedTotals = {
  rows: LonebeskedRow[];
  hours: number;
  gross: number; // 011
  benefits: number;
  benefitsCar: number; // 013
  benefitsOther: number; // 012
  tableBase: number;
  oneTimeBase: number;
  oneTimeTax: number;
  extraTax: number;
  taxFree: number;
  netDeductions: number;
  feeBasis: number;
  vacationBasis: number;
  agi050: boolean;
  agi051: boolean;
};

const NEGATIVE: LoneartKind[] = ["grossDeduction", "netDeduction", "extraTax"];

export class LonebeskedError extends Error {}

function priceFor(art: Loneart, ctx: LonebeskedContext): number | null {
  switch (art.priceSource) {
    case "hourlyRate":
      return ctx.hourlyRate
        ? round2(ctx.hourlyRate * (art.priceValue || 1))
        : null;
    case "skv": {
      const v = skvAmount(ctx.year, art.skvKey);
      return v == null ? null : round2(v * (art.priceValue || 1));
    }
    case "fixed":
      return art.priceValue ? round2(art.priceValue) : null;
    default:
      return null;
  }
}

function priceRow(
  input: LonebeskedRowInput,
  art: Loneart,
  ctx: LonebeskedContext,
): LonebeskedRow | null {
  const qty = input.quantity == null ? null : round2(input.quantity);
  let price = input.price == null ? priceFor(art, ctx) : round2(input.price);
  let amount: number;
  if (art.kind === "time") {
    amount = 0;
    price = 0;
  } else if (art.priceSource === "amount" || qty == null) {
    if (input.amount == null) return null;
    amount = round2(input.amount);
  } else {
    if (price == null) {
      throw new LonebeskedError(`price-missing:${art.code}`);
    }
    amount = round2(qty * price);
  }
  // Deductions always lower the pay, whatever sign was typed.
  if (NEGATIVE.includes(art.kind)) amount = -Math.abs(amount);
  if (!amount && !(art.kind === "time" && qty)) return null;
  const isHours = art.unit === "tim";
  return {
    code: art.code,
    name: art.name,
    label: String(input.label || "")
      .trim()
      .slice(0, 80),
    note: String(input.note || "")
      .trim()
      .slice(0, 120),
    fromDate: input.fromDate || null,
    toDate: input.toDate || null,
    projectId: input.projectId || null,
    kind: art.kind,
    unit: art.unit,
    quantity: qty ?? 0,
    price: price ?? 0,
    amount,
    account: art.account,
    agi: art.agi,
    tax: art.tax,
    employerFee: art.employerFee,
    vacationBasis: art.vacationBasis,
    auto: false,
    type: art.code,
    hours: isHours ? (qty ?? 0) : 0,
    rate: isHours ? (price ?? 0) : 0,
    multiplier: 1,
  };
}

export function computeLonebesked(
  inputs: LonebeskedRowInput[],
  ctx: LonebeskedContext,
): LonebeskedTotals {
  const byCode = new Map(ctx.lonearter.map((l) => [l.code, l]));
  const rows: LonebeskedRow[] = [];
  for (const i of inputs || []) {
    const art = byCode.get(String(i.code));
    if (!art) throw new LonebeskedError(`unknown-loneart:${i.code}`);
    if (art.priceSource === "percent") {
      continue; // priced below, once the basis is known
    }
    const row = priceRow(i, art, ctx);
    if (row) rows.push(row);
  }

  // Semesterersättning: only a typed-in row (owner 14.12, like Fortnox — no
  // row appears by itself).
  const vacationBasis = round2(
    rows.filter((r) => r.vacationBasis).reduce((s, r) => s + r.amount, 0),
  );
  const typed = (inputs || []).find(
    (i) => byCode.get(String(i.code))?.priceSource === "percent",
  );
  const vacArt = typed ? byCode.get(String(typed.code)) : null;
  if (vacArt && vacationBasis > 0) {
    const pct = round2(typed?.quantity ?? vacArt.priceValue);
    const amount = round2((vacationBasis * pct) / 100);
    if (pct > 0 && amount) {
      rows.push({
        code: vacArt.code,
        name: vacArt.name,
        label: "",
        note: "",
        kind: vacArt.kind,
        unit: "%",
        quantity: pct,
        price: vacationBasis,
        amount,
        account: vacArt.account,
        agi: vacArt.agi,
        tax: vacArt.tax,
        employerFee: vacArt.employerFee,
        vacationBasis: false,
        auto: false,
        type: vacArt.code,
        hours: 0,
        rate: 0,
        multiplier: 1,
      });
    }
  }

  const sum = (f: (r: LonebeskedRow) => boolean) =>
    round2(rows.filter(f).reduce((s, r) => s + r.amount, 0));
  const cash = (r: LonebeskedRow) =>
    r.kind === "gross" || r.kind === "grossDeduction";
  const gross = sum(cash);
  const benefits = sum((r) => r.kind === "benefit");
  const oneTimeBase = sum((r) => cash(r) && r.tax === "oneTime");
  const oneTimeTax =
    oneTimeBase > 0
      ? Math.round((oneTimeBase * ctx.oneTimeTaxPercent) / 100)
      : 0;
  return {
    rows,
    hours: round2(
      rows
        .filter(
          (r) =>
            r.unit === "tim" &&
            r.kind !== "grossDeduction" &&
            r.kind !== "time",
        )
        .reduce((s, r) => s + r.quantity, 0),
    ),
    gross,
    benefits,
    benefitsCar: sum((r) => r.kind === "benefit" && r.agi === "013"),
    benefitsOther: sum((r) => r.kind === "benefit" && r.agi !== "013"),
    tableBase: sum(
      (r) => (cash(r) || r.kind === "benefit") && r.tax === "table",
    ),
    oneTimeBase,
    oneTimeTax,
    extraTax: -sum((r) => r.kind === "extraTax"),
    taxFree: sum((r) => r.kind === "taxFree"),
    netDeductions: sum((r) => r.kind === "netDeduction"),
    feeBasis: sum((r) => r.employerFee),
    vacationBasis,
    agi050: rows.some((r) => r.agi === "050" && r.amount > 0),
    agi051: rows.some((r) => r.agi === "051" && r.amount > 0),
  };
}

// Pay out after tax: cash − all tax + skattefritt + avdrag, in whole kronor
// rounded to the NEAREST krona as Fortnox does (owner 2026-12-21 «четко, без
// разницы»: 24 972,96 → 24 973, 33 088,56 → 33 089; was rounded down).
export function payOut(t: LonebeskedTotals, tableTax: number) {
  const tax = round2(tableTax + t.oneTimeTax + t.extraTax);
  const exact = round2(t.gross - tax + t.taxFree + t.netDeductions);
  const net = Math.round(exact + 1e-9);
  return { tax, net, rounding: round2(net - exact) };
}
