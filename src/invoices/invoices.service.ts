import { newDelivery } from "../mail/email-delivery";
import { companyReplyTo } from "../mail/company-reply-to";
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { Cron, CronExpression } from "@nestjs/schedule";
import { existsSync } from "fs";
import { readFile } from "fs/promises";
import { Model } from "mongoose";
import path from "path";
import { Company, CompanyDocument } from "../company/schemas/company.schema";
import { MailService } from "../mail/mail.service";
import { UserRole } from "../users/schemas/user.schema";
import { CreateInvoiceDto, InvoiceItemDto } from "./dto/create-invoice.dto";
import { UpdateInvoiceDto } from "./dto/update-invoice.dto";
import { generateOCR } from "./generate-ocr";
import {
  DEFAULT_KID_MODE,
  generateKid,
  isNorway,
  vatRatesForCountry,
} from "./norway";
import {
  calculateInvoiceTotals,
  deriveInvoiceSettlement,
} from "./invoice-math";

const round2 = (value: number) => Math.round((Number(value) || 0) * 100) / 100;
import {
  computeReminder,
  DEFAULT_REFERENCE_RATE_PERCENT,
  DEFAULT_REMINDER_FEE_SEK,
  ReminderResult,
} from "./reminder-math";
import {
  Invoice,
  InvoiceDocument,
  InvoiceStatus,
} from "./schemas/invoice.schema";
import { launchForInvoicePdf } from "./puppeteer-launch";
import { buildInvoiceQrDataUrl } from "./invoice-qr";
import {
  buildInvoicePdfHtmlPuppeteer,
  InvoicePdfData,
} from "./templates/invoice-pdf.template";
import { embedPdfFonts } from "../common/pdf/document-pdf";
import { reserveOutgoingEmail } from "../mail/outgoing-mail-quota";

type AuthUser = {
  role: UserRole;
  companyId?: string | null;
  userId?: string;
};

type InvoiceTotals = {
  subtotal: number;
  vat: number;
  total: number;
};

@Injectable()
export class InvoicesService {
  private readonly logger = new Logger(InvoicesService.name);

  constructor(
    @InjectModel(Invoice.name) private invoiceModel: Model<InvoiceDocument>,
    @InjectModel(Company.name) private companyModel: Model<CompanyDocument>,
    private readonly mailService: MailService,
  ) {}

  // Flip "sent" invoices to "overdue" once their due date has passed. dueDate is
  // stored as a plain YYYY-MM-DD string, so a lexicographic `$lt` against today
  // is a correct date comparison. `$gt: ''` skips invoices with no due date.
  @Cron(CronExpression.EVERY_HOUR)
  async markOverdueInvoices(): Promise<void> {
    const today = new Date().toISOString().slice(0, 10);
    const result = await this.invoiceModel.updateMany(
      { status: InvoiceStatus.Sent, dueDate: { $gt: "", $lt: today } },
      { $set: { status: InvoiceStatus.Overdue } },
    );
    if (result.modifiedCount) {
      this.logger.log(`Marked ${result.modifiedCount} invoice(s) overdue`);
    }
  }

  async sendByEmail(
    id: string,
    user: AuthUser,
    email?: string,
    message?: string,
  ): Promise<{ sent: boolean; to: string }> {
    const invoice = await this.findOne(id, user);
    const to = (email || invoice.email || "").trim();
    if (!to) {
      throw new BadRequestException(
        "No recipient email — set the customer email or provide one",
      );
    }
    const pdf = await this.buildInvoicePdf(id, user);
    await reserveOutgoingEmail(this.companyModel, String(invoice.companyId));
    const country = await this.countryOf(invoice);
    const result = await this.mailService.sendInvoiceEmail(to, {
      invoiceNumber: invoice.invoiceNumber,
      senderName: invoice.companyFooter?.name,
      dueDate: invoice.dueDate,
      message,
      pdf,
      replyTo: await companyReplyTo(
        this.companyModel,
        String(invoice.companyId),
      ),
      ...(isNorway(country) ? { lang: "nb" as const } : {}),
    });

    const delivery = newDelivery("invoice", result);
    if (delivery) invoice.emailDelivery = delivery;
    // Emailing a draft moves it to "sent" (a paid invoice stays paid).
    if (result.sent && invoice.status === InvoiceStatus.Draft) {
      invoice.status = InvoiceStatus.Sent;
      invoice.sentAt = new Date();
    }
    if (delivery || invoice.isModified("status")) await invoice.save();

    return result;
  }

  // Send a betalningspåminnelse for an overdue invoice: accrues dröjsmålsränta
  // (referensränta + 8%) + a påminnelseavgift, emails the customer in Swedish,
  // and records the reminder on the invoice. The reference rate and fee are
  // env-configurable (they change twice a year / by agreement).
  async sendReminder(
    id: string,
    user: AuthUser,
    body: { email?: string; message?: string; fee?: number } = {},
  ): Promise<{
    sent: boolean;
    to: string;
    reminder: ReminderResult;
    reminderCount: number;
  }> {
    const invoice = await this.findOne(id, user);
    // Betalningspåminnelse follows Swedish rules (räntelagen, påminnelseavgift)
    // and Swedish text — not offered for Norwegian companies.
    if (isNorway(await this.countryOf(invoice))) {
      throw new BadRequestException(
        "Payment reminders are not available for Norwegian companies",
      );
    }
    const to = (body.email || invoice.email || "").trim();
    if (!to) {
      throw new BadRequestException(
        "No recipient email — set the customer email or provide one",
      );
    }

    const principal = invoice.roundedTotal || invoice.total || 0;
    const referenceRatePercent = Number(
      process.env.REFERENCE_RATE_PERCENT ?? DEFAULT_REFERENCE_RATE_PERCENT,
    );
    const feeSek =
      body.fee != null
        ? Number(body.fee)
        : Number(process.env.REMINDER_FEE_SEK ?? DEFAULT_REMINDER_FEE_SEK);

    const reminder = computeReminder({
      principal,
      dueDate: invoice.dueDate,
      referenceRatePercent,
      feeSek,
    });

    let pdf: Buffer | undefined;
    try {
      pdf = await this.buildInvoicePdf(id, user);
    } catch (error) {
      this.logger.warn(
        `Reminder PDF build failed for invoice ${id}: ${(error as Error)?.message}`,
      );
    }

    await reserveOutgoingEmail(this.companyModel, String(invoice.companyId));
    const result = await this.mailService.sendReminderEmail(to, {
      invoiceNumber: invoice.invoiceNumber,
      senderName: invoice.companyFooter?.name,
      dueDate: invoice.dueDate,
      daysOverdue: reminder.daysOverdue,
      principal: reminder.principal,
      interest: reminder.interest,
      interestRatePercent: reminder.interestRatePercent,
      fee: reminder.fee,
      newTotal: reminder.newTotal,
      ocr: invoice.ocr,
      bankgiro: invoice.companyFooter?.bankgiro,
      plusgiro: invoice.companyFooter?.plusgiro,
      message: body.message,
      pdf,
      replyTo: await companyReplyTo(
        this.companyModel,
        String(invoice.companyId),
      ),
    });

    const delivery = newDelivery("reminder", result);
    if (delivery) invoice.emailDelivery = delivery;
    invoice.lastReminderAt = new Date();
    invoice.reminderCount = (invoice.reminderCount || 0) + 1;
    await invoice.save();

    return { ...result, reminder, reminderCount: invoice.reminderCount };
  }

  async setStatus(
    id: string,
    user: AuthUser,
    status: InvoiceStatus,
  ): Promise<InvoiceDocument> {
    const invoice = await this.findOne(id, user);
    invoice.status = status;
    if (status === InvoiceStatus.Sent) {
      invoice.sentAt = invoice.sentAt || new Date();
    } else if (status === InvoiceStatus.Paid) {
      invoice.paidAt = invoice.paidAt || new Date();
    } else if (status === InvoiceStatus.Draft) {
      invoice.sentAt = null;
      invoice.paidAt = null;
    }
    await invoice.save();
    return invoice;
  }

  // ROT-avdrag + öresavrundning; the pure math lives in ./invoice-math.
  // How much of this invoice is already covered by earlier credit notes, in
  // subtotal (excl. VAT) terms. Two half credits must not add up to more than
  // the invoice.
  private async creditedSubtotal(
    source: InvoiceDocument,
    user: AuthUser,
  ): Promise<number> {
    const existing = await this.invoiceModel
      .find({
        companyId: source.companyId,
        creditOfId: String((source as InvoiceDocument)._id),
      })
      .select("subtotal")
      .lean()
      .exec();
    return round2(
      existing.reduce(
        (sum, note) => sum + Math.abs(Number(note.subtotal) || 0),
        0,
      ),
    );
  }

  private deriveSettlement(
    total: number,
    dto: {
      rotEnabled?: boolean;
      rotLaborAmount?: number;
      deductionType?: string;
      exact?: boolean;
    },
  ): { rotDeduction: number; rounding: number; roundedTotal: number } {
    return deriveInvoiceSettlement(total, dto);
  }

  // Seller country of an invoice: the snapshot on the document, else the
  // company's current country (documents made before the snapshot existed).
  private async countryOf(invoice: {
    country?: string;
    companyId: string;
  }): Promise<string> {
    if (invoice.country) return invoice.country;
    const company = await this.companyModel
      .findById(invoice.companyId)
      .select("country")
      .lean()
      .exec();
    return company?.country || "SE";
  }

  // Norway: leveringssted — typed on the invoice, else the linked project's
  // address, else the buyer's address (bokføringsforskriften § 5-1-1 nr. 4).
  private async deliveryPlaceOf(invoice: Invoice): Promise<string> {
    if (invoice.deliveryPlace?.trim()) return invoice.deliveryPlace.trim();
    if (invoice.projectId) {
      try {
        const project = await this.invoiceModel.db
          .model("Project")
          .findById(invoice.projectId)
          .select("location")
          .lean<{ location?: string }>()
          .exec();
        if (project?.location?.trim()) return project.location.trim();
      } catch {
        // Unknown project / model — fall through to the buyer's address.
      }
    }
    return [invoice.address, invoice.postalCode]
      .map((part) => (part || "").trim())
      .filter(Boolean)
      .join(", ");
  }

  // Norway: only Norwegian MVA rates (25/15/12/0) are allowed on a document.
  private assertNoVatRates(items: InvoiceItemDto[] | undefined): void {
    const allowed = vatRatesForCountry("NO");
    const bad = (items || []).find(
      (it) =>
        !it?.isText &&
        it?.vatRate !== undefined &&
        it?.vatRate !== null &&
        !allowed.includes(Number(it.vatRate)),
    );
    if (bad) {
      throw new BadRequestException(
        `VAT rate ${bad.vatRate}% is not valid in Norway (use ${allowed.join(", ")})`,
      );
    }
  }

  // KID for a Norwegian invoice number, per the company's KID setting.
  private async kidFor(
    companyId: string,
    invoiceNumber: number,
  ): Promise<string> {
    const company = await this.companyModel
      .findById(companyId)
      .select("kidMode")
      .lean()
      .exec();
    return generateKid(invoiceNumber, company?.kidMode ?? DEFAULT_KID_MODE);
  }

  // Purchase invoices put on this customer invoice ("Fakturera"): stamp them
  // so they are never billed twice. SupplierInvoice is registered by its own
  // module on the same connection.
  private async markRebilled(
    companyId: string,
    ids: string[] | undefined,
    invoice: InvoiceDocument,
  ) {
    if (!ids?.length) return;
    await this.invoiceModel.db
      .model("SupplierInvoice")
      .updateMany(
        { _id: { $in: ids }, companyId, rebilledInvoiceId: null },
        {
          $set: {
            rebilledAt: new Date(),
            rebilledInvoiceId: String(invoice._id),
            rebilledInvoiceNumber: invoice.invoiceNumber,
          },
        },
      )
      .exec();
  }

  // ÄTA put on this customer invoice ("Skapa faktura" on the ÄTA tab): flip
  // the approved ones to "invoiced" now that the invoice exists, so cancelling
  // the invoice form leaves the ÄTA untouched. Ata is registered by its own
  // module on the same connection.
  private async markAtaInvoiced(
    companyId: string,
    ids: string[] | undefined,
    invoice: InvoiceDocument,
  ) {
    if (!ids?.length) return;
    await this.invoiceModel.db
      .model("Ata")
      .updateMany(
        {
          _id: { $in: ids },
          companyId,
          status: "approved",
          ...(invoice.projectId
            ? { projectId: String(invoice.projectId) }
            : {}),
        },
        {
          $set: {
            status: "invoiced",
            invoicedInvoiceId: String(invoice._id),
          },
        },
      )
      .exec();
  }

  async create(dto: CreateInvoiceDto, user: AuthUser): Promise<Invoice> {
    const companyId = this.resolveCompanyId(dto.companyId, user);
    const invoiceNumber = await this.getNextInvoiceNumber(companyId);
    // Snapshot the company logo onto the invoice so the PDF shows it (and stays
    // fixed even if the company later changes its logo).
    const company = await this.companyModel
      .findById(companyId)
      .select("logoUrl country currency kidMode")
      .lean()
      .exec();
    const logoUrl = dto.logoUrl ?? company?.logoUrl ?? null;
    const no = isNorway(company?.country);
    // Norway: Swedish-only features (ROT, omvänd byggmoms) never apply, VAT
    // rates are Norwegian and the amount is paid exactly (no rounding).
    if (no) {
      this.assertNoVatRates(dto.items);
      dto = { ...dto, reverseVAT: "false", rotEnabled: false };
    }
    const totals = this.calculateTotals(
      dto.items || [],
      dto.reverseVAT === "true",
    );
    const settlement = this.deriveSettlement(totals.total, {
      ...dto,
      exact: no,
    });
    const companyFooter = await this.resolveCompanyFooter(companyId, dto);
    const marketFields = {
      country: company?.country || "SE",
      // Norway always NOK (MVA must be stated in NOK).
      currency: no ? "NOK" : company?.currency || "SEK",
      ...(no
        ? {
            kid: generateKid(
              invoiceNumber,
              company?.kidMode ?? DEFAULT_KID_MODE,
            ),
          }
        : {}),
    };

    const invoice = new this.invoiceModel({
      ...dto,
      companyId,
      createdByUserId: user.userId,
      invoiceNumber,
      ocr: generateOCR(invoiceNumber),
      items: dto.items || [],
      subtotal: totals.subtotal,
      vat: totals.vat,
      total: totals.total,
      rotDeduction: settlement.rotDeduction,
      rounding: settlement.rounding,
      roundedTotal: settlement.roundedTotal,
      status: dto.status || InvoiceStatus.Draft,
      companyFooter,
      logoUrl,
      ...marketFields,
    });

    const saved = await invoice.save();
    await this.markRebilled(companyId, dto.supplierInvoiceIds, saved);
    // The invoice is saved — a failed ÄTA stamp must not make the request
    // look failed (a retry would create a duplicate invoice).
    try {
      await this.markAtaInvoiced(companyId, dto.ataIds, saved);
    } catch (err) {
      this.logger.error(
        `Invoice ${String(saved._id)} saved, but marking ÄTA invoiced failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    return saved;
  }

  async findAccessible(user: AuthUser): Promise<Invoice[]> {
    // Superadmin is scoped to its own company like any tenant admin — it must
    // never list another company's invoices.
    if (!user.companyId) {
      return [];
    }

    return this.invoiceModel
      .find({ companyId: user.companyId })
      .sort({ createdAt: -1 })
      .exec();
  }

  async findOne(id: string, user: AuthUser): Promise<InvoiceDocument> {
    const invoice = await this.invoiceModel.findById(id).exec();

    if (!invoice) {
      throw new NotFoundException(`Invoice with ID "${id}" not found`);
    }

    this.assertCanAccess(invoice, user);
    return invoice;
  }

  // A sent/paid invoice is a booked accounting record — its content is
  // immutable (Bokföringslagen). Only drafts may be edited or deleted, which
  // also keeps the invoice number series gap-free. Corrections go through a
  // credit note.
  private assertDraft(invoice: InvoiceDocument, action: string): void {
    if (invoice.status !== InvoiceStatus.Draft) {
      throw new BadRequestException(
        `A ${invoice.status} invoice cannot be ${action}. Issue a credit note instead.`,
      );
    }
  }

  async update(
    id: string,
    dto: UpdateInvoiceDto,
    user: AuthUser,
  ): Promise<InvoiceDocument> {
    const invoice = await this.findOne(id, user);
    this.assertDraft(invoice, "edited");
    const no = isNorway(await this.countryOf(invoice));
    if (no) {
      this.assertNoVatRates(dto.items);
      dto = { ...dto, reverseVAT: "false", rotEnabled: false };
    }
    const items = dto.items ?? invoice.items;
    const isReverseVAT = (dto.reverseVAT ?? invoice.reverseVAT) === "true";
    const totals = this.calculateTotals(items || [], isReverseVAT);
    const settlement = this.deriveSettlement(totals.total, {
      rotEnabled: dto.rotEnabled ?? invoice.rotEnabled,
      rotLaborAmount: dto.rotLaborAmount ?? invoice.rotLaborAmount,
      deductionType: dto.deductionType ?? invoice.deductionType,
      exact: no,
    });

    Object.assign(invoice, {
      ...dto,
      companyId: invoice.companyId,
      createdByUserId: invoice.createdByUserId,
      invoiceNumber: invoice.invoiceNumber,
      ocr: invoice.ocr,
      items,
      subtotal: totals.subtotal,
      vat: totals.vat,
      total: totals.total,
      rotDeduction: settlement.rotDeduction,
      rounding: settlement.rounding,
      roundedTotal: settlement.roundedTotal,
    });

    await invoice.save();
    return invoice;
  }

  async remove(id: string, user: AuthUser): Promise<Invoice> {
    const invoice = await this.findOne(id, user);
    this.assertDraft(invoice, "deleted");
    await this.invoiceModel.findByIdAndDelete(id).exec();
    return invoice;
  }

  async copy(id: string, user: AuthUser): Promise<Invoice> {
    const source = await this.findOne(id, user);
    const raw = (source as InvoiceDocument).toObject();
    const invoiceNumber = await this.getNextInvoiceNumber(source.companyId);
    const payload = { ...raw } as Record<string, unknown>;

    delete payload._id;
    delete payload.id;
    delete payload.createdAt;
    delete payload.updatedAt;
    delete payload.__v;

    const copy = new this.invoiceModel({
      ...payload,
      invoiceNumber,
      ocr: generateOCR(invoiceNumber),
      ...(isNorway(await this.countryOf(source)) && !source.creditOfNumber
        ? { kid: await this.kidFor(source.companyId, invoiceNumber) }
        : {}),
      status: InvoiceStatus.Draft,
      createdByUserId: user.userId,
    });

    return copy.save();
  }

  // A credit note (kreditfaktura) reverses a booked invoice with negated
  // amounts instead of editing/deleting it. It starts as a draft you can send.
  async createCreditNote(
    id: string,
    user: AuthUser,
    amountExclVat?: number,
  ): Promise<Invoice> {
    const source = await this.findOne(id, user);
    if (source.status === InvoiceStatus.Draft) {
      throw new BadRequestException(
        "A draft invoice can be edited directly — no credit note needed",
      );
    }
    if (source.creditOfNumber) {
      throw new BadRequestException("A credit note cannot itself be credited");
    }

    // A partial credit reverses part of the invoice: the customer keeps half
    // the delivery and gets the other half back. The rows are scaled by that
    // share so the credit note still shows what it credits, and the share can
    // never exceed what is left uncredited on the original.
    const sourceSubtotal = Number(source.subtotal) || 0;
    const alreadyCredited = await this.creditedSubtotal(source, user);
    const remaining = Math.max(0, Math.abs(sourceSubtotal) - alreadyCredited);
    const requested =
      typeof amountExclVat === "number" && Number.isFinite(amountExclVat)
        ? Math.abs(amountExclVat)
        : null;

    if (requested !== null && requested <= 0) {
      throw new BadRequestException("The credited amount must be above zero");
    }
    if (requested !== null && requested > remaining + 0.005) {
      throw new BadRequestException(
        `Only ${round2(remaining)} remains uncredited on invoice ${source.invoiceNumber}`,
      );
    }

    const share =
      requested === null || sourceSubtotal === 0
        ? 1
        : requested / Math.abs(sourceSubtotal);

    const raw = (source as InvoiceDocument).toObject() as Record<
      string,
      unknown
    >;
    const invoiceNumber = await this.getNextInvoiceNumber(source.companyId);
    const neg = (n: unknown) => -(Number(n) || 0);

    ["_id", "id", "createdAt", "updatedAt", "__v", "sentAt", "paidAt"].forEach(
      (k) => delete raw[k],
    );

    // Everything is negated (it reverses the original). ROT settlement is
    // recomputed from the negated total + negated labour so the deduction,
    // rounding and "Att betala" all carry the right sign consistently.
    const negTotal = neg(source.total) * share;
    const rotLaborAmount = neg(source.rotLaborAmount) * share;
    const no = isNorway(await this.countryOf(source));
    const settlement = this.deriveSettlement(negTotal, {
      rotEnabled: source.rotEnabled,
      rotLaborAmount,
      deductionType: source.deductionType,
      exact: no,
    });

    const creditNote = new this.invoiceModel({
      ...raw,
      invoiceNumber,
      ocr: generateOCR(invoiceNumber),
      // A credit note is never paid with a KID.
      ...(no ? { kid: "" } : {}),
      status: InvoiceStatus.Draft,
      createdByUserId: user.userId,
      creditOfId: String(source._id),
      creditOfNumber: source.invoiceNumber,
      date: new Date().toISOString().slice(0, 10),
      items: (source.items || []).map((it) => ({
        ...(it as Record<string, unknown>),
        quantity: round2(neg((it as { quantity?: number }).quantity) * share),
      })),
      subtotal: round2(neg(source.subtotal) * share),
      vat: round2(neg(source.vat) * share),
      total: round2(negTotal),
      rotLaborAmount,
      rotDeduction: settlement.rotDeduction,
      rounding: settlement.rounding,
      roundedTotal: settlement.roundedTotal,
    });

    return creditNote.save();
  }

  async getNextInvoiceNumber(companyId: string): Promise<number> {
    const latest = await this.invoiceModel
      .findOne({ companyId })
      .sort({ invoiceNumber: -1 })
      .select("invoiceNumber")
      .lean()
      .exec();

    const last = latest?.invoiceNumber;
    return typeof last === "number" && !Number.isNaN(last) ? last + 1 : 1;
  }

  async getNextInvoiceNumberForUser(
    user: AuthUser,
    companyId?: string,
  ): Promise<{ invoiceNumber: number; ocr: string }> {
    const resolvedCompanyId = this.resolveCompanyId(companyId, user);
    const invoiceNumber = await this.getNextInvoiceNumber(resolvedCompanyId);

    return {
      invoiceNumber,
      ocr: generateOCR(invoiceNumber),
    };
  }

  async buildInvoiceHtml(id: string, user: AuthUser): Promise<string> {
    const invoice = await this.findOne(id, user);
    const data = this.toPdfData(invoice);
    const country = await this.countryOf(invoice);
    const no = isNorway(country);
    if (no) {
      data.country = "NO";
      data.currency = "NOK";
      // A credit note is not paid by the customer: no KID, no payment line.
      data.kid = invoice.creditOfNumber ? "" : invoice.kid || "";
      data.deliveryPlace = await this.deliveryPlaceOf(invoice);
    }

    // Logo, giro AND the footer identity (address/phone/org/VAT/email/website)
    // are snapshotted at invoice creation, so an invoice made BEFORE the company
    // details were filled in has an empty footer. Fall back to the live company
    // for any MISSING field — company identity + branding are stable, not frozen
    // legal amounts like line items. Load the company once and fill only blanks.
    const footer = { ...(data.companyFooter || {}) };
    let logoUrl = data.logoUrl;
    const footerBlank =
      !footer.name ||
      !footer.address ||
      !footer.city ||
      !footer.phone ||
      !footer.email ||
      !footer.website ||
      !footer.orgNumber ||
      !footer.vatNumber ||
      !footer.vatStatus ||
      (!footer.bankgiro && !footer.plusgiro && !footer.bankAccount);
    // A DRAFT has not been sent yet: it always shows the company's CURRENT
    // details (a phone or bank account fixed in the profile reaches the draft).
    const draft = invoice.status === InvoiceStatus.Draft;
    if (!logoUrl || footerBlank || no || draft) {
      const company = await this.companyModel
        .findById(invoice.companyId)
        .lean()
        .exec();
      if (draft && company) {
        logoUrl = company.logoUrl || logoUrl;
        for (const k of [
          "name", "address", "city", "phone", "email", "website",
          "orgNumber", "vatNumber", "bankgiro", "plusgiro", "bankAccount",
        ] as const) {
          const v = (company as Record<string, unknown>)[k];
          if (typeof v === "string" && v.trim()) footer[k] = v;
        }
      }
      if (!logoUrl) {
        logoUrl = company?.logoUrl ?? null;
      }
      if (company) {
        footer.name = footer.name || company.name || "";
        footer.address = footer.address || company.address || "";
        footer.city = footer.city || company.city || "";
        footer.phone = footer.phone || company.phone || "";
        footer.email = footer.email || company.email || "";
        footer.website = footer.website || company.website || "";
        footer.orgNumber = footer.orgNumber || company.orgNumber || "";
        footer.vatNumber = footer.vatNumber || company.vatNumber || "";
        footer.bankgiro = footer.bankgiro || company.bankgiro || "";
        footer.plusgiro = footer.plusgiro || company.plusgiro || "";
        footer.bankAccount = footer.bankAccount || company.bankAccount || "";
        if (no) {
          footer.kontonummer = footer.kontonummer || company.kontonummer || "";
          footer.mvaRegistered =
            footer.mvaRegistered ?? Boolean(company.mvaRegistered);
          footer.foretaksregisteret =
            footer.foretaksregisteret ?? Boolean(company.foretaksregisteret);
        }
        if (!no && !footer.vatStatus) {
          const fskatt = company.vatStatus;
          footer.vatStatus =
            fskatt === "true"
              ? "Godkänd för F-skatt"
              : !fskatt || fskatt === "false"
                ? ""
                : fskatt;
        }
      }
    }
    data.companyFooter = footer;
    const logoDataUrl = await this.getLogoDataUrl(logoUrl);

    // The payment QR is the Swedish BGC format — Norway has none.
    data.qrDataUrl = no
      ? undefined
      : await buildInvoiceQrDataUrl({
          companyName: footer.name || data.companyName,
          orgNumber: footer.orgNumber,
          ocr: data.ocr || data.invoiceNumber,
          invoiceDate: data.date,
          dueDate: data.dueDate,
          amount: data.roundedTotal ?? data.total,
          bankgiro: footer.bankgiro,
          plusgiro: footer.plusgiro,
          bankAccount: footer.bankAccount,
        });

    return embedPdfFonts(buildInvoicePdfHtmlPuppeteer(data, logoDataUrl));
  }

  async buildInvoicePdf(id: string, user: AuthUser): Promise<Buffer> {
    const html = await this.buildInvoiceHtml(id, user);
    const browser = await launchForInvoicePdf();

    try {
      const page = await browser.newPage();
      await page.setContent(html, { waitUntil: "load" });
      // The embedded Liberation Sans must be ready before printing.
      await page.evaluate("document.fonts.ready.then(() => true)");
      const pdfBuffer = await page.pdf({
        format: "A4",
        printBackground: true,
        margin: { top: "0", bottom: "0", left: "0", right: "0" },
        preferCSSPageSize: true,
      });

      return Buffer.from(pdfBuffer);
    } finally {
      await browser.close();
    }
  }

  private resolveCompanyId(
    _companyId: string | undefined,
    user: AuthUser,
  ): string {
    // Every actor (superadmin included) creates only within its own company.
    if (!user.companyId) {
      throw new ForbiddenException("Your account is not attached to a company");
    }

    return user.companyId;
  }

  private assertCanAccess(invoice: Invoice, user: AuthUser): void {
    if (
      !user.companyId ||
      String(invoice.companyId) !== String(user.companyId)
    ) {
      throw new ForbiddenException("You do not have access to this invoice");
    }
  }

  private calculateTotals(
    items: InvoiceItemDto[],
    reverseVAT: boolean,
  ): InvoiceTotals {
    return calculateInvoiceTotals(items, reverseVAT);
  }

  private async resolveCompanyFooter(
    companyId: string,
    dto: CreateInvoiceDto | UpdateInvoiceDto,
  ) {
    const company = await this.companyModel.findById(companyId).lean().exec();
    // Norway: snapshot the payment account and legal identity flags too.
    const noFields = isNorway(company?.country)
      ? {
          kontonummer: company?.kontonummer || "",
          mvaRegistered: Boolean(company?.mvaRegistered),
          foretaksregisteret: Boolean(company?.foretaksregisteret),
          vatStatus: "",
          bankgiro: "",
          plusgiro: "",
        }
      : null;

    if (dto.companyFooter) {
      return noFields
        ? { ...dto.companyFooter, ...noFields }
        : dto.companyFooter;
    }

    // The F-skatt toggle is stored as a boolean-ish flag ("true"/"false"); turn
    // it into the label the invoice footer should print.
    const fskatt = company?.vatStatus;
    const vatStatus =
      fskatt === "true"
        ? "Godkänd för F-skatt"
        : !fskatt || fskatt === "false"
          ? ""
          : fskatt;

    return {
      name: company?.name || "",
      address: company?.address || "",
      city: company?.city || "",
      phone: company?.phone || "",
      email: company?.email || "",
      website: company?.website || "",
      orgNumber: company?.orgNumber || "",
      vatNumber: company?.vatNumber || "",
      vatStatus,
      bankgiro: company?.bankgiro || "",
      plusgiro: company?.plusgiro || "",
      bankAccount: company?.bankAccount || "",
      ...(noFields || {}),
    };
  }

  private toPdfData(invoice: Invoice): InvoicePdfData {
    return {
      logoUrl: invoice.logoUrl,
      invoiceNumber: String(invoice.invoiceNumber),
      companyName: invoice.companyName,
      vatNumber: invoice.vatNumber,
      address: invoice.address,
      postalCode: invoice.postalCode,
      customerNumber: invoice.customerNumber,
      date: invoice.date,
      deliveryDate: invoice.deliveryDate,
      ourReference: invoice.ourReference,
      yourReference: invoice.yourReference || invoice.representative,
      orderReference: invoice.orderReference,
      lateInterest: invoice.lateInterest,
      reverseVAT: invoice.reverseVAT,
      items: invoice.items,
      subtotal: invoice.subtotal,
      vat: invoice.vat,
      total: invoice.total,
      rotEnabled: invoice.rotEnabled,
      deductionType: invoice.deductionType,
      rotPersonalNumber: invoice.rotPersonalNumber,
      rotProperty: invoice.rotProperty,
      rotDeduction: invoice.rotDeduction,
      rounding: invoice.rounding,
      roundedTotal: invoice.roundedTotal,
      creditOfNumber: invoice.creditOfNumber,
      dueDate: invoice.dueDate,
      ocr: invoice.ocr,
      companyFooter: invoice.companyFooter,
    };
  }

  private async getLogoDataUrl(logoUrl?: string | null): Promise<string> {
    if (
      !logoUrl ||
      logoUrl.startsWith("http://") ||
      logoUrl.startsWith("https://")
    ) {
      return "";
    }

    const relativePath = logoUrl.startsWith("/") ? logoUrl.slice(1) : logoUrl;
    const candidates = [
      path.join(process.cwd(), relativePath),
      path.join(process.cwd(), "public", relativePath),
    ];

    for (const filePath of candidates) {
      if (!existsSync(filePath)) {
        continue;
      }

      const buffer = await readFile(filePath);
      const ext = path.extname(filePath).slice(1) || "png";
      return `data:image/${ext};base64,${buffer.toString("base64")}`;
    }

    return "";
  }
}
