import { Module } from "@nestjs/common";
import { MongooseModule } from "@nestjs/mongoose";
import { Company, CompanySchema } from "../company/schemas/company.schema";
import {
  PaymentPlan,
  PaymentPlanSchema,
} from "../payment-plans/schemas/payment-plan.schema";
import { Project, ProjectSchema } from "../projects/schemas/project.schema";
import { User, UserSchema } from "../users/schemas/user.schema";
import {
  ScheduleShareController,
  ScheduleSharePublicController,
} from "./schedule-share.controller";
import { ScheduleShare, ScheduleShareSchema } from "./schedule-share.schema";
import { ScheduleShareService } from "./schedule-share.service";

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: ScheduleShare.name, schema: ScheduleShareSchema },
      { name: Project.name, schema: ProjectSchema },
      { name: User.name, schema: UserSchema },
      { name: Company.name, schema: CompanySchema },
      { name: PaymentPlan.name, schema: PaymentPlanSchema },
    ]),
  ],
  controllers: [ScheduleShareController, ScheduleSharePublicController],
  providers: [ScheduleShareService],
  exports: [ScheduleShareService],
})
export class ScheduleShareModule {}
