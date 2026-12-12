import { Module } from "@nestjs/common";
import { MongooseModule } from "@nestjs/mongoose";
import { Offer, OfferSchema } from "../offers/schemas/offer.schema";
import { Invoice, InvoiceSchema } from "../invoices/schemas/invoice.schema";
import { Company, CompanySchema } from "../company/schemas/company.schema";
import { MailModule } from "../mail/mail.module";
import { EmailEventsController } from "./email-events.controller";
import { EmailEventsService } from "./email-events.service";

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Offer.name, schema: OfferSchema },
      { name: Invoice.name, schema: InvoiceSchema },
      { name: Company.name, schema: CompanySchema },
    ]),
    MailModule,
  ],
  controllers: [EmailEventsController],
  providers: [EmailEventsService],
})
export class EmailEventsModule {}
