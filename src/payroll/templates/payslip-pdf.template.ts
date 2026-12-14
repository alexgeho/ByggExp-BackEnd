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
  message?: string;
};

export type PayslipData = {
  companyName?: string;
  orgNumber?: string;
  address?: string;
  city?: string;
  phone?: string;
  email?: string;
  website?: string;
  logoDataUrl?: string;
  employeeNo?: string;
  payDate?: string;
  // Ackumulerat i år, this payslip included.
  ytdGross?: number;
  ytdTax?: number;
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

const MONTHS = [
  "januari",
  "februari",
  "mars",
  "april",
  "maj",
  "juni",
  "juli",
  "augusti",
  "september",
  "oktober",
  "november",
  "december",
];

// «Lön november 2026» from the period's first day.
export function periodTitle(from?: string): string {
  const m = /^(\d{4})-(\d{2})/.exec(String(from || ""));
  return m ? `Lön ${MONTHS[Number(m[2]) - 1]} ${m[1]}` : "Lön";
}

// Rows as on Fortnox' lönespec: Benämning (with textrad), Från, Till, Antal,
// Enhet, À-pris, Summa. Old runs without rows keep one «Arbetad tid» row.
function specRows(l: PayslipLine): string {
  const row = (
    name: string,
    from: string,
    to: string,
    qty: string,
    unit: string,
    price: string,
    sum: number | undefined,
  ) =>
    `<tr><td>${esc(name)}</td><td>${esc(from)}</td><td>${esc(to)}</td><td class="r">${qty}</td><td>${esc(unit)}</td><td class="r">${price}</td><td class="r">${money(sum)}</td></tr>`;
  if (!l.items?.length) {
    const name = `Arbetad tid${l.hourType && l.hourType !== "normal" ? ` (${l.hourType})` : ""}`;
    return row(
      name,
      "",
      "",
      money(l.hours),
      "tim",
      money((l.rate || 0) * (l.multiplier || 1)),
      l.amount,
    );
  }
  return l.items
    .filter((i) => i.showOnPayslip !== false)
    .map((i) => {
      const it = i as PayslipItem & {
        note?: string;
        fromDate?: string | null;
        toDate?: string | null;
      };
      if (it.code) {
        const text = it.note || it.label;
        const name = `${it.name || it.code}${text ? ` · ${text}` : ""}`;
        const hasQty = Boolean(it.quantity);
        return row(
          name,
          it.fromDate || "",
          it.toDate || "",
          hasQty ? money(it.quantity) : "",
          hasQty ? (it.unit === "%" ? "%" : it.unit || "") : "",
          hasQty ? money(it.price) : "",
          it.amount,
        );
      }
      const perHour = ["normal", "overtime", "ob"].includes(String(it.type));
      const name =
        it.label || ITEM_LABELS[String(it.type)] || String(it.type || "");
      return row(
        name,
        "",
        "",
        perHour ? money(it.hours) : "",
        perHour ? "tim" : "",
        perHour ? money((it.rate || 0) * (it.multiplier || 1)) : "",
        it.amount,
      );
    })
    .join("\n      ");
}

// Lönespecifikation laid out like Fortnox' (owner 14.12): logo and title,
// employee and dates, one table of rows, then a three-column summary
// (skatt & avgift · semester · att utbetala) and the company footer.
export function buildPayslipHtml(data: PayslipData): string {
  const l = data.line;
  const feeBase = isNum(l.feeBasis) ? l.feeBasis : Number(l.amount) || 0;
  const employerRate = isNum(l.employerRate)
    ? l.employerRate
    : Number(data.employerRate) || 0;
  const employerFee = isNum(l.employerFee)
    ? l.employerFee
    : feeBase * (employerRate / 100);
  const tableTax = isNum(l.taxTable) && isNum(l.taxColumn);
  const kv = (k: string, v: string) =>
    `<div class="k">${esc(k)}</div><div class="v">${v}</div>`;
  const taxFreeAndNet = round2(
    (Number(l.taxFree) || 0) + (Number(l.netDeductions) || 0),
  );
  const payDate = data.payDate || data.periodTo || "";

  return `<!DOCTYPE html>
<html lang="sv">
<head>
  <meta charset="utf-8" />
  <title>Lönespecifikation</title>
  <style>
    @page { size: A4; margin: 0; }
    * { box-sizing: border-box; }
    body { font-family: Helvetica, Arial, sans-serif; color: #1f2933; margin: 0; font-size: 11.5px; }
    .page { width: 210mm; height: 297mm; padding: 16mm 15mm 12mm; display: flex; flex-direction: column; }
    .top { display: flex; justify-content: space-between; align-items: flex-start; }
    .logo { max-width: 60mm; max-height: 24mm; }
    .company { font-size: 16px; font-weight: bold; }
    .right { width: 82mm; }
    .title { font-size: 22px; font-weight: bold; }
    .sub { color: #3e4c59; margin-top: 2px; }
    .who { margin-top: 12mm; font-size: 13px; }
    .meta { display: flex; justify-content: space-between; margin-top: 10mm; }
    .grid { display: grid; grid-template-columns: auto auto; column-gap: 14px; row-gap: 3px; align-content: start; }
    .grid .v { text-align: right; font-variant-numeric: tabular-nums; }
    table { width: 100%; border-collapse: collapse; margin-top: 8mm; }
    th { text-align: left; font-weight: 600; padding: 5px 4px; border-top: 1.5px solid #1f2933; border-bottom: 1.5px solid #1f2933; }
    td { padding: 5px 4px; }
    .r { text-align: right; font-variant-numeric: tabular-nums; }
    .fill { flex: 1; }
    .msg { margin-bottom: 8px; color: #3e4c59; }
    .sum { border-top: 1.5px solid #1f2933; padding-top: 8px; display: grid; grid-template-columns: 1.15fr 0.85fr 1.1fr; gap: 9mm; }
    .pay .k.big { font-size: 13px; font-weight: bold; margin-top: 8px; }
    .pay .v.big { font-size: 15px; font-weight: bold; margin-top: 7px; }
    .foot { border-top: 1.5px solid #1f2933; margin-top: 10px; padding-top: 6px; display: grid; grid-template-columns: 1.2fr 1fr 1fr; gap: 6mm; font-size: 10px; line-height: 1.45; color: #3e4c59; }
    .foot b { color: #1f2933; }
  </style>
</head>
<body>
  <main class="page">
    <div class="top">
      <div>${
        data.logoDataUrl
          ? `<img class="logo" src="${data.logoDataUrl}" alt="" />`
          : `<div class="company">${esc(data.companyName)}</div>`
      }</div>
      <div class="right">
        <div class="title">Lönespecifikation</div>
        <div class="sub">${esc(periodTitle(data.periodFrom))}</div>
        <div class="who">${esc(l.name) || "—"}</div>
      </div>
    </div>

    <div class="meta">
      <div class="grid" style="width:70mm">${kv("Anställningsnr", esc(data.employeeNo) || "—")}</div>
      <div class="grid right">${kv("Utbetalningsdag", esc(payDate))}${kv("Löneperiod", `${esc(data.periodFrom)} – ${esc(data.periodTo)}`)}</div>
    </div>

    <table>
      <thead>
        <tr><th style="width:38%">Benämning</th><th style="width:12%">Från datum</th><th style="width:12%">Till datum</th><th class="r" style="width:9%">Antal</th><th style="width:7%">Enhet</th><th class="r" style="width:10%">À-pris</th><th class="r" style="width:12%">Summa</th></tr>
      </thead>
      <tbody>
      ${specRows(l)}
      </tbody>
    </table>

    <div class="fill"></div>
    ${l.message ? `<div class="msg">${esc(l.message)}</div>` : ""}

    <div class="sum">
      <div class="grid">${
        tableTax
          ? kv("Skattetabell", `${l.taxTable}:${l.taxColumn}`)
          : kv("Skatt", isNum(l.taxPercent) ? `${money(l.taxPercent)} %` : "—")
      }${kv("Arbetsgivaravgift %", money(employerRate))}${kv("Arbetsgivaravgift", money(employerFee))}${kv("Ack. bruttolön", money(data.ytdGross ?? l.amount))}${kv("Ack. preliminärskatt", money(-(data.ytdTax ?? l.tax ?? 0)))}</div>
      <div class="grid">${kv("Semesterdagar", "")}${kv("Betalda", "0")}${kv("Sparade", "0")}</div>
      <div class="grid pay">${kv("Bruttolön", money(l.amount))}${
        l.benefits ? kv("Förmåner", money(l.benefits)) : ""
      }${kv("Preliminärskatt", money(-(Number(l.tax) || 0)))}${kv(
        "Skattefria utlägg/avdrag",
        money(taxFreeAndNet),
      )}${l.rounding ? kv("Öresavrundning", money(l.rounding)) : ""}<div class="k big">ATT UTBETALA</div><div class="v big">${money(l.net)}</div></div>
    </div>

    <div class="foot">
      <div><b>Adress</b><br>${esc(data.companyName)}${data.address ? `<br>${esc(data.address)}` : ""}${data.city ? `<br>${esc(data.city)}` : ""}</div>
      <div><b>Kontakt</b>${data.phone ? `<br>Tel ${esc(data.phone)}` : ""}${data.email ? `<br>${esc(data.email)}` : ""}${data.website ? `<br>${esc(data.website)}` : ""}</div>
      <div style="text-align:right"><b>Organisationsnr</b><br>${esc(data.orgNumber) || "—"}</div>
    </div>
  </main>
</body>
</html>`;
}
