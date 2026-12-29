import { existsSync } from "fs";
import { readFile } from "fs/promises";
import * as path from "path";
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { Model } from "mongoose";
import { User, UserDocument, UserRole } from "../users/schemas/user.schema";
import { Company, CompanyDocument } from "../company/schemas/company.schema";
import { launchForInvoicePdf } from "../invoices/puppeteer-launch";
import { buildPayslipHtml } from "./templates/payslip-pdf.template";
import { computeLineAmounts, computeRunTotals } from "./payroll-math";
import {
  LonebeskedError,
  LonebeskedRowInput,
  computeLonebesked,
  payOut,
} from "./lonebesked";
import { LEGACY_TYPE_CODES, Loneart } from "./lonearter";
import { LoneartService } from "./loneart.service";
import { resolveModules } from "../company/modules";
import { TaxTableService } from "./tax-table.service";
import { Project, ProjectDocument } from "../projects/schemas/project.schema";
import { AgiEmployee, agiProblems, buildAgiXml, mergeEmployees } from "./agi";
import {
  birthYearFromPersonalNumber,
  EMPLOYER_FEE_GENERAL,
  employerFeeFor,
  runPayDate,
} from "./employer-fee";
import {
  CreatePayrollRunDto,
  LonebeskedDto,
  LonebeskedPreviewDto,
  ManualPayrollItemDto,
  ManualPayrollRunDto,
} from "./dto/create-payroll-run.dto";
import {
  ENTERED_BASIS,
  PayrollLine,
  PayrollRun,
  PayrollRunDocument,
  PayrollStatus,
} from "./schemas/payroll-run.schema";

type AuthUser = {
  role: UserRole;
  companyId?: string | null;
  userId?: string;
};

const round2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;

@Injectable()
export class PayrollService {
  constructor(
    @InjectModel(PayrollRun.name)
    private payrollModel: Model<PayrollRunDocument>,
    @InjectModel(User.name) private userModel: Model<UserDocument>,
    @InjectModel(Company.name) private companyModel: Model<CompanyDocument>,
    @InjectModel(Project.name) private projectModel: Model<ProjectDocument>,
    private readonly taxTableService: TaxTableService,
    private readonly loneartService: LoneartService,
  ) {}

  // A per-worker lönespecifikation PDF for one line of a run.
  async buildPayslipPdf(
    id: string,
    userId: string,
    user: AuthUser,
  ): Promise<Buffer> {
    const run = await this.findOne(id, user);
    const line = (run.lines || []).find(
      (l) => String(l.userId) === String(userId),
    );
    if (!line) {
      throw new NotFoundException("No payslip for that worker in this run");
    }
    const [company, worker, sameYear] = await Promise.all([
      this.companyModel
        .findById(run.companyId)
        .select(
          "name orgNumber address city phone email website logoUrl country vatNumber",
        )
        .lean()
        .exec(),
      this.userModel
        .findOne({ _id: userId, companyId: run.companyId })
        .select("payrollEmployeeId homeAddress")
        .lean()
        .exec(),
      this.payrollModel
        .find({
          companyId: run.companyId,
          "lines.userId": String(userId),
          status: { $in: [PayrollStatus.Approved, PayrollStatus.Paid] },
        })
        .select("paidAt payDate periodTo lines.userId lines.amount lines.tax")
        .lean()
        .exec(),
    ]);
    // Ack. bruttolön / preliminärskatt: this year's approved or paid runs up
    // to this pay date, plus this payslip (Fortnox prints both).
    const payDate = runPayDate(run);
    let ytdGross = Number(line.amount) || 0;
    let ytdTax = Number(line.tax) || 0;
    for (const r of sameYear) {
      if (String(r._id) === String(run._id)) continue;
      const d = runPayDate(r);
      if (d.slice(0, 4) !== payDate.slice(0, 4) || d > payDate) continue;
      for (const l of r.lines || []) {
        if (String(l.userId) !== String(userId)) continue;
        ytdGross += Number(l.amount) || 0;
        ytdTax += Number(l.tax) || 0;
      }
    }

    const html = buildPayslipHtml({
      companyName: company?.name,
      orgNumber: company?.orgNumber,
      address: company?.address,
      city: company?.city,
      phone: company?.phone,
      email: company?.email,
      website: company?.website,
      country: company?.country,
      vatNumber: company?.vatNumber,
      logoDataUrl: await logoDataUrl(company?.logoUrl),
      employeeNo: worker?.payrollEmployeeId || "",
      employeeAddress: worker?.homeAddress || "",
      payDate,
      ytdGross: round2(ytdGross),
      ytdTax: round2(ytdTax),
      periodFrom: run.periodFrom,
      periodTo: run.periodTo,
      taxRate: run.taxRate,
      employerRate: run.employerRate,
      line,
    });

    const browser = await launchForInvoicePdf();
    try {
      const page = await browser.newPage();
      await page.setContent(html, { waitUntil: "load" });
      return Buffer.from(
        await page.pdf({ format: "A4", printBackground: true }),
      );
    } finally {
      await browser.close();
    }
  }

  async create(
    dto: CreatePayrollRunDto,
    user: AuthUser,
  ): Promise<PayrollRunDocument> {
    const companyId = this.resolveCompanyId(user);

    // Authoritative rates come from each worker's stored hourlyRate; the
    // client-provided rate is only a fallback. Only workers in this company
    // count, so a payroll run can never pull in another tenant's people.
    const ids = [...new Set(dto.lines.map((l) => String(l.userId)))];
    const users = await this.userModel
      .find({ _id: { $in: ids }, companyId })
      .select("name hourlyRate taxTable taxColumn")
      .exec();
    const byId = new Map(users.map((u) => [String(u._id), u]));

    const taxRate = dto.taxRate ?? 30;
    const employerRate = EMPLOYER_FEE_GENERAL;

    const lines = await Promise.all(
      dto.lines
        .filter((l) => byId.has(String(l.userId)))
        .map(async (l) => {
          const u = byId.get(String(l.userId));
          const rate = round2(u?.hourlyRate ?? l.rate ?? 0);
          const hours = round2(l.hours);
          const multiplier =
            Number(l.multiplier) > 0 ? Number(l.multiplier) : 1;
          const { gross, tax: pctTax } = computeLineAmounts(
            hours,
            rate,
            multiplier,
            taxRate,
          );
          const { tax, ...taxBasis } = await this.taxFor(
            u,
            gross,
            pctTax,
            taxRate,
            dto.periodTo,
          );
          const net = round2(gross - tax);
          return {
            userId: String(l.userId),
            name: u?.name || l.name || "",
            hours,
            rate,
            multiplier,
            hourType: l.hourType || "normal",
            amount: gross,
            tax,
            net,
            ...taxBasis,
          };
        }),
    );

    if (!lines.length) {
      throw new BadRequestException(
        "No matching workers for this company in the payroll run",
      );
    }
    const feeLines = await this.withEmployerFees(
      lines,
      companyId,
      dto.periodTo,
      null,
    );

    const run = new this.payrollModel({
      companyId,
      periodFrom: dto.periodFrom,
      periodTo: dto.periodTo,
      basis: dto.basis || "planned",
      projectId: dto.projectId || null,
      status: PayrollStatus.Draft,
      ...runFigures(feeLines, taxRate, employerRate),
      createdByUserId: user.userId || null,
    });
    return run.save();
  }

  // ---- Manual run (Löner → Ny lönekörning) ---------------------------------
  // For companies without the shifts module: the admin enters hours per hour
  // type, månadslön and other rows per worker. Stored as an ordinary run
  // (basis "manual", one line per worker with its rows in `items`), so the
  // payslip, AGI and exports work unchanged.

  async createManual(
    dto: ManualPayrollRunDto,
    user: AuthUser,
  ): Promise<PayrollRunDocument> {
    const companyId = this.resolveCompanyId(user);
    await this.assertPayrollEnabled(companyId);
    const taxRate = dto.taxRate ?? 30;
    const employerRate = EMPLOYER_FEE_GENERAL;
    const lines = await this.withEmployerFees(
      await this.buildManualLines(dto, companyId, taxRate, []),
      companyId,
      dto.payDate || dto.periodTo,
      null,
    );
    const run = new this.payrollModel({
      companyId,
      periodFrom: dto.periodFrom,
      periodTo: dto.periodTo,
      payDate: dto.payDate || null,
      basis: ENTERED_BASIS,
      projectId: null,
      status: PayrollStatus.Draft,
      ...runFigures(lines, taxRate, employerRate),
      createdByUserId: user.userId || null,
    });
    return run.save();
  }

  // Replace the rows of a manual draft and recompute everything.
  async updateManual(
    id: string,
    dto: ManualPayrollRunDto,
    user: AuthUser,
  ): Promise<PayrollRunDocument> {
    const run = await this.findOne(id, user);
    if (run.basis !== ENTERED_BASIS) {
      throw new BadRequestException("Only manual payroll runs can be edited");
    }
    if (run.status !== PayrollStatus.Draft) {
      throw new BadRequestException("Only a draft payroll run can be edited");
    }
    await this.assertPayrollEnabled(run.companyId);
    const taxRate = dto.taxRate ?? run.taxRate ?? 30;
    // Workers already in the run stay editable even if erased since.
    const lines = await this.withEmployerFees(
      await this.buildManualLines(
        dto,
        run.companyId,
        taxRate,
        (run.lines || []).map((l) => String(l.userId)),
      ),
      run.companyId,
      runPayDate({
        paidAt: run.paidAt,
        payDate: dto.payDate ?? run.payDate,
        periodTo: dto.periodTo,
      }),
      String(run._id),
    );
    // Write only if it is still a manual draft of this company — an approve
    // or delete in between wins instead of being overwritten.
    const updated = await this.payrollModel
      .findOneAndUpdate(
        {
          _id: run._id,
          companyId: run.companyId,
          basis: ENTERED_BASIS,
          status: PayrollStatus.Draft,
        },
        {
          $set: {
            periodFrom: dto.periodFrom,
            periodTo: dto.periodTo,
            ...(dto.payDate ? { payDate: dto.payDate } : {}),
            ...runFigures(
              lines,
              taxRate,
              run.employerRate ?? EMPLOYER_FEE_GENERAL,
            ),
          },
        },
        { new: true },
      )
      .exec();
    if (!updated) {
      throw new ConflictException(
        "The payroll run changed meanwhile — reload and try again",
      );
    }
    return updated;
  }

  private async buildManualLines(
    dto: ManualPayrollRunDto,
    companyId: string,
    taxRate: number,
    keepUserIds: string[],
  ) {
    if (dto.periodFrom > dto.periodTo) {
      throw new BadRequestException("periodFrom must be before periodTo");
    }
    if (dto.periodFrom.slice(0, 7) !== dto.periodTo.slice(0, 7)) {
      throw new BadRequestException("The period must be within one month");
    }
    const ids = dto.employees.map((e) => String(e.userId));
    if (new Set(ids).size !== ids.length) {
      throw new BadRequestException("A worker can only appear once per run");
    }
    const users = await this.userModel
      .find({
        _id: { $in: ids },
        companyId,
        $or: [{ erasedAt: null }, { _id: { $in: keepUserIds } }],
      })
      .select("name hourlyRate taxTable taxColumn oneTimeTaxPercent")
      .exec();
    const byId = new Map(users.map((u) => [String(u._id), u]));
    const unknown = ids.filter((uid) => !byId.has(uid));
    if (unknown.length) {
      throw new BadRequestException("Unknown worker in the payroll run");
    }
    const lonearter = await this.loneartService.list(companyId);

    const lines: PayrollLine[] = [];
    for (const e of dto.employees) {
      const u = byId.get(String(e.userId))!;
      const line = await this.priceLine(
        u,
        e.items,
        dto.payDate || dto.periodTo,
        taxRate,
        lonearter,
      );
      if (line) lines.push(line);
      // «Skapa även tomma lönebesked» (owner 14.12): a worker sent with no
      // rows gets an empty lönebesked to fill in, as in Fortnox.
      else if (!e.items?.length) lines.push(emptyLine(u));
    }
    if (!lines.length) {
      throw new BadRequestException("Enter hours or an amount for a worker");
    }
    return lines;
  }

  // ---- Lönebesked (Lön block 1) ---------------------------------------------

  // One worker's rows → a priced run line (tax, skattefritt, avdrag, net).
  // Null when no row carries anything.
  private async priceLine(
    u: {
      _id: unknown;
      name?: string;
      hourlyRate?: number | null;
      taxTable?: number | null;
      taxColumn?: number | null;
      oneTimeTaxPercent?: number | null;
    },
    items: ManualPayrollItemDto[],
    periodTo: string,
    taxRate: number,
    lonearter: Loneart[],
  ): Promise<PayrollLine | null> {
    const hourlyRate = Number(u.hourlyRate) || 0;
    const oneTimeTaxPercent = u.oneTimeTaxPercent ?? 30;
    let t: ReturnType<typeof computeLonebesked>;
    try {
      t = computeLonebesked(toRowInputs(items, hourlyRate), {
        lonearter,
        hourlyRate,
        year: Number(String(periodTo).slice(0, 4)),
        oneTimeTaxPercent,
      });
    } catch (err) {
      if (!(err instanceof LonebeskedError)) throw err;
      if (err.message.startsWith("price-missing")) {
        throw new BadRequestException(`Hourly rate is missing (${u.name})`);
      }
      throw new BadRequestException(
        `Unknown löneart ${err.message.split(":")[1]} (${u.name})`,
      );
    }
    if (!t.rows.length) return null;
    if (t.gross < 0) {
      throw new BadRequestException(
        `Gross salary cannot be negative (${u.name})`,
      );
    }
    // Procentavdrag is whole kronor, rounded down, like Skatteverket's
    // tables (owner 21.12: Juri 31 % of 33 640,87 = 10 428, not 10 428,67).
    const pctTax = Math.floor(
      computeLineAmounts(t.tableBase, 1, 1, taxRate).tax + 1e-9,
    );
    const { tax: tableTax, ...taxBasis } = await this.taxFor(
      u,
      t.tableBase,
      pctTax,
      taxRate,
      periodTo,
    );
    const { tax, net, rounding } = payOut(t, tableTax);
    const hourRows = t.rows.filter(
      (r) => r.unit === "tim" && r.kind === "gross",
    );
    const codes = [...new Set(t.rows.map((r) => r.code))];
    const legacy = Object.entries(LEGACY_TYPE_CODES).find(
      ([, c]) => c === codes[0],
    )?.[0];
    return {
      userId: String(u._id),
      name: u.name || "",
      hours: t.hours,
      rate: (hourRows.find((r) => r.code === "11") || hourRows[0])?.price ?? 0,
      multiplier: 1,
      hourType: codes.length === 1 ? legacy || codes[0] : "mixed",
      amount: t.gross,
      tax,
      net,
      items: t.rows,
      benefits: t.benefits,
      benefitsCar: t.benefitsCar,
      taxFree: t.taxFree,
      netDeductions: t.netDeductions,
      oneTimeTax: t.oneTimeTax,
      extraTax: t.extraTax,
      rounding,
      feeBasis: t.feeBasis,
      vacationBasis: t.vacationBasis,
      agi050: t.agi050,
      agi051: t.agi051,
      oneTimeTaxPercent,
      status: "draft",
      ...taxBasis,
    } as PayrollLine;
  }

  // The lönebesked as it would be, without saving (live summary in the form).
  async previewLonebesked(dto: LonebeskedPreviewDto, user: AuthUser) {
    const companyId = this.resolveCompanyId(user);
    const u = await this.userModel
      .findOne({ _id: dto.userId, companyId })
      .select("name hourlyRate taxTable taxColumn oneTimeTaxPercent")
      .exec();
    if (!u) throw new NotFoundException("Unknown worker");
    const line = await this.priceLine(
      u,
      dto.items,
      dto.periodTo,
      30,
      await this.loneartService.list(companyId),
    );
    if (!line) return null;
    const [withFee] = await this.withEmployerFees(
      [line],
      companyId,
      dto.periodTo,
      null,
    );
    return withFee;
  }

  // Replace one worker's rows in a draft run (any basis) and recompute.
  async updateLonebesked(
    id: string,
    userId: string,
    dto: LonebeskedDto,
    user: AuthUser,
  ): Promise<PayrollRunDocument> {
    const { items } = dto;
    const run = await this.findOne(id, user);
    if (run.status !== PayrollStatus.Draft) {
      throw new BadRequestException("Only a draft payroll run can be edited");
    }
    const idx = (run.lines || []).findIndex(
      (l) => String(l.userId) === String(userId),
    );
    if (idx < 0) throw new NotFoundException("No payslip for that worker");
    const u = await this.userModel
      .findOne({ _id: userId, companyId: run.companyId })
      .select("name hourlyRate taxTable taxColumn oneTimeTaxPercent")
      .exec();
    if (!u) throw new NotFoundException("Unknown worker");
    const line = await this.priceLine(
      u,
      items,
      runPayDate(run),
      run.taxRate ?? 30,
      await this.loneartService.list(run.companyId),
    );
    const old = run.lines[idx];
    if (!line && items?.length) {
      throw new BadRequestException("Enter hours or an amount for a worker");
    }
    // All rows removed: the lönebesked stays, empty (like Fortnox).
    const priced = line ?? emptyLine(u);
    priced.comment = (dto.comment ?? old.comment ?? "").trim();
    priced.message = (dto.message ?? old.message ?? "").trim();
    const plain = run.lines.map((l, i) =>
      i === idx
        ? priced
        : ((l as unknown as { toObject?: () => PayrollLine }).toObject?.() ??
          l),
    );
    const lines = await this.withEmployerFees(
      plain,
      run.companyId,
      runPayDate(run),
      String(run._id),
    );
    const updated = await this.payrollModel
      .findOneAndUpdate(
        {
          _id: run._id,
          companyId: run.companyId,
          status: PayrollStatus.Draft,
          updatedAt: (run as unknown as { updatedAt: Date }).updatedAt,
        },
        {
          $set: runFigures(
            lines,
            run.taxRate ?? 30,
            run.employerRate ?? EMPLOYER_FEE_GENERAL,
          ),
        },
        { new: true },
      )
      .exec();
    if (!updated) {
      throw new ConflictException(
        "The payroll run changed meanwhile — reload and try again",
      );
    }
    return updated;
  }

  // «Markera klar» / back to utkast for one lönebesked of a draft run.
  // «Radera» on a lönebesked (owner 14.12, like Fortnox): the worker leaves a
  // draft run; the last one cannot go (delete the run instead).
  async removeLonebesked(
    id: string,
    userId: string,
    user: AuthUser,
  ): Promise<PayrollRunDocument> {
    const run = await this.findOne(id, user);
    if (run.status !== PayrollStatus.Draft) {
      throw new BadRequestException("Only a draft payroll run can be edited");
    }
    const rest = (run.lines || [])
      .filter((l) => String(l.userId) !== String(userId))
      .map(
        (l) =>
          (l as unknown as { toObject?: () => PayrollLine }).toObject?.() ?? l,
      );
    if (rest.length === run.lines.length) {
      throw new NotFoundException("No payslip for that worker");
    }
    if (!rest.length) {
      throw new BadRequestException(
        "The last lönebesked cannot be removed — delete the payroll run",
      );
    }
    const lines = await this.withEmployerFees(
      rest,
      run.companyId,
      runPayDate(run),
      String(run._id),
    );
    const updated = await this.payrollModel
      .findOneAndUpdate(
        {
          _id: run._id,
          companyId: run.companyId,
          status: PayrollStatus.Draft,
          updatedAt: (run as unknown as { updatedAt: Date }).updatedAt,
        },
        {
          $set: runFigures(
            lines,
            run.taxRate ?? 30,
            run.employerRate ?? EMPLOYER_FEE_GENERAL,
          ),
        },
        { new: true },
      )
      .exec();
    if (!updated) {
      throw new ConflictException(
        "The payroll run changed meanwhile — reload and try again",
      );
    }
    return updated;
  }

  async setLonebeskedStatus(
    id: string,
    userId: string,
    status: "draft" | "ready",
    user: AuthUser,
  ): Promise<PayrollRunDocument> {
    const run = await this.findOne(id, user);
    if (run.status !== PayrollStatus.Draft) {
      throw new BadRequestException("Only a draft payroll run can be edited");
    }
    const updated = await this.payrollModel
      .findOneAndUpdate(
        {
          _id: run._id,
          companyId: run.companyId,
          status: PayrollStatus.Draft,
          "lines.userId": String(userId),
        },
        { $set: { "lines.$.status": status } },
        { new: true },
      )
      .exec();
    if (!updated) throw new NotFoundException("No payslip for that worker");
    return updated;
  }

  // Prefer the worker's Skatteverket tax table when set (and available);
  // otherwise fall back to the flat percentage. Tax tables are per income
  // year: the year the period ends in. Also returns which basis was used, so
  // the payslip can print it.
  private async taxFor(
    u: { taxTable?: number | null; taxColumn?: number | null } | undefined,
    gross: number,
    pctTax: number,
    taxRate: number,
    periodTo: string,
  ): Promise<{
    tax: number;
    taxTable: number | null;
    taxColumn: number | null;
    taxPercent: number | null;
  }> {
    const tableTax = await this.taxTableService.lookupMonthlyTax(
      u?.taxTable,
      u?.taxColumn,
      gross,
      Number(String(periodTo).slice(0, 4)) || undefined,
    );
    if (tableTax == null) {
      return {
        tax: pctTax,
        taxTable: null,
        taxColumn: null,
        taxPercent: taxRate,
      };
    }
    return {
      tax: round2(tableTax),
      taxTable: Number(u?.taxTable),
      taxColumn: Number(u?.taxColumn),
      taxPercent: null,
    };
  }

  // Age-based arbetsgivaravgift per line (general rate when the personnummer
  // is missing). The youth cap is per worker and calendar month, so pay the
  // worker already has in earlier runs paid out the same month counts first.
  // runId = this run when it already exists (only runs created before it
  // count, so two runs never both claim the same reduced part).
  private async withEmployerFees<
    T extends { userId: string; amount: number; feeBasis?: number | null },
  >(
    lines: T[],
    companyId: string,
    payDate: string,
    runId: string | null,
  ): Promise<Array<T & { employerRate: number; employerFee: number }>> {
    const ids = [...new Set(lines.map((l) => String(l.userId)))];
    const ym = payDate.slice(0, 7);
    const monthStart = new Date(`${ym}-01T00:00:00.000Z`);
    const nextMonth = new Date(monthStart);
    nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1);
    const [users, others] = await Promise.all([
      this.userModel
        .find({ _id: { $in: ids }, companyId })
        .select("+personalNumber")
        .lean()
        .exec(),
      this.payrollModel
        .find({
          companyId,
          ...(runId ? { _id: { $lt: runId } } : {}),
          "lines.userId": { $in: ids },
          $or: [
            { paidAt: { $gte: monthStart, $lt: nextMonth } },
            { paidAt: null, periodTo: { $gte: `${ym}-01`, $lte: `${ym}-31` } },
            { paidAt: null, payDate: { $gte: `${ym}-01`, $lte: `${ym}-31` } },
          ],
        })
        .select(
          "paidAt payDate periodTo lines.userId lines.amount lines.feeBasis",
        )
        .lean()
        .exec(),
    ]);
    const pn = new Map(
      users.map((u) => [String(u._id), u.personalNumber || ""]),
    );
    const prior = new Map<string, number>();
    for (const r of others) {
      if (runPayDate(r).slice(0, 7) !== ym) continue;
      for (const l of r.lines || []) {
        const key = String(l.userId);
        prior.set(key, (prior.get(key) || 0) + feeBase(l));
      }
    }
    return lines.map((l) => {
      const key = String(l.userId);
      const birthYear = birthYearFromPersonalNumber(pn.get(key), payDate);
      const { rate, fee } = employerFeeFor(
        feeBase(l),
        birthYear,
        payDate,
        prior.get(key) || 0,
      );
      // Two lines of one worker in the same run share the cap too.
      prior.set(key, (prior.get(key) || 0) + feeBase(l));
      return { ...l, employerRate: rate, employerFee: fee };
    });
  }

  // Manual runs belong to the payroll module (sold without shifts).
  private async assertPayrollEnabled(companyId: string): Promise<void> {
    const company = await this.companyModel
      .findById(companyId)
      .select("plan moduleOverrides")
      .lean()
      .exec();
    if (!company || !resolveModules(company).enabled.includes("payroll")) {
      throw new ForbiddenException("The payroll module is not enabled");
    }
  }

  async findAll(user: AuthUser): Promise<PayrollRun[]> {
    if (!user.companyId) {
      return [];
    }
    return this.payrollModel
      .find({ companyId: user.companyId })
      .sort({ createdAt: -1 })
      .exec();
  }

  async findOne(id: string, user: AuthUser): Promise<PayrollRunDocument> {
    const run = await this.payrollModel.findById(id).exec();
    if (!run) {
      throw new NotFoundException(`Payroll run "${id}" not found`);
    }
    this.assertCanAccess(run, user);
    return run;
  }

  async setStatus(
    id: string,
    user: AuthUser,
    status: PayrollStatus,
  ): Promise<PayrollRunDocument> {
    const run = await this.findOne(id, user);
    if (run.status === PayrollStatus.Paid && status !== PayrollStatus.Paid) {
      throw new BadRequestException("A paid payroll run cannot be changed");
    }
    if (status === PayrollStatus.Draft && run.status !== PayrollStatus.Draft) {
      throw new BadRequestException(
        "Use reopen to turn an approved run back into a draft",
      );
    }
    run.status = status;
    if (status === PayrollStatus.Approved) {
      run.approvedAt = run.approvedAt || new Date();
    } else if (status === PayrollStatus.Paid) {
      run.approvedAt = run.approvedAt || new Date();
      run.paidAt = run.paidAt || new Date();
      await this.refreshEmployerFees(run);
    } else if (status === PayrollStatus.Draft) {
      run.approvedAt = null;
      run.paidAt = null;
    }
    await run.save();
    return run;
  }

  // Fee rules follow the actual pay date: once paid, recompute every line's
  // fee (and the run totals) with paidAt instead of the period end.
  private async refreshEmployerFees(run: PayrollRunDocument): Promise<void> {
    const plain = (run.lines || []).map((l) => ({
      userId: String(l.userId),
      amount: Number(l.amount) || 0,
      feeBasis: l.feeBasis ?? null,
    }));
    const fees = await this.withEmployerFees(
      plain,
      run.companyId,
      runPayDate(run),
      String(run._id),
    );
    run.lines.forEach((l, i) => {
      l.employerRate = fees[i].employerRate;
      l.employerFee = fees[i].employerFee;
    });
    const totals = computeRunTotals(
      run.lines,
      run.employerRate ?? EMPLOYER_FEE_GENERAL,
    );
    run.employerContribution = totals.employerContribution;
    run.totalEmployerCost = totals.totalEmployerCost;
  }

  // Explicit action: an approved (not paid) run back to draft.
  async reopen(id: string, user: AuthUser): Promise<PayrollRunDocument> {
    const run = await this.findOne(id, user);
    if (run.status !== PayrollStatus.Approved) {
      throw new BadRequestException("Only an approved payroll run can reopen");
    }
    run.status = PayrollStatus.Draft;
    run.approvedAt = null;
    run.paidAt = null;
    await run.save();
    return run;
  }

  async remove(id: string, user: AuthUser): Promise<PayrollRun> {
    const run = await this.findOne(id, user);
    if (run.status === PayrollStatus.Paid) {
      throw new BadRequestException("A paid payroll run cannot be deleted");
    }
    await this.payrollModel.findByIdAndDelete(id).exec();
    return run;
  }

  private resolveCompanyId(user: AuthUser): string {
    if (!user.companyId) {
      throw new ForbiddenException("Your account is not attached to a company");
    }
    return user.companyId;
  }

  private assertCanAccess(run: PayrollRunDocument, user: AuthUser): void {
    if (!user.companyId || String(run.companyId) !== String(user.companyId)) {
      throw new ForbiddenException(
        "You do not have access to this payroll run",
      );
    }
  }

  // ---- AGI (arbetsgivardeklaration) ----------------------------------------

  // Approved/paid runs whose pay went out in `period` (YYYYMM; paidAt, else
  // the end of the run period) → AGI rows, money summary and blocking problems.
  async agi(period: string, user: AuthUser) {
    const companyId = this.resolveCompanyId(user);
    if (!/^\d{6}$/.test(period || "")) {
      throw new BadRequestException("period must be YYYYMM");
    }
    const ym = `${period.slice(0, 4)}-${period.slice(4)}`;
    const runs = (
      await this.payrollModel
        .find({
          companyId,
          status: { $in: [PayrollStatus.Approved, PayrollStatus.Paid] },
        })
        .lean()
        .exec()
    ).filter((r) => runPayDate(r).slice(0, 7) === ym);
    const userIds = [
      ...new Set(runs.flatMap((r) => r.lines.map((l) => l.userId))),
    ];
    const projectIds = [
      ...new Set(runs.map((r) => r.projectId).filter(Boolean)),
    ];
    const [users, projects, company, me] = await Promise.all([
      this.userModel
        .find({ _id: { $in: userIds }, companyId })
        // Plain inclusive projection: «+personalNumber name» sent a literal
        // "+personalNumber" key to MongoDB, so the number never loaded and every
        // AGI failed with personalNumber problems (owner 29.12).
        .select("personalNumber name")
        .lean()
        .exec(),
      this.projectModel
        .find({ _id: { $in: projectIds }, companyId })
        .select("location")
        .lean()
        .exec(),
      this.companyModel.findById(companyId).lean().exec(),
      this.userModel.findById(user.userId).lean().exec(),
    ]);
    const pn = new Map(
      users.map((u) => [String(u._id), u.personalNumber || ""]),
    );
    const place = new Map(
      projects.map((p) => [String(p._id), splitAddress(p.location)]),
    );
    const rows: AgiEmployee[] = runs.flatMap((r) =>
      r.lines.map((l) => {
        const at = r.projectId ? place.get(String(r.projectId)) : undefined;
        return {
          personalNumber: pn.get(String(l.userId)) || "",
          name: l.name,
          gross: Number(l.amount) || 0,
          tax: Number(l.tax) || 0,
          benefitsOther: round2(
            (Number(l.benefits) || 0) - (Number(l.benefitsCar) || 0),
          ),
          benefitsCar: Number(l.benefitsCar) || 0,
          feeBasis: feeBase(l),
          carAllowance: !!l.agi050,
          travelAllowance: !!l.agi051,
          workplaceStreet: at?.street,
          workplaceCity: at?.city,
        };
      }),
    );
    const phone =
      me?.phoneNumber != null
        ? `${me.phoneAreaCode ? `+${me.phoneAreaCode} ` : ""}${me.phoneNumber}`
        : company?.phone || "";
    const input = {
      period,
      orgNumber: company?.orgNumber || "",
      createdAt: new Date(),
      contact: {
        name: me?.name || "",
        phone,
        email: me?.email || company?.email || "",
      },
      // An empty lönebesked (nothing paid, no 050/051) is not declared.
      employees: mergeEmployees(rows).filter(
        (e) =>
          e.gross ||
          e.tax ||
          e.benefitsOther ||
          e.benefitsCar ||
          e.carAllowance ||
          e.travelAllowance,
      ),
    };
    const sum = (f: (r: (typeof runs)[number]) => number) =>
      Math.round(runs.reduce((a, r) => a + (f(r) || 0), 0));
    // Employer fee per person on the month's merged pay, so the youth cap
    // (25 000 kr/month) holds across runs. Rate rules only change at month
    // boundaries, so the 1st of the month stands in for the pay date.
    const employerFee = Math.round(
      input.employees.reduce(
        (a, e) =>
          a +
          employerFeeFor(
            e.feeBasis ?? e.gross,
            birthYearFromPersonalNumber(e.personalNumber, `${ym}-01`),
            `${ym}-01`,
          ).fee,
        0,
      ),
    );
    return {
      input,
      problems: agiProblems(input),
      summary: {
        period,
        runs: runs.length,
        employees: input.employees.length,
        gross: sum((r) => r.totalGross),
        tax: sum((r) => r.totalTax),
        employerFee,
        toPay: sum((r) => r.totalTax) + employerFee,
      },
    };
  }

  async agiXml(period: string, user: AuthUser) {
    const { input, problems } = await this.agi(period, user);
    if (problems.length) {
      throw new BadRequestException({ message: "AGI is incomplete", problems });
    }
    return buildAgiXml(input);
  }
}

// Run-level totals stored on every run (hours grid and manual alike).
function runFigures(
  lines: Parameters<typeof computeRunTotals>[0],
  taxRate: number,
  employerRate: number,
) {
  const totals = computeRunTotals(lines, employerRate);
  return {
    lines,
    totalHours: totals.totalHours,
    totalAmount: totals.totalGross,
    taxRate,
    totalGross: totals.totalGross,
    totalTax: totals.totalTax,
    totalNet: totals.totalNet,
    employerRate,
    employerContribution: totals.employerContribution,
    totalEmployerCost: totals.totalEmployerCost,
  };
}

// "Storgatan 1, 741 30 Knivsta" → { street, city } (city without postcode).
function splitAddress(location?: string) {
  const parts = String(location || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length < 2) return undefined;
  const city = parts[parts.length - 1].replace(/^\d{3}\s?\d{2}\s*/, "").trim();
  return city ? { street: parts[0], city } : undefined;
}

// What arbetsgivaravgift is counted on: feeBasis on lönebesked lines, the
// gross on older lines.
function feeBase(l: { amount?: number; feeBasis?: number | null }): number {
  return typeof l.feeBasis === "number" ? l.feeBasis : Number(l.amount) || 0;
}

// Run rows (new: code; old: type) → lönebesked row inputs. Old hour rows
// without a rate keep using the worker's timlön, as they always did.
function toRowInputs(
  items: ManualPayrollItemDto[],
  hourlyRate: number,
): LonebeskedRowInput[] {
  return (items || []).map((i) => {
    if (i.code) {
      return {
        code: String(i.code),
        quantity: i.quantity ?? null,
        price: i.price ?? null,
        amount: i.amount ?? null,
        label: i.label,
        note: i.note,
        fromDate: i.fromDate,
        toDate: i.toDate,
        projectId: i.projectId,
      };
    }
    const code = LEGACY_TYPE_CODES[i.type || ""] || "135";
    const hourRow = ["normal", "overtime", "ob"].includes(i.type || "");
    return hourRow
      ? {
          code,
          quantity: i.hours ?? 0,
          price: i.rate ?? (hourlyRate || null),
          label: i.label,
        }
      : { code, amount: i.amount ?? 0, label: i.label };
  });
}

// Company logo as a data URL for the lönespec PDF (same lookup as invoices:
// stored under the app folder or public/). Remote URLs are left out.
async function logoDataUrl(logoUrl?: string | null): Promise<string> {
  if (!logoUrl || /^https?:\/\//.test(logoUrl)) return "";
  const rel = logoUrl.startsWith("/") ? logoUrl.slice(1) : logoUrl;
  for (const filePath of [
    path.join(process.cwd(), rel),
    path.join(process.cwd(), "public", rel),
  ]) {
    if (!existsSync(filePath)) continue;
    const buffer = await readFile(filePath);
    const ext = path.extname(filePath).slice(1) || "png";
    return `data:image/${ext};base64,${buffer.toString("base64")}`;
  }
  return "";
}

// A lönebesked without rows (all zero) — filled in afterwards.
function emptyLine(u: { _id: unknown; name?: string }): PayrollLine {
  return {
    userId: String(u._id),
    name: u.name || "",
    hours: 0,
    rate: 0,
    multiplier: 1,
    hourType: "mixed",
    amount: 0,
    tax: 0,
    net: 0,
    items: [],
    benefits: 0,
    benefitsCar: 0,
    taxFree: 0,
    netDeductions: 0,
    oneTimeTax: 0,
    extraTax: 0,
    rounding: 0,
    feeBasis: 0,
    vacationBasis: 0,
    agi050: false,
    agi051: false,
    status: "draft",
  } as unknown as PayrollLine;
}
