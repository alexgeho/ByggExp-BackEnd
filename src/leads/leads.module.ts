import { Module } from "@nestjs/common";
import { MongooseModule } from "@nestjs/mongoose";
import { Company, CompanySchema } from "../company/schemas/company.schema";
import { DemoLead, DemoLeadSchema } from "../mail/schemas/demo-lead.schema";
import { LeadsController } from "./leads.controller";

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: DemoLead.name, schema: DemoLeadSchema },
      { name: Company.name, schema: CompanySchema },
    ]),
  ],
  controllers: [LeadsController],
})
export class LeadsModule {}
