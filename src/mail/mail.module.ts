import { Module } from "@nestjs/common";
import { MongooseModule } from "@nestjs/mongoose";
import { MailController } from "./mail.controller";
import { MailService } from "./mail.service";
import { DemoLead, DemoLeadSchema } from "./schemas/demo-lead.schema";
import {
  NotifyRecipients,
  NotifyRecipientsSchema,
} from "./schemas/notify-recipients.schema";

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: DemoLead.name, schema: DemoLeadSchema },
      { name: NotifyRecipients.name, schema: NotifyRecipientsSchema },
    ]),
  ],
  controllers: [MailController],
  providers: [MailService],
  exports: [MailService],
})
export class MailModule {}
