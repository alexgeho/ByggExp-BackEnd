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
  country?: string;
  vatNumber?: string;
  logoDataUrl?: string;
  employeeNo?: string;
  // Under the name (owner 21.12); lines split by «\n».
  employeeAddress?: string;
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
  normal: "Timlön",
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
    `<tr><td>${esc(name)}${from || to ? ` <span class="dates">${esc(from)}${to && to !== from ? ` – ${esc(to)}` : ""}</span>` : ""}</td><td class="r">${qty}</td><td>${esc(unit)}</td><td class="r">${price}</td><td class="r">${money(sum)}</td></tr>`;
  if (!l.items?.length) {
    const name = `Timlön${l.hourType && l.hourType !== "normal" ? ` (${l.hourType})` : ""}`;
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

// Lönespecifikation as the owner approved on 2026-12-08 (sample
// lonespec_NY_Ingus_Zarins.pdf, «Timlön», no grey line under the rows) and
// asked for again on 2026-12-21: logo, title «Lön för november 2026», meta
// left + name right, one table, SKATT · ACKUMULERAT · grey pay box, a note on
// the employer fee, company footer.
export function buildPayslipHtml(data: PayslipData): string {
  const l = data.line;
  const gross = Number(l.amount) || 0;
  const tax = Number(l.tax) || 0;
  const feeBase = isNum(l.feeBasis) ? l.feeBasis : gross;
  const employerRate = isNum(l.employerRate)
    ? l.employerRate
    : Number(data.employerRate) || 0;
  const employerFee = isNum(l.employerFee)
    ? l.employerFee
    : feeBase * (employerRate / 100);
  // A youth-reduced fee above the monthly cap mixes two rates — no single %.
  const feeRate =
    round2(Math.trunc(feeBase) * (employerRate / 100)) ===
      round2(employerFee) ||
    round2(feeBase * (employerRate / 100)) === round2(employerFee)
      ? `${money(employerRate)} %`
      : "";
  const tableTax = isNum(l.taxTable) && isNum(l.taxColumn);
  const taxShort = tableTax
    ? `${l.taxTable}:${l.taxColumn}`
    : isNum(l.taxPercent)
      ? `${money(l.taxPercent)} %`
      : "—";
  const m = /^(\d{4})-(\d{2})/.exec(String(data.periodFrom || ""));
  const period = m ? `${MONTHS[Number(m[2]) - 1]} ${m[1]}` : "";
  const payDate = data.payDate || data.periodTo || "";
  const year = String(payDate).slice(0, 4);
  const taxFreeAndNet = round2(
    (Number(l.taxFree) || 0) + (Number(l.netDeductions) || 0),
  );
  const kv = (k: string, v: string) =>
    `<tr><td>${esc(k)}</td><td class="r">${v}</td></tr>`;
  const cityLine = [
    data.city,
    !data.country || data.country === "SE" ? "Sverige" : data.country,
  ]
    .filter(Boolean)
    .join(", ");

  return `<!DOCTYPE html>
<html lang="sv">
<head>
  <meta charset="utf-8" />
  <title>Lönespecifikation</title>
  <style>
    @page { size: A4; margin: 0; }
    * { box-sizing: border-box; }
    body { font-family: Helvetica, Arial, sans-serif; color: #1f2933; margin: 0; font-size: 11.5px; }
    .page { width: 210mm; height: 297mm; padding: 16mm 16mm 12mm; margin: 0 auto; display: flex; flex-direction: column; }
    .r { text-align: right; font-variant-numeric: tabular-nums; }
    .top { display: flex; justify-content: space-between; align-items: flex-start; min-height: 30mm; }
    .logo { max-width: 62mm; max-height: 26mm; object-fit: contain; }
    .logo-text { font-size: 20px; font-weight: bold; }
    .doc { text-align: right; }
    .doc h1 { font-size: 22px; margin: 0 0 3px; letter-spacing: 0.01em; }
    .doc .sub { font-size: 13px; color: #52606d; }
    .mid { display: flex; justify-content: space-between; margin-top: 10mm; }
    .meta { border-collapse: collapse; }
    .meta td { padding: 2px 14px 2px 0; }
    .meta td:first-child { color: #52606d; }
    .meta td.r { text-align: left; }
    .to { width: 80mm; padding-top: 2px; }
    .to .name { font-size: 15px; font-weight: bold; }
    .to .addr { margin-top: 3px; line-height: 1.4; }
    .lines { width: 100%; border-collapse: collapse; margin-top: 10mm; }
    .lines th { text-align: left; font-weight: normal; color: #52606d; padding: 6px 6px; border-top: 1.5px solid #1f2933; border-bottom: 1px solid #1f2933; }
    .lines th.r { text-align: right; }
    .lines td { padding: 6px 6px; }
    .lines .dates { color: #7b8794; font-size: 10.5px; }
    .spacer { flex: 1; }
    .msg { margin-bottom: 8px; }
    .boxes { display: flex; gap: 5mm; border-top: 1.5px solid #1f2933; padding-top: 8px; }
    .box { flex: 1; }
    .box h3 { font-size: 10px; text-transform: uppercase; letter-spacing: 0.06em; color: #52606d; margin: 0 0 4px; font-weight: bold; }
    .box table { width: 100%; border-collapse: collapse; }
    .box td { padding: 2px 0; white-space: nowrap; }
    .box td.r { padding-left: 8px; }
    .pay { flex: 1.25; background: #f1f3f5; padding: 8px 10px; }
    .pay .net { margin-top: 8px; padding-top: 8px; border-top: 1px solid #9aa5b1; display: flex; justify-content: space-between; align-items: baseline; }
    .pay .net span { white-space: nowrap; }
    .pay .net span:first-child { font-weight: bold; letter-spacing: 0.04em; }
    .pay .net span:last-child { font-size: 16px; font-weight: bold; }
    .note { margin-top: 8px; font-size: 10px; color: #7b8794; }
    .foot { display: flex; justify-content: space-between; gap: 6mm; margin-top: 8px; padding-top: 6px; border-top: 1px solid #9aa5b1; font-size: 10px; color: #3e4c59; }
    .foot div { flex: 1; }
    .foot b { display: block; color: #52606d; font-weight: normal; margin-bottom: 1px; }
  </style>
</head>
<body>
  <main class="page">
    <div class="top">
      <div>${
        data.logoDataUrl
          ? `<img class="logo" src="${data.logoDataUrl}" alt="" />`
          : `<div class="logo-text">${esc(data.companyName)}</div>`
      }</div>
      <div class="doc">
        <h1>Lönespecifikation</h1>
        ${period ? `<div class="sub">Lön för ${esc(period)}</div>` : ""}
      </div>
    </div>

    <div class="mid">
      <table class="meta">
        ${data.employeeNo ? kv("Anställningsnr", esc(data.employeeNo)) : ""}
        ${kv("Utbetalningsdag", esc(payDate))}
        ${kv("Löneperiod", data.periodFrom && data.periodTo ? `${esc(data.periodFrom)} – ${esc(data.periodTo)}` : "")}
      </table>
      <div class="to">
        <div class="name">${esc(l.name) || "—"}</div>${
          data.employeeAddress
            ? `<div class="addr">${String(data.employeeAddress)
                .split(/\r?\n|,\s*(?=\d{3}\s?\d{2})/)
                .map((x) => esc(x.trim()))
                .filter(Boolean)
                .join("<br />")}</div>`
            : ""
        }
      </div>
    </div>

    <table class="lines">
      <thead>
        <tr><th>Benämning</th><th class="r">Antal</th><th>Enhet</th><th class="r">À-pris</th><th class="r">Belopp</th></tr>
      </thead>
      <tbody>
        ${specRows(l)}
      </tbody>
    </table>

    <div class="spacer"></div>
    ${l.message ? `<div class="msg">${esc(l.message)}</div>` : ""}

    <div class="boxes">
      <div class="box">
        <h3>Skatt</h3>
        <table>
          ${kv(tableTax ? "Skattetabell" : "Skattesats", esc(taxShort))}
          ${kv("Skattegrundande belopp", money(gross + (Number(l.benefits) || 0)))}
          ${kv("Preliminär skatt", money(-tax))}
        </table>
      </div>
      <div class="box">
        <h3>Ackumulerat ${esc(year)}</h3>
        <table>
          ${kv("Bruttolön", money(data.ytdGross ?? gross))}
          ${kv("Preliminär skatt", money(-(data.ytdTax ?? tax)))}
        </table>
      </div>
      <div class="box pay">
        <table>
          ${kv("Bruttolön", money(gross))}
          ${l.benefits ? kv("Förmåner", money(l.benefits)) : ""}
          ${kv("Preliminär skatt", money(-tax))}
          ${taxFreeAndNet ? kv("Skattefria utlägg/avdrag", money(taxFreeAndNet)) : ""}
        </table>
        <div class="net"><span>ATT UTBETALA</span><span>${money(l.net)} kr</span></div>
      </div>
    </div>
    <div class="note">
      ${esc(payslipTaxLabel(l, data.taxRate))}.
      Arbetsgivaravgift${feeRate ? ` ${feeRate}` : ""} (${money(employerFee)} kr) betalas av arbetsgivaren och dras inte från lönen.
    </div>

    <div class="foot">
      <div><b>Adress</b>${esc(data.companyName)}${data.address ? `<br />${esc(data.address)}` : ""}${cityLine ? `<br />${esc(cityLine)}` : ""}</div>
      <div><b>Kontakt</b>${
        [data.phone, data.email, data.website]
          .filter(Boolean)
          .map((x) => esc(x))
          .join("<br />") || "—"
      }</div>
      <div class="r"><b>Organisationsnr</b>${esc(data.orgNumber) || "—"}${data.vatNumber ? `<br /><b style="margin-top:3px">Momsreg.nr</b>${esc(data.vatNumber)}` : ""}</div>
    </div>
  </main>
</body>
</html>`;
}
