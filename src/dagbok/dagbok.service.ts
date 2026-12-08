import { randomBytes } from "crypto";
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { InjectModel } from "@nestjs/mongoose";
import { Model } from "mongoose";
import { launchForInvoicePdf } from "../invoices/puppeteer-launch";
import { Company } from "../company/schemas/company.schema";
import { Project } from "../projects/schemas/project.schema";
import { Shift } from "../shifts/schemas/shift.schema";
import { User, UserRole } from "../users/schemas/user.schema";
import { CreateDagbokDto } from "./dto/create-dagbok.dto";
import { UpdateDagbokDto } from "./dto/update-dagbok.dto";
import { fetchDayWeather } from "./dagbok-weather";
import { crewFromShifts, stockholmStamp } from "./dagbok-crew";
import { DagbokDocument, DagbokEntry } from "./schemas/dagbok.schema";
import {
  DagbokShare,
  DagbokShareDocument,
} from "./schemas/dagbok-share.schema";
import {
  buildDagbokHtml,
  DagbokPdfData,
} from "./templates/dagbok-pdf.template";

type AuthUser = {
  role: UserRole;
  companyId?: string | null;
  userId?: string;
  _id?: string;
  name?: string;
  email?: string;
};

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

@Injectable()
export class DagbokService {
  constructor(
    @InjectModel(DagbokEntry.name) private model: Model<DagbokDocument>,
    @InjectModel(DagbokShare.name)
    private shareModel: Model<DagbokShareDocument>,
    @InjectModel(Project.name) private projectModel: Model<Project>,
    @InjectModel(Shift.name) private shiftModel: Model<Shift>,
    @InjectModel(User.name) private userModel: Model<User>,
    @InjectModel(Company.name) private companyModel: Model<Company>,
    private readonly config: ConfigService,
  ) {}

  private resolveCompanyId(user: AuthUser): string {
    if (!user.companyId) {
      throw new ForbiddenException("Your account is not attached to a company");
    }
    return user.companyId;
  }

  private userId(user: AuthUser) {
    return String(user.userId || user._id || "");
  }

  private async projectOf(projectId: string, companyId: string) {
    const project = await this.projectModel
      .findById(projectId)
      .select("name location locationLatitude locationLongitude companyId")
      .lean()
      .catch(() => null);
    if (!project || String(project.companyId) !== String(companyId)) {
      throw new NotFoundException("Project not found");
    }
    return project;
  }

  async create(dto: CreateDagbokDto, user: AuthUser) {
    const companyId = this.resolveCompanyId(user);
    await this.projectOf(dto.projectId, companyId);
    const doc = new this.model({
      ...dto,
      companyId,
      photoUrls: dto.photoUrls || [],
      createdByUserId: this.userId(user) || null,
    });
    return doc.save();
  }

  async findAll(user: AuthUser, projectId?: string) {
    if (!user.companyId) {
      return [];
    }
    const filter: Record<string, unknown> = { companyId: user.companyId };
    if (projectId) {
      filter.projectId = projectId;
    }
    return this.model.find(filter).sort({ date: -1, createdAt: -1 }).exec();
  }

  async findOne(id: string, user: AuthUser) {
    const doc = await this.model.findById(id).exec();
    if (!doc) {
      throw new NotFoundException(`Dagbok entry "${id}" not found`);
    }
    this.assertCanAccess(doc, user);
    return doc;
  }

  async update(id: string, dto: UpdateDagbokDto, user: AuthUser) {
    const doc = await this.findOne(id, user);
    // Only the fields that were sent change (a DTO instance carries the rest
    // as undefined, which used to wipe them). A signed day whose content
    // changes must be signed again.
    const patch = Object.fromEntries(
      Object.entries(dto).filter(([, v]) => v !== undefined),
    );
    const changed = Object.entries(patch).some(
      ([k, v]) =>
        JSON.stringify(v) !==
        JSON.stringify((doc as unknown as Record<string, unknown>)[k] ?? null),
    );
    Object.assign(doc, patch, {
      companyId: doc.companyId,
      projectId: doc.projectId,
    });
    if (doc.signedAt && changed) this.clearSignature(doc);
    await doc.save();
    return doc;
  }

  async addPhoto(id: string, user: AuthUser, url: string) {
    const doc = await this.findOne(id, user);
    doc.photoUrls = [...(doc.photoUrls || []), url];
    if (doc.signedAt) this.clearSignature(doc);
    await doc.save();
    return doc;
  }

  async remove(id: string, user: AuthUser) {
    const doc = await this.findOne(id, user);
    await this.model.findByIdAndDelete(id).exec();
    return doc;
  }

  // Foreman signs the day: name + time. Workers cannot sign.
  async sign(id: string, user: AuthUser) {
    if (user.role === UserRole.Worker) {
      throw new ForbiddenException("Only a foreman or admin can sign");
    }
    const doc = await this.findOne(id, user);
    const me = await this.userModel
      .findById(this.userId(user))
      .select("name email")
      .lean()
      .catch(() => null);
    doc.signedByUserId = this.userId(user) || null;
    doc.signedByName = me?.name || me?.email || user.name || user.email || "";
    doc.signedAt = new Date();
    await doc.save();
    return doc;
  }

  async unsign(id: string, user: AuthUser) {
    if (user.role === UserRole.Worker) {
      throw new ForbiddenException("Only a foreman or admin can unsign");
    }
    const doc = await this.findOne(id, user);
    this.clearSignature(doc);
    await doc.save();
    return doc;
  }

  private clearSignature(doc: DagbokDocument) {
    doc.signedByUserId = null;
    doc.signedByName = "";
    doc.signedAt = null;
  }

  // Suggested values for a new day: weather at the project's address and who
  // was on site according to the shifts. Every part is best-effort.
  async prefill(user: AuthUser, projectId: string, date: string) {
    const companyId = this.resolveCompanyId(user);
    if (!projectId || !DATE_RE.test(date || "")) {
      throw new BadRequestException("projectId and date (YYYY-MM-DD) required");
    }
    const project = await this.projectOf(projectId, companyId);
    const lat = project.locationLatitude;
    const lng = project.locationLongitude;
    const [weather, shifts] = await Promise.all([
      typeof lat === "number" && typeof lng === "number"
        ? fetchDayWeather(lat, lng, date)
        : Promise.resolve(null),
      this.shiftModel
        .find({ projectId, shiftDate: date })
        .select("workerId durationMs manualDurationMs")
        .lean(),
    ]);
    const ids = [...new Set(shifts.map((s) => String(s.workerId)))];
    const users = ids.length
      ? await this.userModel
          .find({ _id: { $in: ids } })
          .select("name email")
          .lean()
      : [];
    const names = new Map(
      users.map((u) => [String(u._id), u.name || u.email || ""]),
    );
    const crew = crewFromShifts(shifts, names);
    return {
      weather: weather?.weather || "",
      temperature: weather?.temperature || "",
      crewCount: crew.crewCount,
      personnel: crew.personnel,
    };
  }

  // ---- PDF ----------------------------------------------------------------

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

  private async pdfData(
    companyId: string,
    projectId: string,
    from?: string,
    to?: string,
  ): Promise<DagbokPdfData> {
    const project = await this.projectOf(projectId, companyId);
    const filter: Record<string, unknown> = { companyId, projectId };
    if (from && DATE_RE.test(from)) filter.date = { $gte: from };
    if (to && DATE_RE.test(to))
      filter.date = { ...((filter.date as object) || {}), $lte: to };
    const [entries, company] = await Promise.all([
      this.model.find(filter).sort({ date: 1, createdAt: 1 }).lean(),
      this.companyModel.findById(companyId).select("name logoUrl").lean(),
    ]);
    const dates = entries
      .map((e) => e.date)
      .filter(Boolean)
      .sort();
    return {
      companyName: company?.name || "",
      logoUrl: this.absUrl(company?.logoUrl),
      projectName: project.name || "",
      projectAddress: project.location || "",
      from: from || dates[0] || "",
      to: to || dates[dates.length - 1] || "",
      generatedAt: stockholmStamp(new Date()),
      entries: entries.map((e) => ({
        date: e.date,
        weather: e.weather,
        temperature: e.temperature,
        crewCount: e.crewCount,
        personnel: e.personnel,
        workPerformed: e.workPerformed,
        deviations: e.deviations,
        hinder: e.hinder,
        materials: e.materials,
        notes: e.notes,
        photoUrls: (e.photoUrls || []).map((u) => this.absUrl(u)),
        signedByName: e.signedByName,
        signedAt: e.signedAt ? stockholmStamp(new Date(e.signedAt)) : "",
      })),
    };
  }

  private async render(data: DagbokPdfData) {
    const browser = await launchForInvoicePdf();
    try {
      const page = await browser.newPage();
      await page.setContent(buildDagbokHtml(data), {
        waitUntil: "load",
        timeout: 30000,
      });
      return Buffer.from(
        await page.pdf({ format: "A4", printBackground: true }),
      );
    } finally {
      await browser.close();
    }
  }

  async pdf(user: AuthUser, projectId: string, from?: string, to?: string) {
    const companyId = this.resolveCompanyId(user);
    const data = await this.pdfData(companyId, projectId, from, to);
    return { data, file: await this.render(data) };
  }

  // ---- Client (beställare) link ------------------------------------------

  private shareUrl(token: string) {
    const base = (
      this.config.get<string>("ADMIN_APP_URL") ||
      this.config.get<string>("WEB_APP_URL") ||
      "https://admin.byggexp.se"
    ).replace(/\/$/, "");
    return `${base}/dagbok/${token}`;
  }

  async getShare(user: AuthUser, projectId: string) {
    const companyId = this.resolveCompanyId(user);
    await this.projectOf(projectId, companyId);
    const share = await this.shareModel
      .findOne({ projectId, companyId })
      .lean();
    return share ? { url: this.shareUrl(share.token) } : { url: null };
  }

  async createShare(user: AuthUser, projectId: string) {
    if (user.role === UserRole.Worker) {
      throw new ForbiddenException("Only a foreman or admin can share");
    }
    const companyId = this.resolveCompanyId(user);
    await this.projectOf(projectId, companyId);
    const existing = await this.shareModel
      .findOne({ projectId, companyId })
      .lean();
    if (existing) return { url: this.shareUrl(existing.token) };
    const token = randomBytes(18).toString("base64url");
    await this.shareModel.create({
      companyId,
      projectId,
      token,
      createdByUserId: this.userId(user) || null,
    });
    return { url: this.shareUrl(token) };
  }

  async removeShare(user: AuthUser, projectId: string) {
    if (user.role === UserRole.Worker) {
      throw new ForbiddenException("Only a foreman or admin can stop sharing");
    }
    const companyId = this.resolveCompanyId(user);
    await this.shareModel.deleteOne({ projectId, companyId });
    return { url: null };
  }

  private async shareByToken(token: string) {
    const share = token
      ? await this.shareModel.findOne({ token }).lean()
      : null;
    if (!share) throw new NotFoundException("Link not found");
    return share;
  }

  // What the client sees: project, company and the days (no internal ids).
  async publicView(token: string) {
    const share = await this.shareByToken(token);
    const data = await this.pdfData(share.companyId, share.projectId);
    return {
      companyName: data.companyName,
      logoUrl: data.logoUrl,
      projectName: data.projectName,
      projectAddress: data.projectAddress,
      entries: [...data.entries].reverse(),
    };
  }

  async publicPdf(token: string) {
    const share = await this.shareByToken(token);
    const data = await this.pdfData(share.companyId, share.projectId);
    return { data, file: await this.render(data) };
  }

  private assertCanAccess(doc: DagbokDocument, user: AuthUser) {
    if (!user.companyId || String(doc.companyId) !== String(user.companyId)) {
      throw new ForbiddenException(
        "You do not have access to this diary entry",
      );
    }
  }
}
