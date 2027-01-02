import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import ExcelJS from "exceljs";
import { Model } from "mongoose";
import { Company, CompanyDocument } from "../company/schemas/company.schema";
import {
  Expense,
  ExpenseDocument,
  ExpensePaidBy,
  ExpenseStatus,
} from "../expenses/schemas/expense.schema";
import { launchForInvoicePdf } from "../invoices/puppeteer-launch";
import { Project, ProjectDocument } from "../projects/schemas/project.schema";
import { User, UserDocument, UserRole } from "../users/schemas/user.schema";
import { buildKorjournal, KorjournalReport } from "./korjournal";
import { Shift, ShiftDocument, ShiftStatus } from "./schemas/shift.schema";
import { ShiftsService } from "./shifts.service";
import {
  buildKorjournalHtml,
  ESTIMATED_NOTE,
  GPS_NOTE,
  PRIVATE_LABEL,
  privateNote,
  sourceLabel,
  WORK_LABEL,
} from "./templates/korjournal-pdf.template";

type AuthUser = Parameters<ShiftsService["buildAccessibleShiftFilter"]>[0];

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const OBJECT_ID = /^[a-f\d]{24}$/i;
const MAX_PERIOD_DAYS = 366;

// "2026-11-27 21:05" in Swedish time — the PDF is read in Sweden.
const stockholmNow = () =>
  new Date().toLocaleString("sv-SE", {
    timeZone: "Europe/Stockholm",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });

export type KorjournalResult = KorjournalReport & {
  workerId: string;
  workerName: string;
  companyName: string;
  carRegNumber: string;
  carCo2GPerKm: number | null;
  from: string;
  to: string;
};

// Körjournal for one worker over a period: built from the same shifts that
// feed payroll (travelKm / trips), so the report and Bilersättning agree.
@Injectable()
export class KorjournalService {
  constructor(
    @InjectModel(Shift.name) private readonly shiftModel: Model<ShiftDocument>,
    @InjectModel(Project.name)
    private readonly projectModel: Model<ProjectDocument>,
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
    @InjectModel(Company.name)
    private readonly companyModel: Model<CompanyDocument>,
    @InjectModel(Expense.name)
    private readonly expenseModel: Model<ExpenseDocument>,
    private readonly shiftsService: ShiftsService,
  ) {}

  async get(
    user: AuthUser,
    workerIdParam: string | undefined,
    from: string,
    to: string,
  ): Promise<KorjournalResult> {
    if (!DATE.test(from || "") || !DATE.test(to || "") || from > to) {
      throw new BadRequestException("from/to must be YYYY-MM-DD, from ≤ to");
    }
    const days = (Date.parse(to) - Date.parse(from)) / 86_400_000;
    if (days > MAX_PERIOD_DAYS) {
      throw new BadRequestException(
        `The period can be at most ${MAX_PERIOD_DAYS} days`,
      );
    }
    if (!user.companyId) throw new NotFoundException("Worker not found");
    // A worker only ever gets their own körjournal.
    const isWorkerOnly = user.role === UserRole.Worker;
    const workerId = isWorkerOnly ? user.userId : workerIdParam;
    if (!workerId || !OBJECT_ID.test(workerId)) {
      throw new BadRequestException("workerId is required");
    }

    // Only people of the caller's own company — nobody else's name, car or
    // receipts leak through the report header.
    const worker = await this.userModel
      .findOne({ _id: workerId, companyId: user.companyId })
      .select("name companyId carRegNumber carCo2GPerKm")
      .lean()
      .exec();
    if (!worker) throw new NotFoundException("Worker not found");

    const access = await this.shiftsService.buildAccessibleShiftFilter(user, {
      workerId,
    });
    // Completed days only — the same days payroll pays Bilersättning for.
    const shifts = await this.shiftModel
      .find({
        $and: [
          access,
          {
            workerId,
            status: ShiftStatus.Completed,
            shiftDate: { $gte: from, $lte: to },
          },
        ],
      })
      .select("shiftDate projectId projectNameSnapshot travelKm trips")
      .lean()
      .exec();

    const projectIds = [
      ...new Set(
        shifts
          .map((s) => s.projectId)
          .filter(Boolean)
          .map(String),
      ),
    ];
    const projects = await this.projectModel
      .find({ _id: { $in: projectIds } })
      .select("location")
      .lean()
      .exec();
    const addressById = new Map(
      projects.map((p) => [String(p._id), p.location || ""]),
    );
    const company = await this.companyModel
      .findById(worker.companyId)
      .select("name")
      .lean()
      .exec();

    // Receipts the worker paid out of pocket (fuel, parking …) on the days
    // they drove, on projects the caller can see; rejected ones and foreign
    // currencies are left out so the sum is plain kronor owed.
    const kmDates = [
      ...new Set(
        shifts
          .filter((s) => (Number(s.travelKm) || 0) > 0 || s.trips?.length)
          .map((s) => s.shiftDate),
      ),
    ];
    const receipts = kmDates.length
      ? await this.expenseModel
          .find({
            companyId: user.companyId,
            userId: workerId,
            date: { $in: kmDates },
            projectId: { $in: projectIds },
            paidBy: ExpensePaidBy.Own,
            status: { $ne: ExpenseStatus.Rejected },
            currency: "SEK",
          })
          .select("amount")
          .lean()
          .exec()
      : [];
    const receiptsTotal = receipts.reduce(
      (sum, r) => sum + (Number(r.amount) || 0),
      0,
    );

    const co2 = worker.carCo2GPerKm ?? null;
    const report = buildKorjournal(
      shifts.map((s) => ({
        ...s,
        projectId: s.projectId && String(s.projectId),
      })),
      (id) => (id ? addressById.get(id) || "" : ""),
      co2,
      receiptsTotal,
    );
    return {
      ...report,
      workerId,
      workerName: worker.name || "",
      companyName: company?.name || "",
      carRegNumber: worker.carRegNumber || "",
      carCo2GPerKm: co2,
      from,
      to,
    };
  }

  // Körjournal of everyone the caller may see who drove in the period (the
  // admin's Körjournal page, owner 30.12): one report per person, the same
  // as the PDF / Excel, with the person on every row. A worker gets only
  // their own trips.
  async overview(user: AuthUser, from: string, to: string) {
    if (!DATE.test(from || "") || !DATE.test(to || "") || from > to) {
      throw new BadRequestException("from/to must be YYYY-MM-DD, from ≤ to");
    }
    if (!user.companyId) return this.emptyOverview(from, to);
    let workerIds: string[];
    if (user.role === UserRole.Worker) {
      workerIds = [user.userId];
    } else {
      const access = await this.shiftsService.buildAccessibleShiftFilter(
        user,
        {},
      );
      const ids = await this.shiftModel
        .distinct("workerId", {
          $and: [
            access,
            {
              status: ShiftStatus.Completed,
              shiftDate: { $gte: from, $lte: to },
              $or: [{ travelKm: { $gt: 0 } }, { "trips.0": { $exists: true } }],
            },
          ],
        })
        .exec();
      workerIds = ids.map(String).filter((id) => OBJECT_ID.test(id));
    }
    const reports: KorjournalResult[] = [];
    for (const id of workerIds) {
      try {
        const report = await this.get(user, id, from, to);
        if (report.rows.length) reports.push(report);
      } catch (err) {
        // Someone who left the company: their old shifts are not ours to show.
        if (!(err instanceof NotFoundException)) throw err;
      }
    }
    reports.sort((a, b) => a.workerName.localeCompare(b.workerName, "sv"));
    const rows = reports
      .flatMap((r) =>
        r.rows.map((row) => ({
          ...row,
          workerId: r.workerId,
          workerName: r.workerName,
        })),
      )
      .sort(
        (a, b) =>
          a.date.localeCompare(b.date) ||
          a.workerName.localeCompare(b.workerName, "sv"),
      );
    const sum = (pick: (r: KorjournalResult) => number) =>
      Math.round(reports.reduce((s, r) => s + (pick(r) || 0), 0) * 10) / 10;
    return {
      from,
      to,
      rows,
      totalKm: sum((r) => r.totalKm),
      gpsKm: sum((r) => r.gpsKm),
      manualKm: sum((r) => r.manualKm),
      overCount: reports.reduce((s, r) => s + r.overCount, 0),
      privateKm: sum((r) => r.privateKm),
    };
  }

  private emptyOverview(from: string, to: string) {
    return {
      from,
      to,
      rows: [],
      totalKm: 0,
      gpsKm: 0,
      manualKm: 0,
      overCount: 0,
      privateKm: 0,
    };
  }

  async pdf(
    user: AuthUser,
    workerId: string | undefined,
    from: string,
    to: string,
  ) {
    const data = await this.get(user, workerId, from, to);
    const html = buildKorjournalHtml({
      ...data,
      generatedAt: stockholmNow(),
    });
    const browser = await launchForInvoicePdf();
    try {
      const page = await browser.newPage();
      await page.setContent(html, { waitUntil: "load" });
      return {
        data,
        file: Buffer.from(
          await page.pdf({ format: "A4", printBackground: true }),
        ),
      };
    } finally {
      await browser.close();
    }
  }

  async xlsx(
    user: AuthUser,
    workerId: string | undefined,
    from: string,
    to: string,
  ) {
    const data = await this.get(user, workerId, from, to);
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("Körjournal");
    ws.addRow([`Körjournal — ${data.workerName}`]).font = {
      bold: true,
      size: 14,
    };
    ws.addRow([
      `Reg.nr ${data.carRegNumber || "—"} · ${data.from} – ${data.to}`,
    ]);
    ws.addRow([]);
    const showCo2 = data.totalCo2Kg !== null;
    // Typ (Tjänst / Privat) only when the period has a private trip.
    const showType = data.rows.some((r) => r.private);
    const header = ws.addRow([
      "Datum",
      ...(showType ? ["Typ"] : []),
      "Från",
      "Till",
      "Ärende",
      "Mätare start",
      "Mätare slut",
      "Km",
      "Källa",
      "GPS km",
      ...(showCo2 ? ["CO₂ kg"] : []),
    ]);
    header.font = { bold: true };
    for (const r of data.rows) {
      ws.addRow([
        r.date,
        ...(showType ? [r.private ? PRIVATE_LABEL : WORK_LABEL] : []),
        r.from,
        r.to,
        r.estimated ? `${r.purpose} *` : r.purpose,
        r.odometerStart,
        r.odometerEnd,
        r.km,
        sourceLabel(r),
        r.gpsKm,
        ...(showCo2 ? [r.co2Kg] : []),
      ]);
    }
    ws.addRow([
      "Totalt",
      ...(showType ? [""] : []),
      "",
      "",
      "",
      "",
      "",
      data.totalKm,
      "",
      // Sum of the column above (what the phone measured) on tjänst trips;
      // the GPS-confirmed km (never more than entered) are in the note below.
      Math.round(
        data.rows.reduce((sum, r) => sum + (r.private ? 0 : r.gpsKm || 0), 0) *
          10,
      ) / 10,
      ...(showCo2 ? [data.totalCo2Kg] : []),
    ]).font = { bold: true };
    ws.addRow([]);
    ws.addRow([
      `${GPS_NOTE} GPS-bekräftat ${data.gpsKm} km, manuellt ${data.manualKm} km.`,
    ]);
    ws.addRow([`Kvitton samma dagar: ${data.receiptsTotal} kr`]);
    if (showType) ws.addRow([privateNote(data.privateKm)]);
    if (data.rows.some((r) => r.estimated)) {
      ws.addRow([ESTIMATED_NOTE]);
    }
    [12, ...(showType ? [8] : []), 28, 28, 28, 13, 13, 10, 10].forEach(
      (w, i) => {
        ws.getColumn(i + 1).width = w;
      },
    );
    return {
      data,
      file: Buffer.from(await wb.xlsx.writeBuffer()),
    };
  }
}
