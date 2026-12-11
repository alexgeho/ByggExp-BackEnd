export type PayslipItem = {
  type?: string;
  code?: string | null;
  name?: string | null;
  unit?: string | null;
  quantity?: number;
  price?: number;
  showOnPayslip?: boolean;
  label?: string;
  hours?: number;
  rate?: number;
  multiplier?: number;
  amount?: number;
};

export type PayslipLine = {
  name?: string;
  items?: PayslipItem[];
  hours?: number;
  rate?: number;
  multiplier?: number;
  hourType?: string;
  amount?: number;
  tax?: number;
  net?: number;
  // How the tax was withheld (null on lines stored before this was saved).
  taxTable?: number | null;
  taxColumn?: number | null;
  taxPercent?: number | null;
  employerRate?: number | null;
  employerFee?: number | null;
  // Lönebesked lines (Lön block 1).
  benefits?: number;
  taxFree?: number;
  netDeductions?: number;
  oneTimeTax?: number;
  extraTax?: number;
  rounding?: number;
  feeBasis?: number | null;
};

export type PayslipData = {
  companyName?: string;
  orgNumber?: string;
  periodFrom?: string;
  periodTo?: string;
  taxRate?: number;
  employerRate?: number;
  line: PayslipLine;
};

function money(value?: number): string {
  return new Intl.NumberFormat("sv-SE", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(Number(value) || 0);
}

function esc(value?: string | number | null): string {
  if (value === null || value === undefined) return "";
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

const ITEM_LABELS: Record<string, string> = {
  normal: "Arbetad tid",
  overtime: "Övertid",
  ob: "OB",
  monthly: "Månadslön",
  other: "Övrigt",
};

// Manual runs list their rows; runs from the hours grid have one row.
function payslipRows(l: PayslipLine): string {
  if (!l.items?.length) {
    return `<tr>
          <td>Arbetad tid${l.hourType && l.hourType !== "normal" ? ` (${esc(l.hourType)})` : ""}</td>
          <td class="r">${money(l.hours)}</td>
          <td class="r">${money(l.rate)}</td>
          <td class="r">${money(l.multiplier)}</td>
          <td class="r">${money(l.amount)}</td>
        </tr>`;
  }
  return l.items
    .map((i) => {
      if (i.code) {
        // Löneart row: «11 Timlön», antal + enhet, à-pris, belopp.
        const name = `${i.code} ${i.name || ""}${i.label ? ` – ${i.label}` : ""}`;
        const qty =
          i.unit === "%"
            ? `${money(i.quantity)} %`
            : i.quantity
              ? `${money(i.quantity)} ${i.unit || ""}`
              : "";
        return `<tr>
          <td>${esc(name)}</td>
          <td class="r">${esc(qty)}</td>
          <td class="r">${i.quantity ? money(i.price) : ""}</td>
          <td class="r"></td>
          <td class="r">${money(i.amount)}</td>
        </tr>`;
      }
      const perHour = ["normal", "overtime", "ob"].includes(String(i.type));
      const name = i.label || ITEM_LABELS[String(i.type)] || i.type;
      return `<tr>
          <td>${esc(name)}</td>
          <td class="r">${perHour ? money(i.hours) : ""}</td>
          <td class="r">${perHour ? money(i.rate) : ""}</td>
          <td class="r">${perHour ? money(i.multiplier) : ""}</td>
          <td class="r">${money(i.amount)}</td>
        </tr>`;
    })
    .join("\n        ");
}

const round2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
const isNum = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v);

// The tax label shows the basis actually used for this line: the worker's
// tax table/column, or the flat percentage. Older lines don't store it — the
// run's percentage is shown only when it reproduces the withheld amount.
export function payslipTaxLabel(l: PayslipLine, runTaxRate?: number): string {
  if (isNum(l.taxTable) && isNum(l.taxColumn)) {
    return `Preliminär skatt (tabell ${l.taxTable}, kolumn ${l.taxColumn})`;
  }
  if (isNum(l.taxPercent)) {
    return `Preliminär skatt (${money(l.taxPercent)}%)`;
  }
  if (
    isNum(runTaxRate) &&
    round2((Number(l.amount) || 0) * (runTaxRate / 100)) ===
      round2(Number(l.tax) || 0)
  ) {
    return `Preliminär skatt (${money(runTaxRate)}%)`;
  }
  return "Preliminär skatt";
}

export function buildPayslipHtml(data: PayslipData): string {
  const l = data.line;
  const gross = isNum(l.feeBasis) ? l.feeBasis : Number(l.amount) || 0;
  const employerRate = isNum(l.employerRate)
    ? l.employerRate
    : Number(data.employerRate) || 0;
  const employerFee = isNum(l.employerFee)
    ? l.employerFee
    : gross * (employerRate / 100);
  const employerCost = gross + employerFee;
  // A youth-reduced fee above the monthly cap mixes two rates — no single %.
  const employerLabel =
    round2(gross * (employerRate / 100)) === round2(employerFee)
      ? `Arbetsgivaravgift (${money(employerRate)}%)`
      : "Arbetsgivaravgift";
  const tableTax = isNum(l.taxTable) && isNum(l.taxColumn);

  return `<!DOCTYPE html>
<html lang="sv">
<head>
  <meta charset="utf-8" />
  <title>Lönespecifikation</title>
  <style>
    @page { size: A4; margin: 0; }
    * { box-sizing: border-box; }
    body { font-family: Helvetica, Arial, sans-serif; color: #1b2a3a; margin: 0; }
    .page { width: 210mm; min-height: 297mm; padding: 20mm; margin: 0 auto; }
    .head { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid #1b2a3a; padding-bottom: 12px; margin-bottom: 20px; }
    .title { font-size: 24px; font-weight: bold; }
    .muted { color: #64748b; font-size: 13px; }
    .who { font-size: 18px; font-weight: bold; margin: 0 0 18px; }
    table { width: 100%; border-collapse: collapse; font-size: 14px; }
    th { text-align: left; border-bottom: 1.5px solid #1b2a3a; padding: 8px; font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; color: #64748b; }
    td { padding: 8px; border-bottom: 1px solid #e2e8f0; }
    .r { text-align: right; }
    .totals { margin-top: 18px; margin-left: auto; width: 55%; }
    .totals td { border: none; padding: 4px 8px; }
    .totals .grand td { border-top: 1.5px solid #1b2a3a; font-size: 18px; font-weight: bold; padding-top: 8px; }
    .foot { margin-top: 24px; font-size: 12px; color: #64748b; }
  </style>
</head>
<body>
  <main class="page">
    <div class="head">
      <div>
        <div class="title">Lönespecifikation</div>
        <div class="muted">Period ${esc(data.periodFrom)} – ${esc(data.periodTo)}</div>
      </div>
      <div class="r">
        <div style="font-weight:bold">${esc(data.companyName)}</div>
        <div class="muted">Org.nr ${esc(data.orgNumber) || "—"}</div>
      </div>
    </div>

    <p class="who">${esc(l.name) || "—"}</p>

    <table>
      <thead>
        <tr><th>Beskrivning</th><th class="r">Timmar</th><th class="r">Timlön</th><th class="r">Faktor</th><th class="r">Belopp</th></tr>
      </thead>
      <tbody>
        ${payslipRows(l)}
      </tbody>
    </table>

    <table class="totals">
      <tr><td>Bruttolön</td><td class="r">${money(l.amount)} kr</td></tr>${
        l.benefits
          ? `
      <tr><td>Förmåner (ingen utbetalning)</td><td class="r">${money(l.benefits)} kr</td></tr>`
          : ""
      }
      <tr><td>${esc(payslipTaxLabel(l, data.taxRate))}</td><td class="r">-${money(l.tax)} kr</td></tr>${
        l.taxFree
          ? `
      <tr><td>Skattefria ersättningar</td><td class="r">${money(l.taxFree)} kr</td></tr>`
          : ""
      }${
        l.netDeductions
          ? `
      <tr><td>Avdrag efter skatt</td><td class="r">${money(l.netDeductions)} kr</td></tr>`
          : ""
      }${
        l.rounding
          ? `
      <tr><td>Öresavrundning</td><td class="r">${money(l.rounding)} kr</td></tr>`
          : ""
      }
      <tr class="grand"><td>Nettolön</td><td class="r">${money(l.net)} kr</td></tr>
    </table>

    <p class="foot">
      ${employerLabel} tillkommer för arbetsgivaren.
      Total arbetsgivarkostnad för denna rad: ${money(employerCost)} kr.${
        tableTax
          ? ""
          : "\n      Skatten är en förenklad schablon — kontrollera mot Skatteverkets tabell."
      }
    </p>
  </main>
</body>
</html>`;
}
