import { Controller, Get, UseGuards } from "@nestjs/common";
import { AuthGuard } from "@nestjs/passport";
import { InjectModel } from "@nestjs/mongoose";
import { Model } from "mongoose";
import { Roles } from "../common/decorators/roles.decorator";
import { RolesGuard } from "../common/guards/roles.guard";
import { UserRole } from "../users/schemas/user.schema";
import { Company, CompanyDocument } from "../company/schemas/company.schema";
import { DemoLead, DemoLeadDocument } from "../mail/schemas/demo-lead.schema";
import { leadChannel } from "../mail/lead-channel";
import { leadWeeks } from "./lead-weeks";

const WEEKS = 12;

// Superadmin-only: demo requests from the site (saved in mail/demo-request)
// and, per week, how many companies signed up (trials) and asked for a demo.
// Companies labelled "own"/"test" are not counted (same as the mailer funnel).
@UseGuards(AuthGuard("jwt"), RolesGuard)
@Roles(UserRole.SuperAdmin)
@Controller("admin/leads")
export class LeadsController {
  constructor(
    @InjectModel(DemoLead.name)
    private readonly demoLeads: Model<DemoLeadDocument>,
    @InjectModel(Company.name)
    private readonly companies: Model<CompanyDocument>,
  ) {}

  @Get()
  async list() {
    const now = new Date();
    const since = new Date(now.getTime() - (WEEKS + 1) * 7 * 86_400_000);
    const [leads, signups] = await Promise.all([
      this.demoLeads
        .find({})
        .sort({ createdAt: -1 })
        .limit(1000)
        .lean<(DemoLead & { _id: unknown; createdAt: Date })[]>(),
      this.companies
        .find(
          { createdAt: { $gte: since }, label: { $nin: ["own", "test"] } },
          { createdAt: 1 },
        )
        .lean<{ createdAt: Date }[]>(),
    ]);
    return {
      demoRequests: leads.map((l) => ({
        _id: l._id,
        name: l.name,
        email: l.email,
        phone: l.phone,
        source: l.source,
        message: l.message,
        channel: leadChannel(l),
        createdAt: l.createdAt,
      })),
      weeks: leadWeeks(
        signups.map((c) => c.createdAt),
        leads.map((l) => l.createdAt),
        now,
        WEEKS,
      ),
    };
  }
}
