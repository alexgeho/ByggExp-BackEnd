import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from "@nestjs/common";
import { imageToJpeg } from "../common/anthropic.client";
import { PDFDocument } from "pdf-lib";

export type ScannedDocument = {
  supplierName: string;
  supplierOrgNumber: string;
  invoiceNumber: string;
  date: string; // YYYY-MM-DD
  dueDate: string; // YYYY-MM-DD
  amountExclVat: number;
  vat: number;
  total: number;
  currency: string; // ISO code as printed on the document (SEK, EUR, NOK, …)
  category: string;
  ocr: string; // OCR/payment reference (OCR-referens) used to pay the invoice
  bankgiro: string; // supplier bankgiro number, digits/dashes as printed
  plusgiro: string; // supplier plusgiro number, if bankgiro is absent
  iban: string; // IBAN for foreign/SEPA payments, no spaces
  bic: string; // BIC/SWIFT for foreign/SEPA payments
  vatExempt: boolean; // true for momsfria purchases (insurance, bank fees, …)
  suggestedKind: "expense" | "supplier_invoice";
  raw?: string;
};

export type ScannedCertificate = {
  name: string;
  number: string;
  issuer: string;
  issuedAt: string; // YYYY-MM-DD
  expiresAt: string; // YYYY-MM-DD
};

// Only the first pages of a PDF are sent to the model: supplier, amounts, VAT,
// due date and OCR are always at the start, and every page is billed. The
// stored file itself is never cut.
export const MAX_SCAN_PDF_PAGES = 5;

// Extracts structured fields from a photographed/scanned receipt or supplier
// invoice using Claude vision. Gated on ANTHROPIC_API_KEY — when unset the
// feature simply reports itself disabled and the UI hides the scan button.
@Injectable()
export class ScanningService {
  private readonly logger = new Logger(ScanningService.name);
  private readonly apiKey = process.env.ANTHROPIC_API_KEY || "";
  private readonly model = process.env.SCAN_MODEL || "claude-haiku-5-5";
  private readonly apiUrl = "https://api.anthropic.com/v1/messages";

  get enabled(): boolean {
    return Boolean(this.apiKey);
  }

  private readonly prompt = `You are a bookkeeping assistant for a Swedish construction company. The attached file is a receipt (kvitto) or a supplier invoice (leverantörsfaktura), often in Swedish.

Extract the fields and return ONLY a JSON object (no prose, no code fences) with exactly these keys:
{
  "supplierName": string,            // the seller/vendor company name
  "supplierOrgNumber": string,       // Swedish org.nr like "556000-0000". If the supplier is foreign, use its company registration number or VAT number as printed (e.g. "HU32360042", "13-09-229138"), else ""
  "invoiceNumber": string,           // invoice/receipt number if present, else ""
  "date": string,                    // purchase/invoice date as YYYY-MM-DD, else ""
  "dueDate": string,                 // PAYMENT due date as YYYY-MM-DD — the date the money must be paid/received (see rules), else ""
  "amountExclVat": number,           // net amount excluding VAT (exkl. moms)
  "vat": number,                     // VAT amount (moms)
  "total": number,                   // grand total incl. VAT (att betala)
  "currency": string,                // the ISO currency code actually printed on the document — "SEK", "EUR", "NOK", "USD", "DKK", … Do NOT assume SEK; read it from the amounts/totals (kr/SEK, €/EUR, etc.)
  "category": string,                // short expense category in Swedish, e.g. "Material", "Drivmedel", "Verktyg", "Underentreprenör"
  "ocr": string,                     // OCR reference (OCR-referens / OCR-nummer) — the long payment reference number, digits only, else ""
  "bankgiro": string,                // supplier bankgiro number as printed (e.g. "123-4567"), else ""
  "plusgiro": string,                // supplier plusgiro number as printed (e.g. "12 34 56-7"), else ""
  "iban": string,                    // IBAN for a foreign/SEPA bank transfer, letters+digits, no spaces (e.g. "FI6379600103710595"), else ""
  "bic": string,                     // BIC/SWIFT code for the beneficiary bank (e.g. "NARYFIH2"), else ""
  "vatExempt": boolean,              // true if this purchase carries no VAT (see rules)
  "suggestedKind": string            // "supplier_invoice" if it is a formal invoice with an invoice number/due date, otherwise "expense"
}

Rules:
- Amounts are plain numbers with a dot decimal separator, no currency symbol or spaces (e.g. 1234.50). Read the currency from the document itself — foreign supplier invoices are often in EUR; never silently treat them as SEK.
- For a foreign supplier that pays via IBAN/BIC (no Swedish bankgiro/plusgiro), fill "iban" and "bic" and leave "bankgiro"/"plusgiro" as "". Strip spaces from the IBAN.
- VAT-EXEMPT purchases carry NO VAT: insurance (försäkring), bank/interest fees (ränta, bankavgift), rent of premises without moms, and other momsfria items. For these set "vatExempt": true, "vat": 0 and "amountExclVat" equal to the total — do NOT invent a 25% VAT. An insurance document (e.g. "Dina Försäkringar", "trafikförsäkring", "försäkringspremie", "påminnelse" for a premium) is ALWAYS vatExempt.
- Otherwise "vatExempt": false. If the document shows a VAT/moms line, use those exact figures. Only if VAT is explicitly 25% and just the total is given, compute: vat = total - total/1.25, amountExclVat = total - vat.
- dueDate is the date the PAYMENT must be made/received — look for "Förfallodatum", "Betalas senast", "Oss tillhanda senast", "Sista betalningsdag", "Att betala senast", "Betalningsdatum" or "Förfallodag" (often on the giro/payment slip). Do NOT use an insurance/subscription period end, "Huvudförfallodag", "Förnyelsedag", renewal date or the period "avser" range — those are not the payment deadline.
- The OCR reference is the payment reference near "OCR", "Betalningsreferens" or the giro payment slip — return digits only (strip spaces), never the invoice number unless it is explicitly the OCR.
- Keep bankgiro/plusgiro exactly as printed including the dash.
- If a value is missing, use "" for strings and 0 for numbers.
- Never invent an org number, invoice number, OCR or giro number.`;

  private buildSourceBlock(buffer: Buffer, mimetype: string) {
    const data = buffer.toString("base64");
    if (mimetype === "application/pdf") {
      return {
        type: "document",
        source: { type: "base64", media_type: "application/pdf", data },
      };
    }
    const media_type = [
      "image/png",
      "image/jpeg",
      "image/gif",
      "image/webp",
    ].includes(mimetype)
      ? mimetype
      : "image/jpeg";
    return { type: "image", source: { type: "base64", media_type, data } };
  }

  private parseJson(text: string): Partial<ScannedDocument> {
    const cleaned = text
      .replace(/```json/gi, "")
      .replace(/```/g, "")
      .trim();
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start === -1 || end === -1) {
      throw new Error("No JSON object in model response");
    }
    const body = cleaned.slice(start, end + 1);
    try {
      return JSON.parse(body);
    } catch {
      // The model sometimes copies the prompt's "// …" notes into its reply or
      // leaves a trailing comma (owner 23.12, Bolagsverket letter) — drop both
      // (outside strings) and parse again.
      const clean = this.stripJsonNoise(cleaned.slice(start));
      return JSON.parse(clean.slice(0, this.objectEnd(clean) + 1));
    }
  }

  // Index of the "}" closing the object that starts at 0 (strings respected),
  // so prose after the JSON — even with braces in it — is ignored.
  private objectEnd(text: string): number {
    let depth = 0;
    let inString = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (inString) {
        if (c === "\\") i++;
        else if (c === '"') inString = false;
      } else if (c === '"') inString = true;
      else if (c === "{") depth++;
      else if (c === "}" && --depth === 0) return i;
    }
    return text.length - 1;
  }

  private stripJsonNoise(text: string): string {
    let out = "";
    let inString = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (inString) {
        out += c;
        if (c === "\\") {
          out += text[i + 1] ?? "";
          i++;
        } else if (c === '"') {
          inString = false;
        }
        continue;
      }
      if (c === '"') {
        inString = true;
        out += c;
      } else if (c === "/" && text[i + 1] === "/") {
        while (i < text.length && text[i] !== "\n") i++;
        out += "\n";
      } else if (c === "/" && text[i + 1] === "*") {
        const close = text.indexOf("*/", i + 2);
        i = close === -1 ? text.length : close + 1;
      } else {
        out += c;
      }
    }
    return out.replace(/,(\s*[}\]])/g, "$1");
  }

  // Keeps the provider's own reason (bad key, no credits, unknown model) so a
  // failed scan can be diagnosed from the UI/network tab without server logs.
  private failure(status: number, body: string): string {
    let reason = "";
    try {
      reason = JSON.parse(body)?.error?.message || "";
    } catch {
      reason = "";
    }
    return `Scanning service failed (${status}${reason ? `: ${reason}` : ""})`;
  }

  private num(v: unknown): number {
    const n =
      typeof v === "number" ? v : parseFloat(String(v ?? "").replace(",", "."));
    return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
  }
  private str(v: unknown): string {
    return v == null ? "" : String(v).trim();
  }

  // iPhone photos arrive as HEIC, which the vision API can't read — transcode
  // to JPEG first. Detected by mime type or the ISO-BMFF "ftyp" brand.
  private hasHeicSignature(buffer: Buffer): boolean {
    if (buffer.length < 12) return false;
    if (buffer.toString("ascii", 4, 8) !== "ftyp") return false;
    const brand = buffer.toString("ascii", 8, 12).toLowerCase();
    return (
      brand.startsWith("hei") ||
      brand.startsWith("mif") ||
      brand.startsWith("msf") ||
      brand === "hevc"
    );
  }

  // Phone photos (incl. HEIC) are often 10–20 MB, over the vision API's 10 MB
  // image limit ("image exceeds 10 MB maximum", owner 23.12). Every image is
  // re-encoded as JPEG with the long side capped — the model downsizes to this
  // anyway, so nothing readable is lost. PDFs are left untouched.
  private async normalizeImage(
    buffer: Buffer,
    mimetype: string,
  ): Promise<{ buffer: Buffer; mimetype: string }> {
    const isHeic =
      /heic|heif/i.test(mimetype || "") || this.hasHeicSignature(buffer);
    if (mimetype === "application/pdf" && !isHeic) return { buffer, mimetype };
    try {
      const jpeg = await imageToJpeg(
        buffer,
        isHeic ? "image/heic" : mimetype,
        2000,
        85,
      );
      return { buffer: jpeg, mimetype: "image/jpeg" };
    } catch (error) {
      this.logger.warn(
        `Image normalisation failed; sending original: ${(error as Error)?.message || error}`,
      );
      return { buffer, mimetype };
    }
  }

  // Returns a copy of the PDF holding only its first MAX_SCAN_PDF_PAGES pages.
  // Anything unreadable (encrypted, damaged) is sent as-is.
  async firstPdfPages(
    buffer: Buffer,
    maxPages = MAX_SCAN_PDF_PAGES,
  ): Promise<Buffer> {
    try {
      const src = await PDFDocument.load(buffer, { ignoreEncryption: true });
      const count = src.getPageCount();
      if (count <= maxPages) return buffer;
      const out = await PDFDocument.create();
      const pages = await out.copyPages(
        src,
        Array.from({ length: maxPages }, (_, i) => i),
      );
      pages.forEach((page) => out.addPage(page));
      this.logger.log(`PDF has ${count} pages; scanning the first ${maxPages}`);
      return Buffer.from(await out.save());
    } catch (error) {
      this.logger.warn(
        `Could not trim PDF, scanning it whole: ${(error as Error)?.message || error}`,
      );
      return buffer;
    }
  }

  async extract(buffer: Buffer, mimetype: string): Promise<ScannedDocument> {
    if (!this.enabled) {
      throw new ServiceUnavailableException(
        "Document scanning is not configured (missing ANTHROPIC_API_KEY)",
      );
    }

    ({ buffer, mimetype } = await this.normalizeImage(buffer, mimetype));
    if (mimetype === "application/pdf") {
      buffer = await this.firstPdfPages(buffer);
    }

    const res = await fetch(this.apiUrl, {
      method: "POST",
      headers: {
        "x-api-key": this.apiKey,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: this.model,
        max_tokens: 4096,
        messages: [
          {
            role: "user",
            content: [
              this.buildSourceBlock(buffer, mimetype),
              { type: "text", text: this.prompt },
            ],
          },
        ],
      }),
    });

    if (!res.ok) {
      const body = await res.text();
      this.logger.error(`Anthropic responded ${res.status}: ${body}`);
      throw new ServiceUnavailableException(this.failure(res.status, body));
    }

    const data = (await res.json()) as {
      content?: { type: string; text?: string }[];
      stop_reason?: string;
    };
    const text = (data.content || [])
      .filter((b) => b.type === "text")
      .map((b) => b.text || "")
      .join("");

    let parsed: Partial<ScannedDocument>;
    try {
      parsed = this.parseJson(text);
    } catch (error) {
      this.logger.error(
        `Failed to parse model output: ${(error as Error)?.message} — reply: ${text.slice(0, 1500)}`,
      );
      // Why it failed is shown in the bulk-scan list (owner 23.12): the stop
      // reason and the start of the reply say whether it was cut off, refused
      // or answered in prose.
      const snippet = text.replace(/\s+/g, " ").trim().slice(0, 160);
      throw new ServiceUnavailableException(
        `Could not read the document — please enter the details manually (${data.stop_reason || "?"}${snippet ? `: ${snippet}` : ", empty reply"})`,
      );
    }

    const total = this.num(parsed.total);
    let vat = this.num(parsed.vat);
    let amountExclVat = this.num(parsed.amountExclVat);
    const vatExempt = parsed.vatExempt === true;
    if (vatExempt) {
      // Momsfria purchases (insurance, bank fees, …): the total IS the net, no VAT.
      vat = 0;
      amountExclVat = total;
    } else if (total && !amountExclVat && !vat) {
      // Backfill missing pieces from a 25% assumption when only the total is read.
      vat = Math.round((total - total / 1.25) * 100) / 100;
      amountExclVat = Math.round((total - vat) * 100) / 100;
    }

    const kind =
      parsed.suggestedKind === "supplier_invoice"
        ? "supplier_invoice"
        : "expense";

    return {
      supplierName: this.str(parsed.supplierName),
      supplierOrgNumber: this.str(parsed.supplierOrgNumber),
      invoiceNumber: this.str(parsed.invoiceNumber),
      date: this.str(parsed.date),
      dueDate: this.str(parsed.dueDate),
      amountExclVat,
      vat,
      total,
      currency: (this.str(parsed.currency) || "SEK").toUpperCase(),
      category: this.str(parsed.category),
      ocr: this.str(parsed.ocr),
      bankgiro: this.str(parsed.bankgiro),
      plusgiro: this.str(parsed.plusgiro),
      iban: this.str(parsed.iban).replace(/\s+/g, "").toUpperCase(),
      bic: this.str(parsed.bic).replace(/\s+/g, "").toUpperCase(),
      vatExempt,
      suggestedKind: kind,
    };
  }

  private readonly certificatePrompt = `You are an assistant for a Swedish construction company. The attached file is a photo or scan of an employee certificate / licence (certifikat / behörighet) — e.g. "Heta arbeten", "ID06", "Säkra lyft", "Ställningsbyggnad" — usually in Swedish.

Extract the fields and return ONLY a JSON object (no prose, no code fences) with exactly these keys:
{
  "name": string,       // the certificate/licence name, e.g. "Heta arbeten"
  "number": string,     // certificate/licence number if present, else ""
  "issuer": string,     // issuing body/organisation if present, else ""
  "issuedAt": string,   // issue date as YYYY-MM-DD, else ""
  "expiresAt": string   // expiry / valid-until date (giltig t.o.m.) as YYYY-MM-DD, else ""
}

Rules:
- Dates must be YYYY-MM-DD. If only a validity period is shown, use its end date for expiresAt.
- If a value is missing or unreadable, use "".
- Never invent a number or a date.`;

  // Extracts certificate fields from a photographed certificate/licence, reusing
  // the same Claude-vision pipeline as receipts. Gated on ANTHROPIC_API_KEY.
  async extractCertificate(
    buffer: Buffer,
    mimetype: string,
  ): Promise<ScannedCertificate> {
    if (!this.enabled) {
      throw new ServiceUnavailableException(
        "Document scanning is not configured (missing ANTHROPIC_API_KEY)",
      );
    }

    ({ buffer, mimetype } = await this.normalizeImage(buffer, mimetype));

    const res = await fetch(this.apiUrl, {
      method: "POST",
      headers: {
        "x-api-key": this.apiKey,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: this.model,
        max_tokens: 512,
        messages: [
          {
            role: "user",
            content: [
              this.buildSourceBlock(buffer, mimetype),
              { type: "text", text: this.certificatePrompt },
            ],
          },
        ],
      }),
    });

    if (!res.ok) {
      const body = await res.text();
      this.logger.error(`Anthropic responded ${res.status}: ${body}`);
      throw new ServiceUnavailableException(this.failure(res.status, body));
    }

    const data = (await res.json()) as {
      content?: { type: string; text?: string }[];
    };
    const text = (data.content || [])
      .filter((b) => b.type === "text")
      .map((b) => b.text || "")
      .join("");

    let parsed: Partial<ScannedCertificate>;
    try {
      parsed = this.parseJson(text) as unknown as Partial<ScannedCertificate>;
    } catch (error) {
      this.logger.error(
        "Failed to parse certificate model output",
        error as Error,
      );
      throw new ServiceUnavailableException(
        "Could not read the certificate — please enter the details manually",
      );
    }

    return {
      name: this.str(parsed.name),
      number: this.str(parsed.number),
      issuer: this.str(parsed.issuer),
      issuedAt: this.str(parsed.issuedAt),
      expiresAt: this.str(parsed.expiresAt),
    };
  }
}
