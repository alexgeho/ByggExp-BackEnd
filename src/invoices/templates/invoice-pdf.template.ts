// Invoice (faktura) PDF. The look — page, fonts, line table, totals band,
// footer — lives in the shared document component; this file adds what only an
// invoice has: its header rows and the fixed-height pagination.
import {
  DOCUMENT_PDF_CSS,
  FOOTER_BOX_PX,
  HEADER_DETAILS_BOTTOM_PX,
  HEADER_DETAILS_TOP_PX,
  InvoicePdfCompanyFooter,
  InvoicePdfData,
  InvoicePdfItem,
  buildFooter,
  buildLinesTableHtml,
  buildNoFooter,
  buildSummaryBand,
  groupVatByRate,
  formatInvoiceAmount,
  ROW_LINE_PX,
  localeFor,
  text,
} from "../../common/pdf/document-pdf";
import { isNorway } from "../norway";

export { formatInvoiceAmount };
export type { InvoicePdfCompanyFooter, InvoicePdfData, InvoicePdfItem };

// Payment terms as "{n} dagar", derived from invoice date → due date. Returns ''
// when either date is missing or unparseable (row is then omitted).
function paymentTermsDays(
  date?: string,
  dueDate?: string,
  daysWord = "dagar",
): string {
  if (!date || !dueDate) return "";
  const start = Date.parse(date);
  const end = Date.parse(dueDate);
  if (Number.isNaN(start) || Number.isNaN(end)) return "";
  const days = Math.round((end - start) / 86400000);
  if (days <= 0) return "";
  return `${days} ${daysWord}`;
}

// Detail rows under the top band: the customer's references (left) and ours
// (right). The header is as tall as the longer list, never shorter than the
// three rows of the reference layout.
function detailRows(data: InvoicePdfData): { left: string[]; right: string[] } {
  const L = localeFor(data);
  const terms = paymentTermsDays(data.date, data.dueDate, L.days);
  const left = [
    // As on the invoices Geal sends today: customer no, their order no, and
    // the customer's VAT number (Maria, 2026-09-23).
    `<dt>${L.customerNo}</dt><dd>${text(data.customerNumber) || "&nbsp;"}</dd>`,
    data.yourReference
      ? `<dt>${L.yourRef}</dt><dd>${text(data.yourReference)}</dd>`
      : "",
    data.orderReference
      ? `<dt>${L.yourOrder}</dt><dd>${text(data.orderReference)}</dd>`
      : "",
    data.vatNumber
      ? `<dt>${L.yourVat}</dt><dd>${text(data.vatNumber)}</dd>`
      : "",
  ].filter(Boolean);
  // Norway: the delivery date (bokføringsforskriften § 5-1-1 nr. 4) and place.
  const right = [
    `<dt>${L.ourRef}</dt><dd>${text(data.ourReference) || "&nbsp;"}</dd>`,
    terms ? `<dt>${L.terms}</dt><dd>${text(terms)}</dd>` : "",
    `<dt>${L.dueDate}</dt><dd class="nowrap">${text(L.date(data.dueDate)) || "&nbsp;"}</dd>`,
    L.no && data.deliveryDate
      ? `<dt>Leveringsdato</dt><dd class="nowrap">${text(L.date(data.deliveryDate))}</dd>`
      : "",
    L.no && data.deliveryPlace
      ? `<dt>Leveringssted</dt><dd>${text(data.deliveryPlace)}</dd>`
      : "",
    data.lateInterest
      ? `<dt>${L.lateInterest}</dt><dd>${text(data.lateInterest)}</dd>`
      : "",
  ].filter(Boolean);
  return { left, right };
}

function detailRowCount(data: InvoicePdfData): number {
  const { left, right } = detailRows(data);
  return Math.max(3, left.length, right.length);
}

function buildHeader(
  data: InvoicePdfData,
  logoDataUrl: string,
  pageIndex: number,
  pageCount: number,
): string {
  const L = localeFor(data);
  const logo = logoDataUrl ? `<img src="${logoDataUrl}" alt="" />` : "";
  const dateLabel = data.creditOfNumber ? L.creditDate : L.invoiceDate;
  // Sweden always prints an OCR row (falls back to the invoice number). Norway
  // prints KID only when the company uses one.
  const paymentRefRow = L.no
    ? data.kid && !data.creditOfNumber
      ? `<dt>KID</dt><dd>${text(data.kid)}</dd>`
      : ""
    : `<dt>OCR</dt><dd>${text(data.ocr || data.invoiceNumber) || "&nbsp;"}</dd>`;
  // «Kreditfakturadatum» is wider than the label column of the reference.
  const wideMeta = Boolean(data.creditOfNumber) && !L.no;
  const { left, right } = detailRows(data);
  // Long labels (Ert VAT-nummer; the Norwegian set) get wider label columns.
  const wideLeft = L.no
    ? Boolean(data.orderReference || data.vatNumber)
    : Boolean(data.vatNumber);
  const wideRight = L.no;

  return `
    <header class="invoice-header${wideMeta ? " invoice-header--wide-meta" : ""}">
      <div class="invoice-header__logo">${logo}</div>
      <div class="invoice-header__sida">${L.page} ${pageIndex + 1}(${pageCount})</div>
      <div class="invoice-header__title">${data.creditOfNumber ? L.creditNote : L.invoice}</div>
      <div class="invoice-header__recipient">
        ${text(data.companyName) || "&nbsp;"}<br>
        ${text(data.address) || "&nbsp;"}<br>
        ${text(data.postalCode) || "&nbsp;"}
      </div>
      <dl class="invoice-header__meta${wideMeta ? " invoice-header__meta--wide" : ""}">
        <dt>${dateLabel}</dt><dd>${text(L.date(data.date)) || "&nbsp;"}</dd>
        <dt>${L.invoiceNo}</dt><dd>${text(data.invoiceNumber) || "&nbsp;"}</dd>
        ${data.creditOfNumber ? `<dt>${L.creditOf}</dt><dd>${text(data.creditOfNumber)}</dd>` : ""}
        ${paymentRefRow}
      </dl>
      <div class="invoice-header__details">
        <dl${wideLeft ? ' class="wide-labels"' : ""}>
          ${left.join("\n          ")}
        </dl>
        <dl${wideRight ? ' class="wide-labels"' : ""}>
          ${right.join("\n          ")}
        </dl>
      </div>
    </header>
  `;
}

const MM_TO_PX = 96 / 25.4;
const A4_PAGE_HEIGHT_PX = Math.floor(297 * MM_TO_PX);
const BODY_FONT_SIZE_PX = 13;
const BODY_LINE_HEIGHT = 1.4;
const BODY_LINE_HEIGHT_PX = BODY_FONT_SIZE_PX * BODY_LINE_HEIGHT;
const TABLE_CELL_VERTICAL_PADDING_PX = 24.4; // 14 + 10.4
const TABLE_ROW_HEIGHT_PX = Math.ceil(
  BODY_LINE_HEIGHT_PX + TABLE_CELL_VERTICAL_PADDING_PX,
);
// Header row uses 8+10 padding and two 1px rules.
const TABLE_HEADER_HEIGHT_PX = Math.ceil(BODY_LINE_HEIGHT_PX + 18 + 2);
const REVERSE_VAT_NOTICE_HEIGHT_PX = Math.ceil(BODY_LINE_HEIGHT_PX + 12);

// Header block: 14mm page margin, the top band (logo | title + recipient |
// meta), then the detail rows and the gap down to the table rule.
const HEADER_PAGE_TOP_PADDING_PX = 14 * MM_TO_PX;
const invoiceHeaderHeightPx = (detailsRows: number) =>
  Math.ceil(
    HEADER_PAGE_TOP_PADDING_PX +
      HEADER_DETAILS_TOP_PX +
      detailsRows * ROW_LINE_PX +
      HEADER_DETAILS_BOTTOM_PX,
  );

const invoiceBodyHeightPx = (data: InvoicePdfData) =>
  Math.max(
    TABLE_ROW_HEIGHT_PX,
    A4_PAGE_HEIGHT_PX -
      invoiceHeaderHeightPx(detailRowCount(data)) -
      FOOTER_BOX_PX,
  );

function calculateSummaryHeightPx(
  data: InvoicePdfData,
  isReverseVAT: boolean,
): number {
  // Note line (optional) + body. The body is the totals band (~65px) + VAT/bank
  // lines (~47px) stacked, sitting beside the payment QR (96px + caption) when
  // present — so the body height is the taller of the two.
  const noteLines = (isReverseVAT ? 1 : 0) + (data.rotEnabled ? 1 : 0);
  const noteHeight = noteLines ? noteLines * BODY_LINE_HEIGHT_PX + 8 : 0;
  const totalsBand = 65;
  // Two lines per VAT rate (amount, then the base) in the narrow column.
  const rates = isReverseVAT
    ? 1
    : Math.max(1, groupVatByRate(data.items || []).length);
  const vatLine = 9 + rates * 2 * 19;
  const qrHeight = data.qrDataUrl ? 96 + 16 : 0;
  const bodyHeight = Math.max(totalsBand + vatLine, qrHeight);
  return Math.ceil(noteHeight + bodyHeight + 8);
}

function calculateReservedTableHeightPx(
  data: InvoicePdfData,
  showSummary: boolean,
  isReverseVAT: boolean,
): number {
  return (
    TABLE_HEADER_HEIGHT_PX +
    (showSummary && isReverseVAT ? REVERSE_VAT_NOTICE_HEIGHT_PX : 0) +
    (showSummary ? calculateSummaryHeightPx(data, isReverseVAT) : 0)
  );
}

function calculateItemsCapacity(
  data: InvoicePdfData,
  showSummary: boolean,
  isReverseVAT: boolean,
): number {
  const reservedHeight = calculateReservedTableHeightPx(
    data,
    showSummary,
    isReverseVAT,
  );
  return Math.floor(
    Math.max(0, invoiceBodyHeightPx(data) - reservedHeight) /
      TABLE_ROW_HEIGHT_PX,
  );
}

function paginateInvoiceItemsByCount(data: InvoicePdfData): Array<{
  items: InvoicePdfItem[];
  showSummary: boolean;
}> {
  const items = data.items || [];
  const isReverseVAT = data.reverseVAT === "true";
  const fullPageCapacity = Math.max(
    1,
    calculateItemsCapacity(data, false, isReverseVAT),
  );
  const lastPageCapacity = Math.max(
    1,
    calculateItemsCapacity(data, true, isReverseVAT),
  );

  if (items.length === 0) {
    return [{ items: [], showSummary: true }];
  }

  const pages: Array<{ items: InvoicePdfItem[]; showSummary: boolean }> = [];
  let start = 0;
  let remaining = items.length;

  while (remaining > 0) {
    if (remaining <= lastPageCapacity) {
      pages.push({
        items: items.slice(start),
        showSummary: true,
      });
      break;
    }

    pages.push({
      items: items.slice(start, start + fullPageCapacity),
      showSummary: false,
    });
    start += fullPageCapacity;
    remaining -= fullPageCapacity;
  }

  if (!pages.some((page) => page.showSummary)) {
    pages.push({ items: [], showSummary: true });
  }

  return pages;
}

// Line table, then (last page) the totals band pinned above the footer.
function buildLinesTable(
  data: InvoicePdfData,
  items: InvoicePdfItem[],
  showSummary: boolean,
  isReverseVAT: boolean,
): string {
  const summary = showSummary
    ? `<div class="invoice-summary-pin">${buildSummaryBand(data, isReverseVAT)}</div>`
    : "";
  return `${buildLinesTableHtml(localeFor(data), items)}${summary}`;
}

function buildInvoicePdfPage(
  data: InvoicePdfData,
  logoDataUrl: string,
  items: InvoicePdfItem[],
  opts: { showSummary: boolean; pageIndex: number; pageCount: number },
): string {
  const isReverseVAT = data.reverseVAT === "true";

  return `
    <section class="invoice-page">
      <div class="invoice-page__header">${buildHeader(data, logoDataUrl, opts.pageIndex, opts.pageCount)}</div>
      <div class="invoice-page__body">${buildLinesTable(data, items, opts.showSummary, isReverseVAT)}</div>
      <div class="invoice-page__footer">${localeFor(data).no ? buildNoFooter(data.companyFooter) : buildFooter(data.companyFooter)}</div>
    </section>
  `;
}

export function buildInvoicePdfHtmlPuppeteer(
  data: InvoicePdfData,
  logoDataUrl = "",
): string {
  // Swedish-only features never reach a Norwegian invoice: no ROT/RUT note and
  // no «omvänd skattskyldighet» (NO reverse charge is not supported).
  if (isNorway(data.country)) {
    data = {
      ...data,
      reverseVAT: "false",
      rotEnabled: false,
      qrDataUrl: undefined,
    };
  }
  // Text-only rows always render under the priced rows, regardless of the order
  // they were entered in (stable partition: priced first, then text).
  const items = data.items || [];
  if (items.some((it) => it.isText)) {
    const ordered = [
      ...items.filter((it) => !it.isText),
      ...items.filter((it) => it.isText),
    ];
    data = { ...data, items: ordered };
  }
  const pages = paginateInvoiceItemsByCount(data);
  const pageCount = pages.length;
  const pagesHtml = pages
    .map((page, pageIndex) =>
      buildInvoicePdfPage(data, logoDataUrl, page.items, {
        showSummary: page.showSummary,
        pageIndex,
        pageCount,
      }),
    )
    .join("");

  return `<!DOCTYPE html>
<html lang="${localeFor(data).lang}">
<head>
  <meta charset="utf-8" />
  <title>${data.creditOfNumber && localeFor(data).no ? "Kreditnota" : "Faktura"} ${text(data.invoiceNumber)}</title>
  <style>${DOCUMENT_PDF_CSS}</style>
</head>
<body>
  <main class="invoice-document">${pagesHtml}</main>
</body>
</html>`;
}
