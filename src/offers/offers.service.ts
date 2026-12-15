import { newDelivery } from "../mail/email-delivery";
import { companyReplyTo } from "../mail/company-reply-to";
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { Model } from "mongoose";
import { existsSync } from "fs";
import { readFile } from "fs/promises";
import path from "path";
import { UserRole } from "../users/schemas/user.schema";
import { Company, CompanyDocument } from "../company/schemas/company.schema";
import { launchForInvoicePdf } from "../invoices/puppeteer-launch";
import {
  buildOfferPdfHtml,
  OfferPdfData,
} from "./templates/offer-pdf.template";
import { embedPdfFonts } from "../common/pdf/document-pdf";
import { computeOfferTotals as computeOfferTotalsMath } from "./offer-math";
import { CreateOfferDto } from "./dto/create-offer.dto";
import { UpdateOfferDto } from "./dto/update-offer.dto";
import { Offer, OfferDocument, OfferStatus } from "./schemas/offer.schema";
import { MailService } from "../mail/mail.service";
import { reserveOutgoingEmail } from "../mail/outgoing-mail-quota";
import { isNorway, vatRatesForCountry } from "../invoices/norway";

type AuthUser = {
  role: UserRole;
  companyId?: string | null;
  userId?: string;
};

const today = () => new Date().toISOString().slice(0, 10);

// Number of pages in a PDF produced by Chrome (page objects are not compressed).
function countPdfPages(pdf: Uint8Array): number {
  const matches = Buffer.from(pdf)
    .toString("latin1")
    .match(/\/Type\s*\/Page\b(?!s)/g);
  return matches ? matches.length : 1;
}

@Injectable()
export class OffersService {
  constructor(
    @InjectModel(Offer.name) private offerModel: Model<OfferDocument>,
    @InjectModel(Company.name) private companyModel: Model<CompanyDocument>,
    private readonly mailService: MailService,
  ) {}

  // Totals are computed from the line items server-side so the offer PDF and a
  // converted invoice always agree; the pure math lives in ./offer-math.
  private computeOfferTotals(
    items: Array<{
      quantity?: number;
      price?: number;
      discount?: number;
      vatRate?: number;
    }> = [],
  ): { subtotal: number; vat: number; total: number } {
    return computeOfferTotalsMath(items);
  }

  async create(dto: CreateOfferDto, user: AuthUser): Promise<Offer> {
    const companyId = this.resolveCompanyId(dto.companyId, user);
    const offerNumber = await this.getNextOfferNumber(companyId);
    // Snapshot the company logo so the offer PDF shows it.
    const company = await this.companyModel
      .findById(companyId)
      .select("logoUrl country currency")
      .lean()
      .exec();
    const no = isNorway(company?.country);
    if (no) this.assertNoVatRates(dto.items);
    const totals = this.computeOfferTotals(dto.items || []);

    const offer = new this.offerModel({
      ...dto,
      companyId,
      createdByUserId: user.userId,
      offerNumber,
      date: dto.date || today(),
      contactPersons: dto.contactPersons || [],
      items: dto.items || [],
      subtotal: totals.subtotal,
      vat: totals.vat,
      total: totals.total,
      status: dto.status || OfferStatus.Draft,
      logoUrl: dto.logoUrl ?? company?.logoUrl ?? null,
      country: company?.country || "SE",
      // Norway always NOK (MVA must be stated in NOK).
      currency: no ? "NOK" : company?.currency || "SEK",
    });

    return offer.save();
  }

  // Norway: only Norwegian MVA rates (25/15/12/0) are allowed.
  private assertNoVatRates(items?: Array<{ vatRate?: number }>): void {
    const allowed = vatRatesForCountry("NO");
    const bad = (items || []).find(
      (it) =>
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

  // Seller country: the snapshot on the offer, else the company's current one.
  private async countryOf(offer: {
    country?: string;
    companyId: string;
  }): Promise<string> {
    if (offer.country) return offer.country;
    const company = await this.companyModel
      .findById(offer.companyId)
      .select("country")
      .lean()
      .exec();
    return company?.country || "SE";
  }

  async buildOfferHtml(id: string, user: AuthUser): Promise<string> {
    const offer = await this.findOne(id, user);
    const companyFooter = await this.resolveCompanyFooter(offer.companyId);
    // Logo is snapshotted at offer creation, so offers made before a logo was
    // uploaded have none. Fall back to the company's current logo — branding is
    // cosmetic, not a frozen legal field like line items or amounts.
    let logoUrl = offer.logoUrl;
    if (!logoUrl) {
      const company = await this.companyModel
        .findById(offer.companyId)
        .select("logoUrl")
        .lean()
        .exec();
      logoUrl = company?.logoUrl ?? null;
    }
    const logoDataUrl = await this.getLogoDataUrl(logoUrl);

    const data: OfferPdfData = {
      offerNumber: String(offer.offerNumber),
      companyName: offer.companyName,
      email: offer.email,
      clientType: offer.clientType,
      contactPerson: offer.contactPerson,
      address: offer.address,
      postalCode: offer.postalCode,
      city: offer.city,
      orgNumber: offer.orgNumber,
      phone: offer.phone,
      date: offer.date,
      validUntil: offer.validUntil,
      subtitle: offer.subtitle,
      priceText: offer.priceText,
      description: offer.description,
      clarifications: offer.clarifications,
      contactPersons: offer.contactPersons,
      items: (offer.items || []).map((it) => ({
        articleNumber: it?.articleNumber,
        description: it?.description,
        quantity: it?.quantity,
        unit: it?.unit,
        price: it?.price,
        discount: it?.discount,
        vatRate: it?.vatRate,
        isText: Boolean(it?.isText),
      })),
      subtotal: offer.subtotal,
      vat: offer.vat,
      total: offer.total,
      companyFooter,
    };
    if (isNorway(await this.countryOf(offer))) data.country = "NO";

    return embedPdfFonts(buildOfferPdfHtml(data, logoDataUrl));
  }

  async buildOfferPdf(id: string, user: AuthUser): Promise<Buffer> {
    const html = await this.buildOfferHtml(id, user);
    const browser = await launchForInvoicePdf();

    try {
      const page = await browser.newPage();
      await page.setContent(html, { waitUntil: "load" });
      // The embedded Liberation Sans must be ready before printing.
      await page.evaluate("document.fonts.ready.then(() => true)");
      const options = {
        format: "A4",
        printBackground: true,
        margin: { top: "0", bottom: "0", left: "0", right: "0" },
        preferCSSPageSize: true,
      } as const;
      const pdfBuffer = await page.pdf(options);

      // A long offer flows over several pages. Stretch the sheet to whole
      // pages and print again, so the totals band and the footer end at the
      // bottom of the last page (as on the invoice), not in the middle of it.
      // Table headers repeated on each page take room too, so the stretch is
      // tried with a growing allowance; a try counts only when the page count
      // stays the same.
      const pages = countPdfPages(pdfBuffer);
      if (pages > 1) {
        for (const allowanceMm of [2, 14, 26, 40, 60]) {
          await page.evaluate(`(() => {
            const sheet = document.querySelector('.offer-sheet');
            if (sheet) sheet.style.minHeight = 'calc(${pages} * 275mm - ${allowanceMm}mm)';
          })()`);
          const stretched = await page.pdf(options);
          if (countPdfPages(stretched) === pages) return Buffer.from(stretched);
        }
      }

      return Buffer.from(pdfBuffer);
    } finally {
      await browser.close();
    }
  }

  async sendByEmail(
    id: string,
    user: AuthUser,
    email?: string,
    message?: string,
  ): Promise<{ sent: boolean; to: string }> {
    const offer = await this.findOne(id, user);
    const to = (email || offer.email || "").trim();
    if (!to) {
      throw new BadRequestException(
        "No recipient email — set the customer email or provide one",
      );
    }
    const footer = await this.resolveCompanyFooter(offer.companyId);
    const pdf = await this.buildOfferPdf(id, user);
    await reserveOutgoingEmail(this.companyModel, String(offer.companyId));
    const no = isNorway(await this.countryOf(offer));
    const result = await this.mailService.sendOfferEmail(to, {
      offerNumber: offer.offerNumber,
      senderName: footer.name,
      validUntil: offer.validUntil,
      message,
      pdf,
      replyTo: await companyReplyTo(this.companyModel, String(offer.companyId)),
      ...(no ? { lang: "nb" as const } : {}),
    });

    const delivery = newDelivery("offer", result);
    if (delivery) offer.emailDelivery = delivery;
    // Emailing a draft moves it to "sent".
    if (result.sent && offer.status === OfferStatus.Draft) {
      offer.status = OfferStatus.Sent;
    }
    if (delivery || offer.isModified("status")) await offer.save();

    return result;
  }

  private async resolveCompanyFooter(companyId: string) {
    const company = await this.companyModel.findById(companyId).lean().exec();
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
      // Same footer as the invoice: the giro column.
      bankgiro: company?.bankgiro || "",
      plusgiro: company?.plusgiro || "",
      bankAccount: company?.bankAccount || "",
      // Norway only — the Swedish footer never prints these.
      ...(isNorway(company?.country)
        ? {
            kontonummer: company?.kontonummer || "",
            vatStatus: "",
            bankgiro: "",
            plusgiro: "",
            mvaRegistered: Boolean(company?.mvaRegistered),
            foretaksregisteret: Boolean(company?.foretaksregisteret),
          }
        : {}),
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

  async findAccessible(user: AuthUser): Promise<Offer[]> {
    // Superadmin is scoped to its own company like any tenant admin — it must
    // never list another company's offers.
    if (!user.companyId) {
      return [];
    }

    return this.offerModel
      .find({ companyId: user.companyId })
      .sort({ createdAt: -1 })
      .exec();
  }

  async findOne(id: string, user: AuthUser): Promise<OfferDocument> {
    const offer = await this.offerModel.findById(id).exec();

    if (!offer) {
      throw new NotFoundException(`Offer with ID "${id}" not found`);
    }

    this.assertCanAccess(offer, user);
    return offer;
  }

  async update(
    id: string,
    dto: UpdateOfferDto,
    user: AuthUser,
  ): Promise<OfferDocument> {
    const offer = await this.findOne(id, user);
    if (isNorway(await this.countryOf(offer))) this.assertNoVatRates(dto.items);

    const items = dto.items ?? offer.items;
    const totals = this.computeOfferTotals(items || []);

    Object.assign(offer, {
      ...dto,
      companyId: offer.companyId,
      createdByUserId: offer.createdByUserId,
      offerNumber: offer.offerNumber,
      contactPersons: dto.contactPersons ?? offer.contactPersons,
      items,
      subtotal: totals.subtotal,
      vat: totals.vat,
      total: totals.total,
    });

    await offer.save();
    return offer;
  }

  async remove(id: string, user: AuthUser): Promise<Offer> {
    const offer = await this.findOne(id, user);
    await this.offerModel.findByIdAndDelete(id).exec();
    return offer;
  }

  async copy(id: string, user: AuthUser): Promise<Offer> {
    const source = await this.findOne(id, user);
    const raw = source.toObject();
    const offerNumber = await this.getNextOfferNumber(source.companyId);
    const payload = { ...raw } as Record<string, unknown>;

    delete payload._id;
    delete payload.id;
    delete payload.createdAt;
    delete payload.updatedAt;
    delete payload.__v;

    const copy = new this.offerModel({
      ...payload,
      offerNumber,
      status: OfferStatus.Draft,
      createdByUserId: user.userId,
    });

    return copy.save();
  }

  async getNextOfferNumber(companyId: string): Promise<number> {
    const latest = await this.offerModel
      .findOne({ companyId })
      .sort({ offerNumber: -1 })
      .select("offerNumber")
      .lean()
      .exec();

    const last = latest?.offerNumber;
    return typeof last === "number" && !Number.isNaN(last) ? last + 1 : 1;
  }

  async getNextOfferNumberForUser(
    user: AuthUser,
    companyId?: string,
  ): Promise<{ offerNumber: number }> {
    const resolvedCompanyId = this.resolveCompanyId(companyId, user);
    const offerNumber = await this.getNextOfferNumber(resolvedCompanyId);

    return { offerNumber };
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

  private assertCanAccess(offer: Offer, user: AuthUser): void {
    if (!user.companyId || String(offer.companyId) !== String(user.companyId)) {
      throw new ForbiddenException("You do not have access to this offer");
    }
  }
}
