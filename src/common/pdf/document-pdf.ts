// Shared PDF document component. It started as the invoice (faktura) template
// and is now the one place that holds the look of every customer document:
// page, fonts, spacing, header classes, the line table, the totals band and
// the company footer. The invoice and the offer both build their pages from
// these parts (owner 2026-11-18: "one component from the invoice, used for the
// offer, so fonts, spacing and design stay the same").
//
// Swedish invoice output is guarded byte-for-byte by se-pdf-snapshot.spec.ts.
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { deductionMeta } from "../../invoices/invoice-math";
import {
  formatKontonummer,
  formatNoDate,
  formatNokNumber,
  formatNoOrgNumber,
  isNorway,
} from "../../invoices/norway";

export type InvoicePdfCompanyFooter = {
  name?: string;
  address?: string;
  city?: string;
  phone?: string;
  email?: string;
  website?: string;
  orgNumber?: string;
  vatNumber?: string;
  vatStatus?: string;
  bankgiro?: string;
  plusgiro?: string;
  // Plain bank account (clearing + kontonummer) — printed as «Företagskonto» when
  // the company has no Bankgiro/Plusgiro.
  bankAccount?: string;
  // Optional bank details shown on the summary band (reference layout). Rendered
  // only when present — most companies bill via Bankgiro/Plusgiro alone.
  iban?: string;
  bic?: string;
  country?: string;
  // Norway only: 11-digit bank account (kontonummer), whether the seller is in
  // Merverdiavgiftsregisteret (org.nr gets the «MVA» suffix) and whether it is
  // registered in Foretaksregisteret (AS/ASA/NUF → the word is printed).
  kontonummer?: string;
  mvaRegistered?: boolean;
  foretaksregisteret?: boolean;
};

export type InvoicePdfItem = {
  articleNumber?: string;
  description?: string;
  quantity?: number;
  unit?: string;
  price?: number;
  discount?: number;
  vatRate?: number;
  // Text-only row (heading / note) — rendered under the priced rows spanning the
  // description, with no numbers, and excluded from the totals.
  isText?: boolean;
};

export type InvoicePdfData = {
  logoUrl?: string | null;
  invoiceNumber?: string;
  companyName?: string;
  vatNumber?: string;
  address?: string;
  postalCode?: string;
  customerNumber?: string;
  date?: string;
  deliveryDate?: string;
  ourReference?: string;
  yourReference?: string;
  orderReference?: string;
  lateInterest?: string;
  reverseVAT?: string;
  items?: InvoicePdfItem[];
  subtotal?: number;
  vat?: number;
  total?: number;
  rotEnabled?: boolean;
  deductionType?: string;
  rotPersonalNumber?: string;
  rotProperty?: string;
  rotDeduction?: number;
  rounding?: number;
  roundedTotal?: number;
  creditOfNumber?: number | null;
  dueDate?: string;
  ocr?: string;
  // Currency code shown in front of the amount due (e.g. "SEK 1 770,00").
  currency?: string;
  companyFooter?: InvoicePdfCompanyFooter;
  // Data URL of the pre-rendered payment QR code (Swedish BGC format). When
  // absent (e.g. no Bankgiro configured) the QR slot is simply omitted.
  qrDataUrl?: string;
  // Seller's home market ("SE" | "NO"). Missing = Sweden (unchanged output).
  country?: string;
  // Norway: KID payment reference (empty when the company uses none).
  kid?: string;
  // Norway: leveringssted (already resolved: invoice → project → buyer).
  deliveryPlace?: string;
};

// Vertical rhythm of the document header and footer (px), shared with the
// invoice pagination maths so the CSS and the row capacity agree.
export const ROW_LINE_PX = 20.75; // header meta + detail rows
export const HEADER_DETAILS_TOP_PX = 152; // header top → first detail row
export const HEADER_DETAILS_BOTTOM_PX = 13; // last detail row → table rule
export const FOOTER_BOX_PX = 199; // totals band bottom → page bottom
export const FOOTER_GAP_PX = 50.7; // totals band bottom → footer text box

export type VatGroup = {
  rate: number;
  base: number;
  amount: number;
};

// Layout measured off the approved reference mock (owner 2026-12-15, page =
// 210mm = 794 css px): logo top-left; "Faktura" with the recipient (bold)
// under it in the middle column; the date/number/OCR block and «Sida» on the
// right; the customer / our reference rows below; a borderless line table with
// horizontal rules only; the totals band and a four-column company footer.
// Every column has a fixed width, so the content never moves the layout.
// The font is Liberation Sans (metric-compatible with Helvetica/Arial), embedded
// by embedPdfFonts() — the Linux servers have neither Helvetica nor Arial.
export const DOCUMENT_PDF_CSS = `
@page { size: A4; margin: 0; }
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; }
body {
  font-family: "Liberation Sans", Helvetica, Arial, sans-serif;
  font-size: 13px;
  line-height: 1.4;
  color: #1b1b1b;
  background: white;
}
.invoice-document { width: 210mm; margin: 0 auto; }
.invoice-page {
  width: 210mm;
  height: 297mm;
  min-height: 297mm;
  display: flex;
  flex-direction: column;
  page-break-after: always;
  overflow: hidden;
}
.invoice-page:last-child { page-break-after: auto; }
.invoice-page__header { padding: 14mm 16mm 0; flex: none; }
.invoice-page__body { flex: 1; padding: 0 16mm; display: flex; flex-direction: column; }
/* Fixed footer box: the totals band ends at its top edge, the footer text
   starts ${FOOTER_GAP_PX}px lower (as on the mock). */
.invoice-page__footer { flex: none; height: ${FOOTER_BOX_PX}px; padding: ${FOOTER_GAP_PX}px 16mm 0; }

/* ---- Header. The top band is placed absolutely (positions in px from the
   header top = 14mm below the page edge), so a wide logo or a long name never
   pushes another column. The detail rows flow below it. ---- */
.invoice-header { position: relative; padding-top: ${HEADER_DETAILS_TOP_PX}px; padding-bottom: ${HEADER_DETAILS_BOTTOM_PX}px; }
/* Logo box 165×125: a wide logo (as on the mock) is width-bound and keeps its
   mock size (165×~42); a square or round emblem may grow to 125px high instead
   of shrinking to a 45px thumbnail (owner 2026-12-29, enlarged again same day). It ends above the
   detail rows (top 152px) and left of «Faktura» (left 246px). */
.invoice-header__logo { position: absolute; left: 0; top: 11.7px; width: 170px; height: 125px; }
.invoice-header__logo img { max-height: 125px; max-width: 165px; object-fit: contain; object-position: left top; display: block; }
.invoice-header__sida { position: absolute; top: -1px; right: 0; font-size: 12px; line-height: 16px; color: #333; white-space: nowrap; }
.invoice-header__title { position: absolute; left: 246px; top: 4.6px; font-size: 30px; line-height: 36px; font-weight: bold; margin: 0; white-space: nowrap; }
.invoice-header__recipient { position: absolute; left: 246px; top: 59.8px; width: 250px; font-size: 14px; line-height: 20.7px; font-weight: bold; }
.invoice-header__meta {
  position: absolute;
  left: 504.5px;
  right: 0;
  top: 28.8px;
  display: grid;
  grid-template-columns: 103.5px 1fr;
  font-size: 13px;
  line-height: ${ROW_LINE_PX}px;
  margin: 0;
}
/* Kreditfakturadatum is wider than the column: the block starts further left. */
.invoice-header__meta--wide { left: 491.5px; grid-template-columns: 116.5px 1fr; }
.invoice-header--wide-meta .invoice-header__recipient { width: 240px; }
.invoice-header__meta dt { margin: 0; white-space: nowrap; }
.invoice-header__meta dd { margin: 0; white-space: nowrap; }

.invoice-header__details { display: grid; grid-template-columns: 465px minmax(0, 1fr); align-items: start; }
.invoice-header__details dl {
  display: grid;
  line-height: ${ROW_LINE_PX}px;
  font-size: 13px;
  margin: 0;
  align-content: start;
}
.invoice-header__details dl:first-child { grid-template-columns: 83px 1fr; }
.invoice-header__details dl:last-child { grid-template-columns: 112px 1fr; }
.invoice-header__details dl.wide-labels:first-child { grid-template-columns: 104px 1fr; }
.invoice-header__details dl.wide-labels:last-child { grid-template-columns: 128px 1fr; }
.invoice-header__details dt { margin: 0; }
.invoice-header__details dd { margin: 0; white-space: nowrap; }
/* Our references: the block starts on the mock's column; a longer value grows the
   block to the LEFT (justify-self:end + min-width = column) so it never runs into
   the right page margin. */
.invoice-header__details dl:last-child { justify-self: end; justify-self: unsafe end; width: max-content; min-width: 100%; }

/* ---- Line items: borderless, horizontal rules only ---- */
.invoice-lines {
  width: 100%;
  border-collapse: separate;
  border-spacing: 0;
  table-layout: fixed;
  align-self: stretch;
}
.invoice-lines thead th {
  text-align: left;
  font-weight: normal;
  padding: 8px 10px 10px;
  border-top: 1px solid #d5dae1;
  border-bottom: 1px solid #d5dae1;
  font-size: 13px;
  vertical-align: bottom;
}
.invoice-lines tbody td {
  padding: 14px 10px 10.4px;
  font-size: 13px;
  vertical-align: top;
}
.description { text-align: left; white-space: normal; word-break: break-word; }
.nowrap, .quantity, .unit, .amount { white-space: nowrap; }
.amount { font-variant-numeric: tabular-nums; }
.r { text-align: right; }
/* Number columns (Lev ant/Antal, À-pris, Summa): the header sits right-aligned
   over its numbers; the generic «th left» rule above used to win (owner 2026-12-29). */
.invoice-lines thead th.r { text-align: right; }
.reverse-note { font-size: 13px; padding: 12px 10px 0; }

/* ---- Summary band: note + rules + Exkl./Moms/Totalt/ATT BETALA ---- */
/* Invoice: the band sits at the bottom of the page body, right above the
   footer box, whatever the number of rows. */
.invoice-summary-pin { margin-top: auto; }
.invoice-summary { width: 100%; }
.invoice-summary__note { font-size: 13px; padding: 0 10px 8px; line-height: 1.5; }
.invoice-summary__totals {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  border-top: 1px solid #d5dae1;
  padding: 8px 10px 10px;
  column-gap: 12px;
}
.invoice-summary__totals .lbl { font-size: 13px; font-weight: bold; padding-bottom: 2px; }
.invoice-summary__totals .val { font-size: 14px; white-space: nowrap; font-variant-numeric: tabular-nums; }
.invoice-summary__totals .att-lbl { text-align: right; }
.invoice-summary__totals .att-val { text-align: right; font-size: 18px; font-weight: bold; }
.invoice-summary__vat {
  display: grid;
  grid-template-columns: 175px 1fr;
  border-top: 1px solid #d5dae1;
  padding: 8px 10px 0;
  font-size: 13px;
  line-height: 1.45;
  column-gap: 16px;
}
.invoice-summary__vat .bank { text-align: right; }
.invoice-summary__vat .pay { white-space: nowrap; }
.invoice-summary__vat .pay + .pay { margin-left: 3.6px; }
/* No bank line: the VAT breakdown gets the whole width. */
.invoice-summary__vat--full { grid-template-columns: 1fr; }
.invoice-summary__vat .bank b { font-weight: bold; }
/* Payment QR sits to the left of the totals band, bottom-aligned with it. */
.invoice-summary__body { display: flex; align-items: flex-end; gap: 22px; }
.invoice-summary__main { flex: 1; }
.invoice-summary__qr { flex: 0 0 auto; text-align: center; padding: 0 0 2px 10px; }
.invoice-summary__qr img { width: 96px; height: 96px; display: block; }
.invoice-summary__qr span { display: block; font-size: 10.5px; color: #64748b; margin-top: 3px; }

/* ---- Footer ---- */
.invoice-footer {
  width: 100%;
  display: grid;
  grid-template-columns: 192.5px 233px 143.5px 1fr;
  font-size: 12px;
  line-height: 1.5;
}
.invoice-footer > div { min-width: 0; overflow-wrap: anywhere; }
.invoice-footer > div:last-child { white-space: nowrap; }
.invoice-footer b { display: block; }
.invoice-footer .gap { display: block; margin-top: 6px; }
`;

// Liberation Sans (SIL OFL, assets/fonts/LICENSE-LiberationSans.txt) as data
// URLs. Production renders on Linux, which has no Helvetica/Arial: without the
// embedded font Chrome falls back to DejaVu Sans and every width changes. Read
// from <cwd>/assets/fonts — the release folder holds assets/, as for the e-mail
// logo (mail.service.ts).
const PDF_FONT_FILES = [
  { file: "LiberationSans-Regular.ttf", weight: 400 },
  { file: "LiberationSans-Bold.ttf", weight: 700 },
];
let pdfFontFaceCssCache: string | undefined;

export function pdfFontFaceCss(): string {
  if (pdfFontFaceCssCache !== undefined) return pdfFontFaceCssCache;
  const dirs = [
    join(process.cwd(), "assets", "fonts"),
    join(__dirname, "..", "..", "..", "assets", "fonts"),
    join(__dirname, "..", "..", "..", "..", "assets", "fonts"),
  ];
  const dir = dirs.find((d) => existsSync(join(d, PDF_FONT_FILES[0].file)));
  if (!dir) {
    // No font files: the stack falls back to Helvetica/Arial. Not cached, so a
    // later call can still pick the files up.
    return "";
  }
  pdfFontFaceCssCache = PDF_FONT_FILES.map(({ file, weight }) => {
    const data = readFileSync(join(dir, file)).toString("base64");
    return `@font-face { font-family: "Liberation Sans"; src: url(data:font/ttf;base64,${data}) format("truetype"); font-weight: ${weight}; font-style: normal; }`;
  }).join("\n");
  return pdfFontFaceCssCache;
}

// Puts the @font-face rules in front of the document's first <style>. Applied
// to the finished HTML (PDF and HTML preview), so the template snapshots stay
// free of ~370 KB of base64.
export function embedPdfFonts(html: string): string {
  const css = pdfFontFaceCss();
  if (!css) return html;
  return html.replace("<style>", `<style>${css}\n`);
}

export function formatInvoiceAmount(value: number): string {
  return new Intl.NumberFormat("sv-SE", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value);
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function text(value?: string | number | null): string {
  if (value === null || value === undefined) {
    return "";
  }
  return escapeHtml(String(value));
}

// Row texts may carry bold made in the admin (<b>…</b>, owner 15.12): only a
// closed <b>…</b> pair is turned back into bold, everything else stays escaped.
export function multilineText(value?: string): string {
  return text(value)
    .replace(/&lt;b&gt;([\s\S]*?)&lt;\/b&gt;/g, "<b>$1</b>")
    .replaceAll("\n", "<br>");
}

// Every printed word and number format, per seller country. The Swedish set is
// the original wording, kept byte-identical (see se-pdf-snapshot.spec.ts).
export type InvoiceLocale = {
  no: boolean;
  lang: string;
  amount: (value: number) => string;
  date: (value?: string) => string;
  unit: (value?: string) => string;
  invoice: string;
  creditNote: string;
  invoiceDate: string;
  creditDate: string;
  invoiceNo: string;
  creditOf: string;
  page: string;
  customerNo: string;
  yourRef: string;
  yourOrder: string;
  yourVat: string;
  ourRef: string;
  terms: string;
  days: string;
  dueDate: string;
  lateInterest: string;
  colArt: string;
  colDesc: string;
  colQty: string;
  colUnit: string;
  colPrice: string;
  colSum: string;
  exVat: string;
  vat: string;
  total: string;
  toPay: string;
  vatLine: string;
  address: string;
  phone: string;
  email: string;
  web: string;
  orgNo: string;
  vatNo: string;
  defaultCountry: string;
};

export const SV_LOCALE: InvoiceLocale = {
  no: false,
  lang: "sv",
  amount: (value) => formatInvoiceAmount(value),
  date: (value) => value ?? "",
  unit: (value) => value || "st",
  invoice: "Faktura",
  creditNote: "Kreditfaktura",
  invoiceDate: "Fakturadatum",
  creditDate: "Kreditfakturadatum",
  invoiceNo: "Fakturanr",
  creditOf: "Avser faktura",
  page: "Sida",
  customerNo: "Kundnr",
  yourRef: "Er referens",
  yourOrder: "Ert ordernr",
  yourVat: "Ert VAT-nummer",
  ourRef: "Vår referens",
  terms: "Betalningsvillkor",
  days: "dagar",
  dueDate: "Förfallodatum",
  lateInterest: "Dröjsmålsränta",
  colArt: "Art.nr",
  colDesc: "Benämning",
  colQty: "Lev ant",
  colUnit: "Enhet",
  colPrice: "À-pris",
  colSum: "Summa",
  exVat: "Exkl. moms",
  vat: "Moms",
  total: "Totalt",
  toPay: "ATT BETALA",
  vatLine: "Moms",
  address: "Adress",
  phone: "Telefon",
  email: "E-post",
  web: "Webbadress",
  orgNo: "Organisationsnr",
  vatNo: "Momsreg. nr",
  defaultCountry: "Sverige",
};

// Norwegian bokmål. Required content per bokføringsforskriften kap. 5-1
// (https://lovdata.no/forskrift/2004-12-01-1558): § 5-1-1 nr. 1 number + date,
// nr. 2 the parties (§ 5-1-2: seller name + org.nr, «MVA» suffix when
// VAT-registered, «Foretaksregisteret» for AS/ASA/NUF; buyer name + address),
// nr. 3 what was delivered (description/quantity), nr. 4 delivery date
// (§ 5-1-4), nr. 5 price and due date, nr. 6 VAT in NOK — per rate, summed
// separately (§ 5-1-5). Reverse charge (nr. 7) is not supported for NO.
export const NB_LOCALE: InvoiceLocale = {
  no: true,
  lang: "nb",
  amount: (value) => formatNokNumber(value),
  date: (value) => formatNoDate(value),
  unit: (value) => (!value || value === "st" ? "stk" : value),
  invoice: "Faktura",
  creditNote: "Kreditnota",
  invoiceDate: "Fakturadato",
  creditDate: "Kreditnotadato",
  invoiceNo: "Fakturanr.",
  creditOf: "Gjelder faktura",
  page: "Side",
  customerNo: "Kundenr.",
  yourRef: "Deres ref.",
  yourOrder: "Deres ordrenr.",
  yourVat: "Deres org.nr.",
  ourRef: "Vår ref.",
  terms: "Betalingsbetingelser",
  days: "dager",
  dueDate: "Forfallsdato",
  lateInterest: "Forsinkelsesrente",
  colArt: "Art.nr.",
  colDesc: "Beskrivelse",
  colQty: "Antall",
  colUnit: "Enhet",
  colPrice: "Enhetspris",
  colSum: "Beløp",
  exVat: "Sum eks. mva",
  vat: "Mva",
  total: "Totalt",
  toPay: "Å BETALE",
  vatLine: "Mva",
  address: "Adresse",
  phone: "Telefon",
  email: "E-post",
  web: "Nettside",
  orgNo: "Org.nr.",
  vatNo: "",
  defaultCountry: "Norge",
};

export function localeFor(data: InvoicePdfData): InvoiceLocale {
  return isNorway(data.country) ? NB_LOCALE : SV_LOCALE;
}

export function groupVatByRate(items: InvoicePdfItem[]): VatGroup[] {
  const map = new Map<number, { base: number; amount: number }>();

  for (const item of items) {
    if (item.isText) continue;
    const price = typeof item.price === "number" ? item.price : 0;
    const discount = typeof item.discount === "number" ? item.discount : 0;
    const quantity = typeof item.quantity === "number" ? item.quantity : 0;
    const rate = typeof item.vatRate === "number" ? item.vatRate : 25;
    const lineTotal = quantity * price * (1 - discount / 100);
    const existing = map.get(rate) || { base: 0, amount: 0 };

    existing.base += lineTotal;
    existing.amount += lineTotal * (rate / 100);
    map.set(rate, existing);
  }

  return Array.from(map.entries())
    .map(([rate, values]) => ({ rate, ...values }))
    .sort((a, b) => b.rate - a.rate);
}

export function buildItemRows(
  items: InvoicePdfItem[],
  L: InvoiceLocale = SV_LOCALE,
): string {
  if (!items.length) {
    return '<tr><td colspan="6">&nbsp;</td></tr>';
  }

  return items
    .map((item) => {
      // Text-only row: heading/note spanning the description, no numbers.
      if (item.isText) {
        return `
        <tr class="invoice-lines__item invoice-lines__text">
          <td></td>
          <td class="description" colspan="5">${multilineText(item.description)}</td>
        </tr>
      `;
      }

      const price = typeof item.price === "number" ? item.price : 0;
      const discount = typeof item.discount === "number" ? item.discount : 0;
      const quantity = typeof item.quantity === "number" ? item.quantity : 0;
      const total = quantity * price * (1 - discount / 100);

      return `
        <tr class="invoice-lines__item">
          <td class="nowrap">${text(item.articleNumber)}</td>
          <td class="description">${multilineText(item.description)}</td>
          <td class="r nowrap quantity">${L.amount(quantity)}</td>
          <td class="nowrap unit">${text(L.unit(item.unit))}</td>
          <td class="r nowrap amount">${L.amount(price)}</td>
          <td class="r nowrap amount">${L.amount(total)}</td>
        </tr>
      `;
    })
    .join("");
}

// Totals band: optional note lines, Exkl. moms / Moms / Totalt / ATT BETALA,
// the per-rate VAT line and the bank line.
export function buildSummaryBand(
  data: InvoicePdfData,
  isReverseVAT: boolean,
): string {
  const L = localeFor(data);
  const items = data.items || [];
  const vatGroups = groupVatByRate(items);
  const subtotal =
    data.subtotal ?? vatGroups.reduce((sum, group) => sum + group.base, 0);
  const totalVat = isReverseVAT
    ? 0
    : vatGroups.reduce((sum, group) => sum + group.amount, 0);
  const total = data.total ?? subtotal + totalVat;
  const rotDeduction = Number(data.rotDeduction) || 0;
  // Norway pays the exact amount (no öresavrundning fallback).
  const roundedTotal =
    data.roundedTotal ??
    (L.no ? total - rotDeduction : Math.round(total - rotDeduction));
  const currency = data.currency || (L.no ? "NOK" : "SEK");
  const footer = data.companyFooter || {};

  // Per-rate VAT breakdown line, e.g. "Moms 25% 345,00 (1 380,00)" — in Norway
  // "Mva 25 % 345,00 (1 380,00)": each rate's VAT and base summed separately
  // (bokføringsforskriften § 5-1-5).
  // One line per rate: "Moms 25% 345,00" with the base "(1 380,00)" after it
  // (wraps under it in the narrow column, as on the reference).
  const vatBreakdown = isReverseVAT
    ? "Omvänd skattskyldighet"
    : vatGroups
        .map((group) =>
          L.no
            ? `<span class="nowrap">${L.vatLine} ${group.rate}&nbsp;% ${L.amount(group.amount)}</span> <span class="nowrap">(${L.amount(group.base)})</span>`
            : `<span class="nowrap">Moms ${group.rate}% ${formatInvoiceAmount(group.amount)}</span> <span class="nowrap">(${formatInvoiceAmount(group.base)})</span>`,
        )
        .join("<br>");

  // Each payment detail stays on one line; the line breaks between them.
  const part = (html: string) => `<span class="pay">${html}</span>`;
  const ibanPart = footer.iban
    ? `${part(`<b>IBAN</b> ${text(footer.iban)}`)}${footer.bic ? ` ${part(`<b>BIC</b> ${text(footer.bic)}`)}` : ""}`
    : "";
  // Norway: kontonummer + KID are what the payer types into the nettbank.
  // A credit note is not paid by the customer: no payment line at all.
  const noPayParts =
    L.no && !data.creditOfNumber
      ? [
          footer.kontonummer
            ? part(
                `<b>Kontonr.</b> ${text(formatKontonummer(footer.kontonummer))}`,
              )
            : "",
          data.kid ? part(`<b>KID</b> ${text(data.kid)}`) : "",
          ibanPart,
        ].filter(Boolean)
      : [];
  const bankLine = L.no
    ? noPayParts.length
      ? `<span class="bank">${noPayParts.join(" ")}</span>`
      : "<span></span>"
    : footer.iban
      ? `<span class="bank">${ibanPart}</span>`
      : "<span></span>";
  const hasBankLine = bankLine !== "<span></span>";

  // Optional note lines (reverse VAT / ROT) sit above the totals band.
  const notes: string[] = [];
  if (isReverseVAT) {
    notes.push("Omvänd skattskyldighet för byggtjänster gäller");
  }
  if (data.rotEnabled) {
    notes.push(
      `${deductionMeta(data.deductionType).label}: personnr ${text(data.rotPersonalNumber) || "—"}${data.rotProperty ? `, fastighet ${text(data.rotProperty)}` : ""}`,
    );
  }
  const noteHtml = notes.length
    ? `<div class="invoice-summary__note" style="font-style: italic;">${notes.join("<br>")}</div>`
    : "";

  // Payment QR (Swedish BGC format), pre-rendered upstream. Shown only when a
  // Bankgiro/Plusgiro is configured so there is something to scan-and-pay.
  const qrHtml =
    data.qrDataUrl && !L.no
      ? `<div class="invoice-summary__qr"><img src="${data.qrDataUrl}" alt="" /><span>Skanna för att betala</span></div>`
      : "";

  return `<div class="invoice-summary">
            ${noteHtml}
            <div class="invoice-summary__body">
              ${qrHtml}
              <div class="invoice-summary__main">
                <div class="invoice-summary__totals">
                  <div>
                    <div class="lbl">${L.exVat}</div>
                    <div class="val">${L.amount(subtotal)}</div>
                  </div>
                  <div>
                    <div class="lbl">${L.vat}</div>
                    <div class="val">${L.amount(totalVat)}</div>
                  </div>
                  <div>
                    <div class="lbl">${L.total}</div>
                    <div class="val">${L.amount(total)}</div>
                  </div>
                  <div>
                    <div class="lbl att-lbl">${L.toPay}</div>
                    <div class="val att-val">${L.no && currency === "NOK" ? "kr" : text(currency)} ${L.amount(roundedTotal)}</div>
                  </div>
                </div>
                <div class="invoice-summary__vat${hasBankLine ? "" : " invoice-summary__vat--full"}">
                  <span>${vatBreakdown}</span>
                  ${bankLine}
                </div>
              </div>
            </div>
          </div>`;
}

// Line table: borderless, horizontal rules only. Rows have a fixed rhythm
// (padding), the totals band is placed after the table by the caller.
export function buildLinesTableHtml(
  L: InvoiceLocale,
  items: InvoicePdfItem[],
): string {
  return `
    <table class="invoice-lines">
      <colgroup>
        <col style="width: 9%;" />
        <col style="width: 39%;" />
        <col style="width: 14%;" />
        <col style="width: 10%;" />
        <col style="width: 13%;" />
        <col style="width: 15%;" />
      </colgroup>
      <thead>
        <tr>
          <th class="nowrap">${L.colArt}</th>
          <th class="description">${L.colDesc}</th>
          <th class="r nowrap quantity">${L.colQty}</th>
          <th class="nowrap unit">${L.colUnit}</th>
          <th class="r nowrap amount">${L.colPrice}</th>
          <th class="r nowrap amount">${L.colSum}</th>
        </tr>
      </thead>
      <tbody>
        ${buildItemRows(items, L)}
      </tbody>
    </table>
  `;
}

export function buildFooter(footer: InvoicePdfCompanyFooter = {}): string {
  const country = footer.country || "Sverige";
  const giroLabel = footer.bankgiro
    ? "Bankgiro"
    : footer.plusgiro
      ? "Plusgiro"
      : footer.bankAccount
        ? "Företagskonto"
        : "";
  const giroValue =
    footer.bankgiro || footer.plusgiro || footer.bankAccount || "";

  return `
    <div class="invoice-footer">
      <div>
        <b>Adress</b>
        ${text(footer.name)}<br>${text(footer.address)}<br>${text(footer.city)}<br>${text(country)}
      </div>
      <div>
        <b>Telefon</b>${text(footer.phone)}
        <b class="gap">E-post</b>${text(footer.email)}
        ${footer.website ? `<b class="gap">Webbadress</b>${text(footer.website)}` : ""}
      </div>
      <div>
        ${giroLabel ? `<b>${giroLabel}</b>${text(giroValue)}` : ""}
      </div>
      <div>
        <b>Organisationsnr</b>${text(footer.orgNumber)}
        <b class="gap">Momsreg. nr</b>${text(footer.vatNumber)}
        ${footer.vatStatus ? `<span class="gap">${text(footer.vatStatus)}</span>` : ""}
      </div>
    </div>
  `;
}

// Norwegian footer: seller identity per bokføringsforskriften § 5-1-2 — name,
// address, org.nr (+ «MVA» when VAT-registered) and «Foretaksregisteret» only
// when the company says it is registered there. Never Bankgiro/Plusgiro.
export function buildNoFooter(footer: InvoicePdfCompanyFooter = {}): string {
  const L = NB_LOCALE;
  const org = formatNoOrgNumber(footer.orgNumber, footer.mvaRegistered);
  return `
    <div class="invoice-footer">
      <div>
        <b>${L.address}</b>
        ${text(footer.name)}<br>${text(footer.address)}<br>${text(footer.city)}<br>${text(footer.country || L.defaultCountry)}
      </div>
      <div>
        <b>${L.phone}</b>${text(footer.phone)}
        <b class="gap">${L.email}</b>${text(footer.email)}
        <b class="gap">${L.web}</b>${text(footer.website)}
      </div>
      <div>
        <b>Kontonummer</b>${text(formatKontonummer(footer.kontonummer))}
      </div>
      <div>
        <b>${L.orgNo}</b>${text(org)}
        ${footer.foretaksregisteret ? `<span class="gap">Foretaksregisteret</span>` : ""}
      </div>
    </div>
  `;
}
