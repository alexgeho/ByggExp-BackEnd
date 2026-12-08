import { Module } from "@nestjs/common";
import { MongooseModule } from "@nestjs/mongoose";
import { Company, CompanySchema } from "../company/schemas/company.schema";
import { Project, ProjectSchema } from "../projects/schemas/project.schema";
import { Shift, ShiftSchema } from "../shifts/schemas/shift.schema";
import { User, UserSchema } from "../users/schemas/user.schema";
import { DagbokController } from "./dagbok.controller";
import { DagbokPublicController } from "./dagbok-public.controller";
import { DagbokService } from "./dagbok.service";
import { DagbokEntry, DagbokSchema } from "./schemas/dagbok.schema";
import { DagbokShare, DagbokShareSchema } from "./schemas/dagbok-share.schema";

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: DagbokEntry.name, schema: DagbokSchema },
      { name: DagbokShare.name, schema: DagbokShareSchema },
      { name: Project.name, schema: ProjectSchema },
      { name: Shift.name, schema: ShiftSchema },
      { name: User.name, schema: UserSchema },
      { name: Company.name, schema: CompanySchema },
    ]),
  ],
  controllers: [DagbokController, DagbokPublicController],
  providers: [DagbokService],
  exports: [DagbokService],
})
export class DagbokModule {}
