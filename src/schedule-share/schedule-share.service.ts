import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { InjectModel } from "@nestjs/mongoose";
import { randomBytes } from "crypto";
import { Model } from "mongoose";
import { Company, CompanyDocument } from "../company/schemas/company.schema";
import {
  PaymentPlan,
  PaymentPlanDocument,
} from "../payment-plans/schemas/payment-plan.schema";
import { Project, ProjectDocument } from "../projects/schemas/project.schema";
import { User, UserDocument, UserRole } from "../users/schemas/user.schema";
import {
  DEFAULT_SHOW,
  LINK_AUDIENCE,
  SHARE_AUDIENCES,
  ScheduleShare,
  ScheduleShareDocument,
  ShareAudience,
  ShareShow,
  ShareStroke,
} from "./schedule-share.schema";

const MAX_STROKES = 2000;
const MAX_POINTS = 1500;
const COLOR = /^#[0-9a-fA-F]{6}$/;

// Only well-formed, bounded strokes from a public request are kept.
const cleanStrokes = (raw: unknown): ShareStroke[] => {
  if (!Array.isArray(raw)) return [];
  return raw
    .slice(0, 200)
    .map((s: { color?: unknown; points?: unknown }) => {
      const points = (Array.isArray(s?.points) ? s.points : [])
        .slice(0, MAX_POINTS)
        .map((p: unknown) =>
          Array.isArray(p) ? [Number(p[0]), Number(p[1])] : [NaN, NaN],
        )
        .filter(
          ([x, y]) =>
            Number.isFinite(x) &&
            Number.isFinite(y) &&
            Math.abs(x) < 5000 &&
            y >= 0 &&
            y < 20000,
        )
        .map(([x, y]): [number, number] => [
          Math.round(x * 100) / 100,
          Math.round(y * 10) / 10,
        ]);
      const color =
        typeof s?.color === "string" && COLOR.test(s.color)
          ? s.color
          : "#e5484d";
      const stroke: ShareStroke = {
        id: randomBytes(6).toString("base64url"),
        color,
        points,
        at: new Date(),
      };
      return stroke;
    })
    .filter((s) => s.points.length > 1);
};

type AuthUser = {
  role: UserRole;
  companyId?: string | null;
  userId?: string;
  _id?: string;
};

type Lean = Record<string, unknown>;

const day = (v: unknown) => {
  if (!v) return "";
  const d = new Date(v as string);
  // The intended calendar day: a date saved as local midnight (Sweden) is the
  // previous evening in UTC, so round to the nearest day before cutting.
  return Number.isNaN(d.getTime())
    ? ""
    : new Date(d.getTime() + 12 * 3600 * 1000).toISOString().slice(0, 10);
};

@Injectable()
export class ScheduleShareService {
  constructor(
    @InjectModel(ScheduleShare.name)
    private shareModel: Model<ScheduleShareDocument>,
    @InjectModel(Project.name) private projectModel: Model<ProjectDocument>,
    @InjectModel(User.name) private userModel: Model<UserDocument>,
    @InjectModel(Company.name) private companyModel: Model<CompanyDocument>,
    @InjectModel(PaymentPlan.name)
    private planModel: Model<PaymentPlanDocument>,
    private config: ConfigService,
  ) {}

  private url(token: string) {
    const base = (
      this.config.get<string>("ADMIN_APP_URL") ||
      this.config.get<string>("WEB_APP_URL") ||
      "https://admin.byggexp.se"
    ).replace(/\/$/, "");
    return `${base}/plan/${token}`;
  }

  private absUrl(url?: string | null) {
    if (!url) return "";
    if (/^https?:\/\//.test(url)) return url;
    const base = (
      this.config.get<string>("API_PUBLIC_URL") ||
      this.config.get<string>("APP_PUBLIC_URL") ||
      "https://api.byggexp.se"
    ).replace(/\/$/, "");
    return `${base}${url.startsWith("/") ? "" : "/"}${url}`;
  }

  private async ownProject(user: AuthUser, projectId: string) {
    if (user.role === UserRole.Worker) {
      throw new ForbiddenException("Only a foreman or admin can share");
    }
    const project = await this.projectModel
      .findById(projectId)
      .select("companyId")
      .lean()
      .catch(() => null);
    const companyId = String(project?.companyId || "");
    if (
      !project ||
      (user.role !== UserRole.SuperAdmin &&
        companyId !== String(user.companyId || ""))
    ) {
      throw new NotFoundException("Order not found");
    }
    return companyId;
  }

  private view(share: ScheduleShare) {
    return {
      audience: share.audience,
      url: this.url(share.token),
      active: share.active !== false,
      show: { ...DEFAULT_SHOW[share.audience], ...(share.show || {}) },
      strokesCount: (share.strokes || []).length,
    };
  }

  // The order's one link, made on first open of «Share».
  async list(user: AuthUser, projectId: string) {
    const companyId = await this.ownProject(user, projectId);
    const out: ReturnType<ScheduleShareService["view"]>[] = [];
    for (const audience of [LINK_AUDIENCE]) {
      let share = (await this.shareModel
        .findOne({ projectId, audience })
        .lean()) as ScheduleShare | null;
      if (!share) {
        share = (
          await this.shareModel.create({
            companyId,
            projectId,
            audience,
            token: randomBytes(18).toString("base64url"),
            show: DEFAULT_SHOW[audience],
            createdByUserId: String(user.userId || user._id || "") || null,
          })
        ).toObject() as ScheduleShare;
      }
      out.push(this.view(share));
    }
    return out;
  }

  async update(
    user: AuthUser,
    projectId: string,
    audience: string,
    body: {
      active?: boolean;
      show?: Partial<ShareShow>;
      clearStrokes?: boolean;
    },
  ) {
    if (!SHARE_AUDIENCES.includes(audience as ShareAudience)) {
      throw new BadRequestException("Unknown audience");
    }
    await this.list(user, projectId);
    const share = await this.shareModel.findOne({ projectId, audience });
    if (!share) throw new NotFoundException("Link not found");
    if (typeof body?.active === "boolean") share.active = body.active;
    if (body?.clearStrokes) {
      share.strokes = [];
      share.markModified("strokes");
    }
    if (body?.show) {
      const next = { ...DEFAULT_SHOW[share.audience], ...(share.show || {}) };
      for (const key of Object.keys(next) as (keyof ShareShow)[]) {
        if (typeof body.show[key] === "boolean") next[key] = body.show[key]!;
      }
      share.show = next;
      share.markModified("show");
    }
    await share.save();
    return this.view(share.toObject() as ScheduleShare);
  }

  // What the link shows: the order, its stages in date order, and per stage
  // only what the link's switches allow.
  async publicView(token: string) {
    const share = token
      ? await this.shareModel.findOne({ token }).lean()
      : null;
    if (!share || share.active === false) {
      throw new NotFoundException("Link not found");
    }
    const show = { ...DEFAULT_SHOW[share.audience], ...(share.show || {}) };
    // Marks saved before they had ids get one, so a guest can rub them out.
    if ((share.strokes || []).some((st) => !st.id)) {
      share.strokes = (share.strokes || []).map((st) =>
        st.id ? st : { ...st, id: randomBytes(6).toString("base64url") },
      );
      await this.shareModel.updateOne(
        { _id: share._id },
        { $set: { strokes: share.strokes } },
      );
    }
    const [order, subs, company] = await Promise.all([
      this.projectModel.findById(share.projectId).lean(),
      this.projectModel
        .find({ parentProjectId: share.projectId })
        .sort({ beginningDate: 1, createdAt: 1 })
        .lean(),
      this.companyModel.findById(share.companyId).select("name logoUrl").lean(),
    ]);
    if (!order) throw new NotFoundException("Link not found");

    const peopleOf = (p: Lean) =>
      [
        ...new Set(
          [
            ...((p.workers as unknown[]) || []),
            ...((p.projectAdmins as unknown[]) || []),
          ].map((id) => String(id)),
        ),
      ].filter(Boolean);
    const allIds = [...new Set(subs.flatMap((s) => peopleOf(s as Lean)))];
    const names = new Map<string, string>();
    if (show.names && allIds.length) {
      const users = await this.userModel
        .find({ _id: { $in: allIds } })
        .select("name")
        .lean();
      users.forEach((u) => names.set(String(u._id), u.name || ""));
    }

    // Invoices per stage: the order's payment-plan rows tied to a sub-order.
    const invoicesByStage = new Map<string, Lean[]>();
    if (show.invoices) {
      const plans = await this.planModel
        .find({ projectId: share.projectId })
        .lean();
      plans.forEach((plan) =>
        (plan.rows || []).forEach((row) => {
          const sid = String(row.subProjectId || "");
          if (!sid) return;
          const amount =
            Number(row.amount) ||
            ((Number(row.percent) || 0) * (Number(plan.contractAmount) || 0)) /
              100;
          const list = invoicesByStage.get(sid) || [];
          list.push({
            description: row.description || "",
            amount: Math.round(amount),
            plannedDate: row.plannedDate || "",
            status: row.status,
          });
          invoicesByStage.set(sid, list);
        }),
      );
    }

    return {
      audience: share.audience,
      companyName: company?.name || "",
      logoUrl: this.absUrl(company?.logoUrl),
      orderName: order.name || "",
      address: (order as Lean).location || "",
      beginningDate: day(order.beginningDate),
      endDate: day(order.endDate),
      show,
      strokes: (share.strokes || []).map((st) => ({
        id: st.id,
        color: st.color,
        points: st.points,
      })),
      stages: subs.map((s) => {
        const ids = peopleOf(s as Lean);
        return {
          id: String(s._id),
          name: s.name || "",
          beginningDate: day(s.beginningDate),
          endDate: day(s.endDate),
          ...(show.people ? { peopleCount: ids.length } : {}),
          ...(show.names
            ? { people: ids.map((id) => names.get(id)).filter(Boolean) }
            : {}),
          ...(show.budget ? { budget: Number(s.budget) || 0 } : {}),
          ...(show.invoices
            ? { invoices: invoicesByStage.get(String(s._id)) || [] }
            : {}),
        };
      }),
    };
  }

  async addStrokes(token: string, raw: unknown) {
    const share = token ? await this.shareModel.findOne({ token }) : null;
    if (!share || share.active === false) {
      throw new NotFoundException("Link not found");
    }
    const strokes = cleanStrokes(raw);
    if (!strokes.length) throw new BadRequestException("Nothing to save");
    const room = MAX_STROKES - (share.strokes || []).length;
    if (room <= 0) throw new BadRequestException("The drawing is full");
    share.strokes = [...(share.strokes || []), ...strokes.slice(0, room)];
    share.markModified("strokes");
    await share.save();
    return {
      strokes: strokes.slice(0, room).map((st) => ({
        id: st.id,
        color: st.color,
        points: st.points,
      })),
    };
  }

  async removeStroke(token: string, id: string) {
    const share = token ? await this.shareModel.findOne({ token }) : null;
    if (!share || share.active === false) {
      throw new NotFoundException("Link not found");
    }
    share.strokes = (share.strokes || []).filter((st) => st.id !== id);
    share.markModified("strokes");
    await share.save();
    return { ok: true };
  }
}
