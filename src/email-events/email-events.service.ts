import { Injectable, Logger } from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { Model } from "mongoose";
import { Offer, OfferDocument } from "../offers/schemas/offer.schema";
import { Invoice, InvoiceDocument } from "../invoices/schemas/invoice.schema";
import { User, UserDocument } from "../users/schemas/user.schema";
import { Company, CompanyDocument } from "../company/schemas/company.schema";
import { MailService } from "../mail/mail.service";
import { companyReplyTo } from "../mail/company-reply-to";
import {
  deliveryStatusForEvent,
  failureReasonText,
  normalizeMessageId,
} from "../mail/email-delivery";

type BrevoEvent = {
  event?: string;
  email?: string;
  reason?: string;
  "message-id"?: string;
  message_id?: string;
  messageId?: string;
};

// Brevo transactional webhook → delivery status on the offer / invoice whose
// mail it was, and a notice to the sending company when it did not arrive
// (owner 12.12), and on the worker whose invite it was (owner 13.12). Events
// for other mails (login codes, resets) match nothing and are ignored. The Message-ID is random, so an event can only touch the
// one document that mail belonged to.
@Injectable()
export class EmailEventsService {
  private readonly logger = new Logger(EmailEventsService.name);

  constructor(
    @InjectModel(Offer.name) private readonly offerModel: Model<OfferDocument>,
    @InjectModel(Invoice.name)
    private readonly invoiceModel: Model<InvoiceDocument>,
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
    @InjectModel(Company.name)
    private readonly companyModel: Model<CompanyDocument>,
    private readonly mailService: MailService,
  ) {}

  async handle(payload: BrevoEvent | BrevoEvent[]): Promise<number> {
    const events = Array.isArray(payload) ? payload : [payload];
    let applied = 0;
    for (const event of events) {
      try {
        if (await this.apply(event)) applied += 1;
      } catch (error) {
        this.logger.warn(
          `Brevo event not applied: ${(error as Error)?.message}`,
        );
      }
    }
    return applied;
  }

  private async apply(event: BrevoEvent): Promise<boolean> {
    const status = deliveryStatusForEvent(event?.event);
    const messageId = normalizeMessageId(
      event?.["message-id"] ?? event?.message_id ?? event?.messageId,
    );
    if (!status || !messageId) return false;

    const filter = { "emailDelivery.messageId": messageId };
    const offer = await this.offerModel.findOne(filter).exec();
    const invoice = offer ? null : await this.invoiceModel.findOne(filter).exec();
    const user =
      offer || invoice ? null : await this.userModel.findOne(filter).exec();
    const doc = offer || invoice || user;
    if (!doc?.emailDelivery) return false;

    const previous = doc.emailDelivery.status;
    // «Delivered» is final; a late bounce event does not undo it.
    if (previous === "delivered" || previous === status) return false;

    const eventName = String(event.event || "").toLowerCase();
    doc.emailDelivery = {
      ...doc.emailDelivery,
      status,
      updatedAt: new Date(),
      ...(status === "failed"
        ? { reason: failureReasonText(eventName, event.reason) }
        : { reason: undefined }),
    };
    doc.markModified("emailDelivery");
    await doc.save();

    if (status === "failed") {
      const kind = doc.emailDelivery.kind;
      const number = offer
        ? (offer as any).offerNumber
        : (invoice as any)?.invoiceNumber;
      const documentLabel =
        kind === "invite"
          ? "Inbjudan till ByggExp"
          : kind === "offer"
          ? `Offert ${number}`
          : kind === "reminder"
            ? `Påminnelse för faktura ${number}`
            : `Faktura ${number}`;
      const to = await companyReplyTo(
        this.companyModel,
        String((doc as any).companyId),
      );
      if (to) {
        await this.mailService.sendDeliveryFailedNotice(to, {
          documentLabel,
          recipient: doc.emailDelivery.to,
          reason: doc.emailDelivery.reason || "Mejlet kom inte fram",
          path: user
            ? "/company/users"
            : offer
              ? "/company/invoicing/offers"
              : "/company/invoicing/invoices",
        });
      }
      this.logger.log(
        `${documentLabel} to ${doc.emailDelivery.to} not delivered (${eventName})`,
      );
    }
    return true;
  }
}
