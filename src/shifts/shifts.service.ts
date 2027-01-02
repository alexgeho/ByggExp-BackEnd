import { LoosePhoto, LoosePhotoDocument } from "./schemas/loose-photo.schema";
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { Cron, CronExpression } from "@nestjs/schedule";
import { cronsDisabled } from "../common/cron.util";
import ExcelJS from "exceljs";
import { reconcileTrips, tripsForRepeat } from "./korjournal";
import { InjectModel } from "@nestjs/mongoose";
import { Model } from "mongoose";
import { NotificationsService } from "../notifications/notifications.service";
import { Project, ProjectDocument } from "../projects/schemas/project.schema";
import { Ata, AtaDocument } from "../ata/schemas/ata.schema";

type AtaPhoto = {
  url: string;
  comment: string;
  authorId?: string | null;
  authorName?: string;
  createdAt?: Date;
};
import { Company, CompanyDocument } from "../company/schemas/company.schema";
import { launchForInvoicePdf } from "../invoices/puppeteer-launch";
import {
  buildTidsunderlagHtml,
  TidsunderlagGroup,
  tidsunderlagPageFormat,
  toTidsunderlagDays,
} from "./templates/tidsunderlag-pdf.template";
import {
  buildHoursGridHtml,
  hoursGridPageFormat,
} from "./templates/hours-grid-pdf.template";
import {
  buildPersonalliggareHtml,
  PersonalliggareRow,
} from "./templates/personalliggare-pdf.template";
import { UsersService } from "../users/users.service";
import { UserActivityLogLevel } from "../users/schemas/user-activity-log.schema";
import { User, UserDocument, UserRole } from "../users/schemas/user.schema";
import {
  HourAdjustment,
  HourAdjustmentDocument,
} from "../hours/schemas/hour-adjustment.schema";
import { CompleteShiftDto } from "./dto/complete-shift.dto";
import { ExportShiftsDto, HoursSource } from "./dto/export-shifts.dto";
import { ListShiftsDto } from "./dto/list-shifts.dto";
import { DayReportDto } from "./dto/day-report.dto";
import { SetManualHoursDto } from "./dto/set-manual-hours.dto";
import { AddManualHoursDto } from "./dto/add-manual-hours.dto";
import { PauseShiftDto } from "./dto/pause-shift.dto";
import { ResumeShiftDto } from "./dto/resume-shift.dto";
import { StartShiftDto } from "./dto/start-shift.dto";
import {
  AUTOMATIC_COMPLETE_REASONS,
  GPS_ONLY_HOURS_MESSAGE,
  GPS_ONLY_STAMP_MESSAGE,
} from "./gps-only-stamping";
import {
  OvertimeStatus,
  Shift,
  ShiftDocument,
  ShiftPhotoFile,
  ShiftSegment,
  ShiftStatus,
} from "./schemas/shift.schema";
import {
  ShiftEvent,
  ShiftEventDocument,
  ShiftEventSource,
  ShiftEventType,
} from "./schemas/shift-event.schema";
import { nextOvertime } from "./overtime.util";
import {
  getCompleteWindowErrorMessage,
  getScheduledShiftDeadline,
  getShiftScheduleWindow,
  getStartWindowErrorMessage,
  isPastShiftScheduleDeadline,
  parseTimeToMinutes,
} from "./shift-schedule.util";

const MS_PER_HOUR = 1000 * 60 * 60;

type AuthenticatedUser = {
  userId: string;
  role: UserRole;
  companyId?: string | null;
  subcontractorId?: string | null;
};

// How long an active shift's device can go without checking in (polling
// /shifts/current) before we treat the worker as gone and auto-pause the shift.
// Override with SHIFT_HEARTBEAT_TIMEOUT_MIN.
type SerializedShiftRecord = {
  id: string;
  workerId: string;
  projectId: string;
  projectName: string;
  location: string;
  shiftDate: string;
  startedAt: Date;
  endedAt?: Date | null;
  lastResumedAt?: Date | null;
  status: ShiftStatus;
  durationMs: number;
  storedDurationMs: number;
  manualDurationMs: number | null;
  // Dagens rapport — sent back with the shift, otherwise the app reopens the
  // report empty and the day looks unreported however often it is saved.
  hourType?: string;
  overtimeMs?: number;
  overtimeStatus?: string | null;
  obMs?: number;
  obStatus?: string | null;
  travelKm?: number;
  travelMinutes?: number;
  perDiem?: string;
  dayNote?: string;
  ataId?: string | null;
  reportedAt?: Date | null;
  approvedAt?: Date | null;
  completionReason?: string | null;
  completionSource?: string | null;
  completionNotifiedAt?: Date | null;
  workerName?: string | null;
  photos: Array<{
    name: string;
    url: string;
    mimeType?: string;
    size?: number;
    uploadedAt?: Date;
  }>;
  segments: Array<{
    startedAt: Date;
    endedAt?: Date | null;
    durationMs: number;
  }>;
};

type ShiftDayRecord = {
  date: string;
  totalDurationMs: number;
  // Per-day totals for the other two hours sources, so the calendar can colour
  // and value days by "Planned" or "Manual" as well as GPS (totalDurationMs).
  plannedDurationMs: number;
  manualDurationMs: number;
  // The day's övertid (any status) inside those hours.
  overtimeMs: number;
  // The day's OB hours (any status) inside those hours.
  obMs: number;
  shifts: SerializedShiftRecord[];
};

type ShiftExportResult = {
  buffer: Buffer;
  fileName: string;
  mimeType: string;
};

@Injectable()
export class ShiftsService {
  private readonly logger = new Logger(ShiftsService.name);
  private isReconcilingOpenShifts = false;

  constructor(
    @InjectModel(Shift.name) private readonly shiftModel: Model<ShiftDocument>,
    @InjectModel(ShiftEvent.name)
    private readonly shiftEventModel: Model<ShiftEventDocument>,
    @InjectModel(Project.name)
    private readonly projectModel: Model<ProjectDocument>,
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
    @InjectModel(Company.name)
    private readonly companyModel: Model<CompanyDocument>,
    @InjectModel(HourAdjustment.name)
    private readonly adjustmentModel: Model<HourAdjustmentDocument>,
    @InjectModel(Ata.name) private readonly ataModel: Model<AtaDocument>,
    @InjectModel(LoosePhoto.name)
    private readonly loosePhotoModel: Model<LoosePhotoDocument>,
    private readonly notificationsService: NotificationsService,
    private readonly usersService: UsersService,
  ) {}

  // Assemble the electronic personalliggare (attendance register) for one
  // construction site over a period, from the workers' shift check-in/out times.
  async getPersonalliggare(
    user: AuthenticatedUser,
    projectId: string,
    from: string,
    to: string,
  ) {
    const project = await this.ensureProjectAccess(user, projectId);

    const shifts = await this.shiftModel
      .find({ projectId, shiftDate: { $gte: from, $lte: to } })
      .sort({ startedAt: 1 })
      .lean()
      .exec();

    const userIds = [...new Set(shifts.map((s) => String(s.workerId)))];
    const users = await this.userModel
      .find({ _id: { $in: userIds } })
      .select("name personalNumber companyId")
      .lean()
      .exec();
    const userById = new Map(users.map((u) => [String(u._id), u]));

    const companyIds = [
      ...new Set(
        users
          .map((u) => u.companyId)
          .filter(Boolean)
          .map(String),
      ),
    ];
    const companies = await this.companyModel
      .find({ _id: { $in: companyIds } })
      .select("name orgNumber")
      .lean()
      .exec();
    const companyById = new Map(companies.map((c) => [String(c._id), c]));

    const fmtTime = (d?: Date | null) =>
      d ? new Date(d).toISOString().slice(11, 16) : "";

    const rows: PersonalliggareRow[] = shifts.map((s) => {
      const u = userById.get(String(s.workerId));
      const c = u?.companyId ? companyById.get(String(u.companyId)) : undefined;
      return {
        date: s.shiftDate,
        workerName: u?.name || (s as { workerName?: string }).workerName || "",
        personalNumber: u?.personalNumber || "",
        companyName: c?.name || "",
        orgNumber: c?.orgNumber || "",
        checkIn: fmtTime(s.startedAt),
        checkOut: fmtTime(s.endedAt),
      };
    });

    return {
      projectName: project.name,
      location: project.location,
      from,
      to,
      rows,
    };
  }

  async buildPersonalliggarePdf(
    user: AuthenticatedUser,
    projectId: string,
    from: string,
    to: string,
  ): Promise<Buffer> {
    const data = await this.getPersonalliggare(user, projectId, from, to);
    const html = buildPersonalliggareHtml({
      ...data,
      generatedAt: new Date().toISOString().slice(0, 16).replace("T", " "),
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

  // «Endast automatisk stämpling (GPS)»: a worker of such a company may not
  // stamp by hand. Admins and arbetsledare are never blocked.
  private async isGpsOnlyWorker(user: AuthenticatedUser): Promise<boolean> {
    if (user.role !== UserRole.Worker || !user.companyId) {
      return false;
    }
    const company = await this.companyModel
      .findById(user.companyId)
      .select("gpsOnlyStamping")
      .lean<{ gpsOnlyStamping?: boolean }>()
      .exec();
    return company?.gpsOnlyStamping === true;
  }

  private async assertManualStampAllowed(
    user: AuthenticatedUser,
    isAutomatic: boolean,
  ) {
    if (!isAutomatic && (await this.isGpsOnlyWorker(user))) {
      throw new ForbiddenException(GPS_ONLY_STAMP_MESSAGE);
    }
  }

  // Hours the worker types in: refused only when they would change the value
  // already saved, so saving a day's other fields keeps working.
  private async assertManualHoursAllowed(
    user: AuthenticatedUser,
    savedMs: number | null | undefined,
    nextMs: number | null | undefined,
  ) {
    const same =
      (savedMs == null ? 0 : Math.round(savedMs)) ===
      (nextMs == null ? 0 : Math.max(0, Math.round(nextMs)));
    if (!same && (await this.isGpsOnlyWorker(user))) {
      throw new ForbiddenException(GPS_ONLY_HOURS_MESSAGE);
    }
  }

  async start(user: AuthenticatedUser, dto: StartShiftDto) {
    const isGeofenceStart = dto.source === "gps";
    await this.assertManualStampAllowed(user, isGeofenceStart);
    await this.finalizeStaleShifts(user.userId);

    const project = await this.ensureProjectAccess(user, dto.projectId);
    this.assertCanStartShift(project);
    // A person is in one place at a time, so a day is one timeline. Starting
    // somewhere else closes what was open — running or paused — instead of
    // leaving it to sit and claim the same hours as the new one. Refusing here
    // would break the geofence switch, which pauses the old site and starts the
    // new one on its own.
    const shiftDate = this.getDateKey(new Date());
    const existingShiftForProject = await this.shiftModel
      .findOne({
        workerId: user.userId,
        projectId: dto.projectId,
        shiftDate,
        status: { $in: [ShiftStatus.Active, ShiftStatus.Paused] },
      })
      .sort({ createdAt: -1 })
      .exec();

    if (existingShiftForProject) {
      throw new BadRequestException(
        "A shift for this project already exists today. Resume it instead.",
      );
    }

    // Work started somewhere else, so whatever is still open on ANOTHER
    // project closes now — running or paused. Leaving it open let two sites
    // claim the same hours. The same project is handled above: that one is
    // resumed, never re-opened as a second shift.
    const openElsewhere = await this.shiftModel
      .findOne({
        workerId: user.userId,
        projectId: { $ne: dto.projectId },
        status: { $in: [ShiftStatus.Active, ShiftStatus.Paused] },
      })
      .exec();

    if (openElsewhere) {
      await this.closeShiftForProjectSwitch(user, openElsewhere);
    }

    const now = new Date();
    let createdShift: ShiftDocument;

    try {
      createdShift = await new this.shiftModel({
        workerId: user.userId,
        projectId: dto.projectId,
        projectNameSnapshot: project.name,
        locationSnapshot: project.location || "",
        shiftDate,
        startedAt: now,
        lastResumedAt: now,
        status: ShiftStatus.Active,
        durationMs: 0,
        segments: [
          {
            startedAt: now,
            durationMs: 0,
          },
        ],
        photos: [],
      }).save();
    } catch (err) {
      if (err?.code === 11000) {
        throw new BadRequestException(
          "Pause the current shift before starting a new one.",
        );
      }

      throw err;
    }

    await this.usersService.setWorkingStatus(user.userId, {
      projectId: dto.projectId,
      projectName: project.name,
      shiftId: createdShift._id.toString(),
      reason: "shift_started",
      updatedAt: now,
    });
    await this.usersService.touchLastSeen(user.userId, now);

    this.recordEvent(
      createdShift,
      ShiftEventType.CheckedIn,
      isGeofenceStart ? ShiftEventSource.Gps : ShiftEventSource.Manual,
      {
        byUserId: user.userId,
        occurredAt: now,
      },
    );

    return this.serializeShift(createdShift);
  }

  async pause(
    user: AuthenticatedUser,
    shiftId: string,
    dto: PauseShiftDto = {},
  ) {
    await this.assertManualStampAllowed(
      user,
      dto.reason === "outside_project_area",
    );
    await this.finalizeStaleShifts(user.userId);

    const shift = await this.findOwnedShift(user.userId, shiftId);

    if (shift.status !== ShiftStatus.Active || !shift.lastResumedAt) {
      throw new BadRequestException("Only an active shift can be paused.");
    }

    // A geofence exit sends reason "outside_project_area"; anything else (or no
    // body) is a deliberate manual pause and stays labeled as such.
    const isGeofenceExit = dto.reason === "outside_project_area";
    const autoPausedReason = isGeofenceExit ? "outside_project_area" : "";

    const now = new Date();
    this.pauseShiftDocument(shift, now, autoPausedReason);
    await shift.save();

    await this.usersService.setOffDutyStatus(user.userId, {
      reason: "shift_paused",
      updatedAt: now,
    });

    if (isGeofenceExit) {
      this.recordEvent(
        shift,
        ShiftEventType.AutoPausedGeofenceExit,
        ShiftEventSource.Gps,
        {
          reason: "outside_project_area",
          byUserId: user.userId,
          occurredAt: now,
        },
      );
    } else {
      this.recordEvent(shift, ShiftEventType.Paused, ShiftEventSource.Manual, {
        byUserId: user.userId,
        occurredAt: now,
      });
    }

    return this.serializeShift(shift);
  }

  async resume(
    user: AuthenticatedUser,
    shiftId: string,
    dto: ResumeShiftDto = {},
  ) {
    await this.assertManualStampAllowed(user, dto.source === "gps");
    await this.finalizeStaleShifts(user.userId);

    const shift = await this.findOwnedShift(user.userId, shiftId);

    if (shift.status !== ShiftStatus.Paused) {
      throw new BadRequestException("Only a paused shift can be resumed.");
    }

    const project = await this.ensureProjectAccess(user, shift.projectId);
    this.assertCanStartShift(project);

    const today = this.getDateKey(new Date());
    if (shift.shiftDate !== today) {
      throw new BadRequestException(
        "This shift belongs to a previous day. Start a new shift instead.",
      );
    }

    const activeShift = await this.shiftModel
      .findOne({
        workerId: user.userId,
        status: ShiftStatus.Active,
        _id: { $ne: shiftId },
      })
      .exec();

    if (activeShift) {
      throw new BadRequestException(
        "Pause the current shift before resuming another one.",
      );
    }

    const now = new Date();
    this.resumeShiftDocument(shift, now);
    await shift.save();

    await this.usersService.setWorkingStatus(user.userId, {
      projectId: shift.projectId,
      projectName: shift.projectNameSnapshot,
      shiftId: shiftId,
      reason: "shift_resumed",
      updatedAt: now,
    });
    await this.usersService.touchLastSeen(user.userId, now);

    // A geofence return sends source "gps"; anything else (or no body) is a
    // deliberate manual resume and stays labeled as such.
    if (dto.source === "gps") {
      this.recordEvent(
        shift,
        ShiftEventType.AutoResumedGeofenceReturn,
        ShiftEventSource.Gps,
        {
          reason: "returned_to_project_area",
          byUserId: user.userId,
          occurredAt: now,
        },
      );
    } else {
      this.recordEvent(shift, ShiftEventType.Resumed, ShiftEventSource.Manual, {
        byUserId: user.userId,
        occurredAt: now,
      });
    }

    return this.serializeShift(shift);
  }

  // Closes whatever was open because work started somewhere else. Kept apart
  // from complete() so the switch cannot be blocked by a project's
  // completion window — the shift is ending because another one began.
  private async closeShiftForProjectSwitch(
    user: AuthenticatedUser,
    shift: ShiftDocument,
  ) {
    const now = new Date();

    if (shift.status === ShiftStatus.Active) {
      this.closeOpenSegment(shift, now);
      shift.durationMs = this.sumSegmentDurations(shift.segments);
      shift.lastResumedAt = null;
    }

    shift.endedAt = shift.endedAt || now;
    shift.status = ShiftStatus.Completed;
    shift.completionReason = "switched_project";
    shift.completionSource = "auto";
    shift.completionNotifiedAt = null;
    await shift.save();

    this.recordEvent(shift, ShiftEventType.Completed, ShiftEventSource.Manual, {
      reason: "switched_project",
      byUserId: user.userId,
      occurredAt: now,
    });

    return shift;
  }

  async complete(
    user: AuthenticatedUser,
    shiftId: string,
    dto: CompleteShiftDto = {},
  ) {
    await this.assertManualStampAllowed(
      user,
      AUTOMATIC_COMPLETE_REASONS.includes(dto.reason?.trim() || ""),
    );
    await this.finalizeStaleShifts(user.userId);

    const shift = await this.findOwnedShift(user.userId, shiftId);
    const project = await this.projectModel.findById(shift.projectId).exec();
    const completionReason = dto.reason?.trim() || "manual";
    const completionSource = dto.source?.trim() || "api";
    const shouldNotifyUser =
      Boolean(dto.notifyUser) && completionReason === "outside_project_area";

    if (shift.status === ShiftStatus.Completed) {
      return this.serializeShift(shift);
    }

    if (
      completionReason === "manual" &&
      project &&
      !this.canCompleteShift(project)
    ) {
      const window = getShiftScheduleWindow(project.shiftSchedule);
      throw new BadRequestException(getCompleteWindowErrorMessage(window));
    }

    const now = new Date();

    // Leaving the project area pauses the shift (keeping the accrued hours) so
    // it can resume when the worker returns — it does not end the shift.
    if (completionReason === "outside_project_area") {
      if (shift.status === ShiftStatus.Active) {
        this.pauseShiftDocument(shift, now, "outside_project_area");
      } else {
        shift.autoPausedReason = "outside_project_area";
      }
      await shift.save();

      this.recordEvent(
        shift,
        ShiftEventType.AutoPausedGeofenceExit,
        ShiftEventSource.Gps,
        {
          reason: "outside_project_area",
          byUserId: user.userId,
          occurredAt: now,
        },
      );

      let notificationResult: {
        attempted: number;
        sent: number;
        disabledTokens: number;
      } | null = null;

      if (shouldNotifyUser) {
        notificationResult =
          await this.notificationsService.sendShiftOutsideProjectAreaNotification(
            user.userId,
            {
              shiftId,
              projectId: shift.projectId,
              projectName: shift.projectNameSnapshot,
            },
          );

        shift.completionNotifiedAt = new Date();
        await shift.save();
      }

      await this.usersService.setOutsideProjectAreaStatus(user.userId, {
        projectId: shift.projectId,
        projectName: shift.projectNameSnapshot,
        shiftId,
        reason: shouldNotifyUser
          ? "outside_project_area_notified"
          : "outside_project_area",
        updatedAt: now,
      });

      await this.usersService.logActivity(user.userId, {
        category: "attendance",
        type: "shift_auto_paused_outside_project_area",
        level: UserActivityLogLevel.Warning,
        message:
          "Shift was paused automatically because the user left the project area.",
        source: completionSource,
        details: {
          shiftId,
          projectId: shift.projectId,
          projectName: shift.projectNameSnapshot,
          notifyUser: shouldNotifyUser,
          notificationResult,
        },
      });

      return this.serializeShift(shift);
    }

    if (shift.status === ShiftStatus.Active) {
      this.closeOpenSegment(shift, now);
      shift.durationMs = this.sumSegmentDurations(shift.segments);
      shift.lastResumedAt = null;
    }

    shift.endedAt = now;
    shift.status = ShiftStatus.Completed;
    shift.completionReason = completionReason;
    shift.completionSource = completionSource;
    shift.completionNotifiedAt = null;
    await shift.save();

    await this.usersService.setOffDutyStatus(user.userId, {
      reason:
        completionReason === "manual" ? "shift_completed" : completionReason,
      updatedAt: now,
    });

    this.recordEvent(
      shift,
      ShiftEventType.Completed,
      this.completionEventSource(completionSource),
      {
        reason: completionReason,
        byUserId: user.userId,
        occurredAt: now,
      },
    );

    return this.serializeShift(shift);
  }

  // The worker records the hours they actually worked on their own completed
  // shift (the "Manual" hours source). Passing null clears the entry.
  // Attest — a manager confirms a day's hours. Reuses the same access filter the
  // listing uses, so a manager can only attest a shift they are allowed to see
  // in the first place. Attesting twice is a no-op; passing approved: false
  // takes it back.
  async setShiftApproval(
    user: AuthenticatedUser,
    shiftId: string,
    approved: boolean,
  ) {
    const accessFilter = await this.buildAccessibleShiftFilter(user, {});
    const shift = await this.shiftModel
      .findOne({ ...accessFilter, _id: shiftId })
      .exec();

    if (!shift) {
      throw new NotFoundException("Shift not found");
    }

    shift.approvedAt = approved ? new Date() : null;
    shift.approvedByUserId = approved ? user.userId : null;
    await shift.save();

    return shift;
  }

  // Övertid inside a day: "8 h normal + 2 h övertid" on one shift, set with
  // the day's hours (rules in nextOvertime).
  private applyOvertime(
    shift: ShiftDocument,
    overtimeMs: number | undefined,
    user: AuthenticatedUser,
  ) {
    const previousStatus = shift.overtimeStatus || null;
    const next = nextOvertime({
      hoursMs:
        shift.manualDurationMs != null
          ? shift.manualDurationMs
          : shift.durationMs || 0,
      previousMs: shift.overtimeMs || 0,
      previousStatus,
      requestedMs: overtimeMs,
      byManager: user.role !== UserRole.Worker,
    });

    shift.overtimeMs = next.overtimeMs;
    shift.overtimeStatus = next.overtimeStatus;
    if (next.decidedByManager) {
      shift.overtimeDecidedAt = new Date();
      shift.overtimeDecidedByUserId = user.userId;
    } else if (next.overtimeStatus !== previousStatus || !next.overtimeMs) {
      shift.overtimeDecidedAt = null;
      shift.overtimeDecidedByUserId = null;
    }
  }

  // OB inside a day, set with the day's hours: same rules as övertid, inside
  // the hours that are not övertid. Runs after applyOvertime.
  private applyOb(
    shift: ShiftDocument,
    obMs: number | undefined,
    user: AuthenticatedUser,
  ) {
    const hoursMs =
      shift.manualDurationMs != null
        ? shift.manualDurationMs
        : shift.durationMs || 0;
    const previousStatus = shift.obStatus || null;
    const next = nextOvertime({
      hoursMs: Math.max(0, hoursMs - (shift.overtimeMs || 0)),
      previousMs: shift.obMs || 0,
      previousStatus,
      requestedMs: obMs,
      byManager: user.role !== UserRole.Worker,
    });

    shift.obMs = next.overtimeMs;
    shift.obStatus = next.overtimeStatus;
    if (next.decidedByManager) {
      shift.obDecidedAt = new Date();
      shift.obDecidedByUserId = user.userId;
    } else if (next.overtimeStatus !== previousStatus || !next.overtimeMs) {
      shift.obDecidedAt = null;
      shift.obDecidedByUserId = null;
    }
  }

  // Restid, Bil, Traktamente and the comment from the day card; a field left out keeps its
  // value so older apps don't wipe Dagens rapport.
  private applyDayExtras(
    shift: ShiftDocument,
    dto: {
      travelMinutes?: number;
      travelKm?: number;
      trips?: unknown[];
      perDiem?: string;
      dayNote?: string;
    },
  ) {
    let changed = false;
    if (dto.dayNote !== undefined) {
      shift.dayNote = String(dto.dayNote).trim();
      changed = true;
    }
    if (dto.travelKm !== undefined) {
      shift.travelKm = Math.max(0, Number(dto.travelKm) || 0);
      changed = true;
    }
    if (dto.travelMinutes !== undefined) {
      shift.travelMinutes = Math.max(0, Math.round(dto.travelMinutes) || 0);
      changed = true;
    }
    // After travelKm: trips and km are kept in step (see reconcileTrips).
    if (reconcileTrips(shift, dto)) changed = true;
    if (dto.perDiem !== undefined) {
      shift.perDiem = dto.perDiem;
      changed = true;
    }
    if (changed) {
      shift.reportedAt = new Date();
    }
  }

  // Godkänn / Neka a day's övertid. Approved is paid as overtime; denied turns
  // those hours into normal hours, so the day's total stays the same. Same
  // access rule as attest.
  async decideOvertime(
    user: AuthenticatedUser,
    shiftId: string,
    approved: boolean,
  ) {
    const accessFilter = await this.buildAccessibleShiftFilter(user, {});
    const shift = await this.shiftModel
      .findOne({ ...accessFilter, _id: shiftId })
      .exec();

    if (!shift) {
      throw new NotFoundException("Shift not found");
    }
    if (!shift.overtimeMs) {
      throw new BadRequestException("This day has no overtime.");
    }

    if (approved) {
      shift.overtimeStatus = OvertimeStatus.Approved;
    } else {
      shift.overtimeMs = 0;
      shift.overtimeStatus = null;
    }
    shift.overtimeDecidedAt = new Date();
    shift.overtimeDecidedByUserId = user.userId;
    await shift.save();

    return this.serializeShift(shift);
  }

  // Days whose övertid waits for a manager, oldest first, for the approvals
  // queue.
  async getPendingOvertime(user: AuthenticatedUser) {
    const accessFilter = await this.buildAccessibleShiftFilter(user, {});
    const shifts = await this.shiftModel
      .find({
        ...accessFilter,
        overtimeStatus: OvertimeStatus.Pending,
        overtimeMs: { $gt: 0 },
      })
      .sort({ shiftDate: 1 })
      .limit(500)
      .exec();

    return this.serializeShifts(shifts);
  }

  // Godkänn / Neka a day's OB. Approved is paid as OB; denied turns those
  // hours into normal hours, so the day's total stays the same.
  async decideOb(user: AuthenticatedUser, shiftId: string, approved: boolean) {
    const accessFilter = await this.buildAccessibleShiftFilter(user, {});
    const shift = await this.shiftModel
      .findOne({ ...accessFilter, _id: shiftId })
      .exec();

    if (!shift) {
      throw new NotFoundException("Shift not found");
    }
    if (!shift.obMs) {
      throw new BadRequestException("This day has no OB hours.");
    }

    if (approved) {
      shift.obStatus = OvertimeStatus.Approved;
    } else {
      shift.obMs = 0;
      shift.obStatus = null;
    }
    shift.obDecidedAt = new Date();
    shift.obDecidedByUserId = user.userId;
    await shift.save();

    return this.serializeShift(shift);
  }

  // Days whose OB waits for a manager, oldest first, for the approvals queue.
  async getPendingOb(user: AuthenticatedUser) {
    const accessFilter = await this.buildAccessibleShiftFilter(user, {});
    const shifts = await this.shiftModel
      .find({
        ...accessFilter,
        obStatus: OvertimeStatus.Pending,
        obMs: { $gt: 0 },
      })
      .sort({ shiftDate: 1 })
      .limit(500)
      .exec();

    return this.serializeShifts(shifts);
  }

  // The ÄTA options for the project of one of the worker's own shifts. The ÄTA
  // list itself is management-only and carries amounts, so this returns just
  // enough to tag the day — number and title — and only for a shift the caller
  // owns.
  async getAtaOptionsForShift(user: AuthenticatedUser, shiftId: string) {
    const shift = await this.findOwnedShift(user.userId, shiftId);
    const rows = await this.ataModel
      .find({ projectId: shift.projectId })
      .sort({ number: -1 })
      .select("_id number title")
      .lean()
      .exec();

    return rows.map((row) => ({
      id: String(row._id),
      number: row.number,
      title: row.title,
      photos: ((row as { photos?: AtaPhoto[] }).photos || []).map((p) => ({
        url: p.url,
        comment: p.comment || "",
        authorName: p.authorName || "",
        createdAt: p.createdAt || null,
      })),
    }));
  }

  // Photo + comment from the site onto an ÄTA of the worker's own shift. No
  // ÄTA chosen → a new one is registered (number in order, title from the
  // comment) for the office to price; the day gets tagged with it.
  async addAtaPhoto(
    user: AuthenticatedUser,
    shiftId: string,
    urls: string[],
    comment: string,
    ataId: string | null,
  ) {
    if (!urls.length && !comment) {
      throw new BadRequestException("Add a photo or a comment");
    }
    const shift = await this.findOwnedShift(user.userId, shiftId);
    const author = await this.userModel
      .findById(user.userId)
      .select("name companyId")
      .lean()
      .exec();
    const authorName = author?.name || "";
    const entries: AtaPhoto[] = (urls.length ? urls : [""]).map((url) => ({
      url,
      comment,
      authorId: user.userId,
      authorName,
      createdAt: new Date(),
    }));
    const photos = entries.filter((p) => p.url || p.comment);

    let ata: AtaDocument | null = null;
    if (ataId) {
      ata = await this.ataModel
        .findOne({ _id: ataId, projectId: shift.projectId })
        .exec();
      if (!ata) throw new NotFoundException("ÄTA not found on this order");
      ata.photos = [...(ata.photos || []), ...photos];
      await ata.save();
    } else {
      const latest = await this.ataModel
        .findOne({ projectId: shift.projectId })
        .sort({ number: -1 })
        .select("number")
        .lean()
        .exec();
      const project = await this.projectModel
        .findById(shift.projectId)
        .select("companyId")
        .lean()
        .exec();
      const companyId = String(
        (project as { companyId?: unknown } | null)?.companyId ||
          author?.companyId ||
          "",
      );
      const title =
        (comment.split("\n")[0] || "").slice(0, 60) || "Foto från bygget";
      ata = await new this.ataModel({
        companyId,
        projectId: shift.projectId,
        number: (latest?.number || 0) + 1,
        title,
        description: comment,
        date: shift.shiftDate || "",
        photos,
        createdByUserId: user.userId,
      }).save();
    }
    if (String(shift.ataId || "") !== String(ata._id)) {
      shift.ataId = String(ata._id);
      await shift.save();
    }
    return {
      id: String(ata._id),
      number: ata.number,
      title: ata.title,
      photos: (ata.photos || []).map((p) => ({
        url: p.url,
        comment: p.comment || "",
        authorName: p.authorName || "",
        createdAt: p.createdAt || null,
      })),
    };
  }

  // The worker's most recently reported day. Feeds "copy yesterday" in the app:
  // travel and pay bucket are usually identical day after day on the same site,
  // and retyping them is the part people stop doing.
  async getLastDayReport(user: AuthenticatedUser) {
    const shift = await this.shiftModel
      .findOne({ workerId: user.userId, reportedAt: { $ne: null } })
      .sort({ reportedAt: -1 })
      .exec();

    if (!shift) return null;

    return {
      shiftDate: shift.shiftDate,
      projectNameSnapshot: shift.projectNameSnapshot,
      hourType: shift.hourType || "normal",
      travelKm: shift.travelKm || 0,
      travelMinutes: shift.travelMinutes || 0,
      trips: tripsForRepeat(shift.trips || []),
      perDiem: shift.perDiem || "none",
    };
  }

  // Dagens rapport — the worker fills in the day's pay bucket, travel and a
  // diary line on their own completed shift. Only the fields sent are touched,
  // so the sheet can save one section at a time.
  async saveDayReport(
    user: AuthenticatedUser,
    shiftId: string,
    dto: DayReportDto,
  ) {
    const shift = await this.findOwnedShift(user.userId, shiftId);

    if (dto.hourType !== undefined) shift.hourType = dto.hourType;
    if (dto.travelKm !== undefined) {
      shift.travelKm = Math.max(0, Number(dto.travelKm) || 0);
    }
    if (dto.travelMinutes !== undefined) {
      shift.travelMinutes = Math.max(0, Math.round(dto.travelMinutes) || 0);
    }
    reconcileTrips(shift, dto);
    if (dto.perDiem !== undefined) shift.perDiem = dto.perDiem;
    if (dto.dayNote !== undefined) shift.dayNote = dto.dayNote.trim();
    if (dto.ataId !== undefined) shift.ataId = dto.ataId || null;

    shift.reportedAt = new Date();
    await shift.save();

    return shift;
  }

  async setManualHours(
    user: AuthenticatedUser,
    shiftId: string,
    dto: SetManualHoursDto,
  ) {
    const shift = await this.findOwnedShift(user.userId, shiftId);

    if (shift.status !== ShiftStatus.Completed) {
      throw new BadRequestException(
        "Manual hours can only be set on a completed shift.",
      );
    }
    await this.assertManualHoursAllowed(
      user,
      shift.manualDurationMs,
      dto.durationMs,
    );

    shift.manualDurationMs =
      dto.durationMs == null ? null : Math.max(0, Math.round(dto.durationMs));
    this.applyOvertime(shift, dto.overtimeMs, user);
    this.applyOb(shift, dto.obMs, user);
    this.applyDayExtras(shift, dto);
    await shift.save();

    this.recordEvent(
      shift,
      ShiftEventType.ManualHoursSet,
      ShiftEventSource.Manual,
      {
        reason:
          shift.manualDurationMs == null
            ? "cleared"
            : String(shift.manualDurationMs),
        byUserId: user.userId,
      },
    );

    return this.serializeShift(shift);
  }

  // Admin-side manual hours: an admin / project admin records a worker's hours
  // for a day when there is no GPS shift (forgot to clock in) or the hours must
  // be entered by hand. If a shift already exists for that worker/project/day we
  // set its Manual value; otherwise we create a completed manual-only shift so
  // the hours land in the log and the "Manual" totals — same field the worker's
  // own entry uses in the app.
  async addManualHours(user: AuthenticatedUser, dto: AddManualHoursDto) {
    // Workers may only log their own hours; admins may log for any worker on a
    // project they can access.
    if (
      user.role === UserRole.Worker &&
      String(dto.workerId) !== String(user.userId)
    ) {
      throw new ForbiddenException("You can only log your own hours.");
    }

    const project = await this.ensureProjectAccess(user, dto.projectId);

    const worker = await this.userModel
      .findById(dto.workerId)
      .select("companyId name")
      .exec();
    if (!worker) {
      throw new NotFoundException("Worker not found");
    }
    if (
      (user.role === UserRole.CompanyAdmin ||
        user.role === UserRole.SuperAdmin) &&
      worker.companyId &&
      user.companyId &&
      String(worker.companyId) !== String(user.companyId)
    ) {
      throw new ForbiddenException("Worker belongs to another company.");
    }

    const durationMs = Math.max(0, Math.round(dto.durationMs));

    const existing = await this.shiftModel
      .findOne({
        workerId: dto.workerId,
        projectId: dto.projectId,
        shiftDate: dto.date,
      })
      .sort({ createdAt: -1 })
      .exec();

    await this.assertManualHoursAllowed(
      user,
      existing?.manualDurationMs,
      durationMs,
    );

    let target: ShiftDocument;
    if (existing) {
      // Only the worker changes hours already on their day; the manager adjusts
      // them later, when the payroll is set.
      if (String(dto.workerId) !== String(user.userId)) {
        throw new ForbiddenException("Only the worker can change their hours.");
      }
      existing.manualDurationMs = durationMs;
      this.applyOvertime(existing, dto.overtimeMs, user);
      this.applyOb(existing, dto.obMs, user);
      this.applyDayExtras(existing, dto);
      await existing.save();
      target = existing;
    } else {
      const startedAt = new Date(`${dto.date}T08:00:00`);
      const endedAt = new Date(startedAt.getTime() + durationMs);

      // Same rule for hours entered by hand: the new window may not run over a
      // shift the worker already has that day, on any project.
      const sameDayShifts = await this.shiftModel
        .find({ workerId: dto.workerId, shiftDate: dto.date })
        .select("startedAt endedAt projectNameSnapshot")
        .lean()
        .exec();

      const overlaps = sameDayShifts.some((other) => {
        const otherStart = new Date(other.startedAt).getTime();
        const otherEnd = new Date(other.endedAt || other.startedAt).getTime();
        return startedAt.getTime() < otherEnd && otherStart < endedAt.getTime();
      });

      if (overlaps) {
        throw new BadRequestException(
          "Those hours overlap another shift that day.",
        );
      }
      target = new this.shiftModel({
        workerId: dto.workerId,
        projectId: dto.projectId,
        projectNameSnapshot: project.name,
        locationSnapshot: project.location || "",
        shiftDate: dto.date,
        startedAt,
        endedAt,
        status: ShiftStatus.Completed,
        durationMs: 0,
        manualDurationMs: durationMs,
        completionReason: "manual",
        completionSource: user.role === UserRole.Worker ? "worker" : "admin",
        segments: [],
        photos: [],
      });
      this.applyOvertime(target, dto.overtimeMs, user);
      this.applyOb(target, dto.obMs, user);
      this.applyDayExtras(target, dto);
      await target.save();
    }

    // Manual hours are a single value per worker/day. The calendar day cell SUMS
    // manualDurationMs across every record for that date (all projects), so clear
    // it on every OTHER record for this worker+date — otherwise re-entering the
    // hours (especially under a different project) stacks up instead of replacing
    // the previous value. Runs for both the update and the create path.
    await this.shiftModel.updateMany(
      {
        _id: { $ne: target._id },
        workerId: dto.workerId,
        shiftDate: dto.date,
        manualDurationMs: { $gt: 0 },
      },
      // The day's övertid and OB live with its hours, so they move with them.
      {
        $set: {
          manualDurationMs: 0,
          overtimeMs: 0,
          overtimeStatus: null,
          obMs: 0,
          obStatus: null,
        },
      },
    );

    this.recordEvent(
      target,
      ShiftEventType.ManualHoursSet,
      ShiftEventSource.Manual,
      {
        reason: String(durationMs),
        byUserId: user.userId,
      },
    );

    return this.serializeShift(target);
  }

  async uploadPhotos(
    user: AuthenticatedUser,
    shiftId: string,
    files: ShiftPhotoFile[],
  ) {
    await this.finalizeStaleShifts(user.userId);

    const shift = await this.findOwnedShift(user.userId, shiftId);
    shift.photos = [...(shift.photos || []), ...files];
    await shift.save();

    return this.serializeShift(shift);
  }

  async getCurrent(user: AuthenticatedUser, projectId?: string) {
    await this.finalizeStaleShifts(user.userId);

    const today = this.getDateKey(new Date());
    const shift = await this.shiftModel
      .findOne({
        workerId: user.userId,
        shiftDate: today,
        ...(projectId ? { projectId } : {}),
        status: { $in: [ShiftStatus.Active, ShiftStatus.Paused] },
      })
      .sort({ updatedAt: -1, createdAt: -1 })
      .exec();

    // The mobile app polls this endpoint every few seconds (including in the
    // background) while a shift is active — treat each call as a device
    // heartbeat. If the shift was auto-paused because the device went silent,
    // the device is now back, so resume it automatically.
    if (shift) {
      const now = new Date();

      if (
        shift.status === ShiftStatus.Paused &&
        shift.autoPausedReason === "offline"
      ) {
        this.resumeShiftDocument(shift, now);
        await shift.save();
        await this.usersService.setWorkingStatus(user.userId, {
          projectId: shift.projectId,
          projectName: shift.projectNameSnapshot,
          shiftId: shift._id.toString(),
          reason: "shift_auto_resumed",
          updatedAt: now,
        });

        this.recordEvent(
          shift,
          ShiftEventType.AutoResumedGeofenceReturn,
          ShiftEventSource.Gps,
          { reason: "offline", occurredAt: now },
        );
      }

      if (shift.status === ShiftStatus.Active) {
        await this.usersService.touchLastSeen(user.userId, now);
      }
    }

    return shift ? this.serializeShift(shift) : null;
  }

  // { [projectId]: number of images } over the shifts the caller can see —
  // the same images the order's «Foton» tab shows (owner 28.12); by
  // "workerId" the same per person, for the Personal list (owner 30.12).
  async getPhotoCounts(
    user: AuthenticatedUser,
    by: "projectId" | "workerId" = "projectId",
  ) {
    const filter = await this.buildAccessibleShiftFilter(user, {});
    const shifts = await this.shiftModel
      .find({ ...filter, "photos.0": { $exists: true } })
      .select(`${by} photos.url photos.mimeType`)
      .lean()
      .exec();
    const isImage = (p: { url?: string; mimeType?: string }) =>
      String(p?.mimeType || "").startsWith("image/") ||
      /\.(png|jpe?g|gif|webp|bmp|heic)$/i.test(String(p?.url || ""));
    const counts: Record<string, number> = {};
    for (const shift of shifts) {
      const n = (shift.photos || []).filter(isImage).length;
      if (!n) continue;
      const key = String(shift[by]);
      counts[key] = (counts[key] || 0) + n;
    }
    return counts;
  }

  async getMonths(
    user: AuthenticatedUser,
    query: Pick<ListShiftsDto, "projectId" | "workerId"> = {},
  ) {
    const filter = await this.buildAccessibleShiftFilter(user, query);
    const shiftDates = await this.shiftModel
      .distinct("shiftDate", filter)
      .exec();

    return Array.from(
      new Set(
        shiftDates
          .filter(
            (shiftDate) =>
              typeof shiftDate === "string" && shiftDate.length >= 7,
          )
          .map((shiftDate) => shiftDate.slice(0, 7)),
      ),
    ).sort((left, right) => right.localeCompare(left));
  }

  async getHistory(user: AuthenticatedUser, query: ListShiftsDto) {
    await this.finalizeStaleShifts(user.userId);

    const availableMonths = await this.getMonths(user, query);
    const fallbackMonth = availableMonths[0] || this.getMonthKey(new Date());
    const month = query.month || fallbackMonth;

    // Admins/project admins see company/project/worker-scoped shifts (per the
    // filter); workers still only see their own.
    const baseFilter = await this.buildAccessibleShiftFilter(user, query);

    const monthShifts = await this.shiftModel
      .find({ ...baseFilter, shiftDate: new RegExp(`^${month}`) })
      .sort({ shiftDate: 1, startedAt: 1 })
      .exec();

    const previousMonth = this.getPreviousMonthKey(month);
    const previousMonthShifts = await this.shiftModel
      .find({ ...baseFilter, shiftDate: new RegExp(`^${previousMonth}`) })
      .exec();

    const serializedShifts = await this.serializeShifts(monthShifts);
    const days = this.groupSerializedShiftsByDay(serializedShifts, "asc");

    // Fold planned hours (schedule + admin corrections) into each day so the
    // calendar can colour/value days by the "Planned" source too.
    const plannedByKey = await this.computePlannedMsByKey(monthShifts);
    const plannedMsByDate = new Map<string, number>();
    const seenPlannedKeys = new Set<string>();
    for (const shift of monthShifts) {
      const date = String(shift.shiftDate);
      const key = `${String(shift.projectId)}|${String(shift.workerId)}|${date}`;
      if (seenPlannedKeys.has(key)) {
        continue;
      }
      seenPlannedKeys.add(key);
      const ms = plannedByKey.get(key) || 0;
      if (ms) {
        plannedMsByDate.set(date, (plannedMsByDate.get(date) || 0) + ms);
      }
    }

    let monthPlannedDurationMs = 0;
    let monthManualDurationMs = 0;
    for (const day of days) {
      day.plannedDurationMs = plannedMsByDate.get(day.date) || 0;
      monthPlannedDurationMs += day.plannedDurationMs;
      monthManualDurationMs += day.manualDurationMs;
    }

    return {
      month,
      availableMonths,
      monthTotalDurationMs: this.sumShiftDurations(monthShifts),
      monthPlannedDurationMs,
      monthManualDurationMs,
      previousMonthTotalDurationMs: this.sumShiftDurations(previousMonthShifts),
      days,
    };
  }

  async list(user: AuthenticatedUser, query: ListShiftsDto) {
    await this.finalizeStaleShifts(user.userId);
    const shifts = await this.findAccessibleShifts(user, query, "desc");

    const serializedShifts = await this.serializeShifts(shifts);

    return {
      items: serializedShifts,
      days: this.groupSerializedShiftsByDay(serializedShifts, "desc"),
    };
  }

  async export(
    user: AuthenticatedUser,
    query: ExportShiftsDto,
  ): Promise<ShiftExportResult> {
    await this.finalizeStaleShifts(user.userId);

    const format = query.format || "pdf";
    const hoursSource: HoursSource = query.hoursSource || "gps";
    const shifts = await this.findAccessibleShifts(user, query, "asc");

    const plannedByKey =
      hoursSource === "planned"
        ? await this.computePlannedMsByKey(shifts)
        : new Map<string, number>();
    const serializedShifts = this.applySourceDuration(
      await this.serializeShifts(shifts),
      hoursSource,
      plannedByKey,
    );

    const days = this.groupSerializedShiftsByDay(serializedShifts, "asc");
    const totalDurationMs = serializedShifts.reduce(
      (total, shift) => total + shift.durationMs,
      0,
    );
    const fileBaseName = this.buildExportFileBaseName(query, days);

    if (format === "tidsunderlag") {
      return {
        buffer: await this.buildTidsunderlagPdf(serializedShifts, days, query),
        fileName: `${fileBaseName.replace("shift-report", "tidsunderlag")}.pdf`,
        mimeType: "application/pdf",
      };
    }

    if (format === "excel") {
      return {
        buffer: await this.buildExcelReport(
          serializedShifts,
          days,
          query,
          totalDurationMs,
          hoursSource,
        ),
        fileName: `${fileBaseName}.xlsx`,
        mimeType:
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      };
    }

    // PDF = the web admin's «Timmar» table (owner 19.11: the phone must give
    // the same file as the computer).
    const gridDates = this.tidsunderlagDates(query, days);
    return {
      buffer: await this.buildHoursGridPdf(
        serializedShifts,
        gridDates,
        hoursSource,
      ),
      fileName: gridDates.length
        ? `hours_${gridDates[0]}_${gridDates[gridDates.length - 1]}.pdf`
        : `${fileBaseName}.pdf`,
      mimeType: "application/pdf",
    };
  }

  // Same table as byggexp-admin Hours → PDF: project name on top, a row per
  // worker (all their projects summed per day), 0 on empty days, Dagssumma.
  private async buildHoursGridPdf(
    shifts: SerializedShiftRecord[],
    dates: string[],
    hoursSource: HoursSource,
  ): Promise<Buffer> {
    const round2 = (n: number) => Math.round(n * 100) / 100;
    const dayIndex = new Map(dates.map((date, i) => [date, i]));
    const workers = new Map<string, { name: string; ms: number[] }>();
    const projectNames = new Set<string>();
    for (const shift of shifts) {
      const i = dayIndex.get(shift.shiftDate);
      if (i === undefined) continue;
      if (shift.projectName) projectNames.add(shift.projectName);
      const key = String(shift.workerId);
      if (!workers.has(key)) {
        workers.set(key, {
          name: shift.workerName || key,
          ms: dates.map(() => 0),
        });
      }
      workers.get(key)!.ms[i] += shift.durationMs || 0;
    }
    const rows = [...workers.values()]
      .map((worker) => {
        const cells = worker.ms.map((ms) => round2(ms / 3600000));
        return {
          name: worker.name,
          cells,
          total: round2(cells.reduce((sum, h) => sum + h, 0)),
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name, "sv"));

    // Labels as in the admin's Swedish UI.
    const basis =
      hoursSource === "planned"
        ? "planerat"
        : hoursSource === "manual"
          ? "Manuellt"
          : "GPS";
    const period = dates.length
      ? `${dates[0]} – ${dates[dates.length - 1]}`
      : "";
    const html = buildHoursGridHtml({
      project:
        [...projectNames].sort((a, b) => a.localeCompare(b, "sv")).join(", ") ||
        "Alla projekt",
      title: `Timmar · ${period}`,
      subtitle: basis,
      totalLabel: `Totalt (${basis})`,
      dates,
      rows,
    });
    const browser = await launchForInvoicePdf();
    try {
      const page = await browser.newPage();
      await page.setContent(html, { waitUntil: "load" });
      return Buffer.from(
        await page.pdf({
          format: hoursGridPageFormat(dates),
          landscape: true,
          printBackground: true,
          preferCSSPageSize: true,
        }),
      );
    } finally {
      await browser.close();
    }
  }

  // Tidsunderlag (same table as the web admin's): a column for every day of
  // the asked period, a row per worker, one green band per project. «Intern
  // tid» is never billed, so it is left out.
  private async buildTidsunderlagPdf(
    shifts: SerializedShiftRecord[],
    days: ShiftDayRecord[],
    query: ExportShiftsDto,
  ): Promise<Buffer> {
    const dates = this.tidsunderlagDates(query, days);
    const dayIndex = new Map(dates.map((date, i) => [date, i]));
    const projectIds = Array.from(
      new Set(shifts.map((shift) => String(shift.projectId))),
    );
    const projects = await this.projectModel
      .find({ _id: { $in: projectIds } })
      .select("_id name littera internal")
      .lean()
      .exec();
    const projectById = new Map(
      projects.map((project) => [String(project._id), project]),
    );

    const round2 = (n: number) => Math.round(n * 100) / 100;
    const byProject = new Map<
      string,
      {
        label: string;
        name: string;
        workers: Map<string, { name: string; ms: number[] }>;
      }
    >();
    for (const shift of shifts) {
      const i = dayIndex.get(shift.shiftDate);
      const project = projectById.get(String(shift.projectId));
      if (i === undefined || project?.internal) continue;
      const key = String(shift.projectId);
      if (!byProject.has(key)) {
        // Top cell: the name; green band: the project number only — the name
        // is never repeated (owner 19.11).
        const name = project?.name || shift.projectName || "";
        const littera = (project?.littera || "").trim();
        byProject.set(key, {
          label: littera,
          name,
          workers: new Map(),
        });
      }
      const workers = byProject.get(key)!.workers;
      const workerKey = String(shift.workerId);
      if (!workers.has(workerKey)) {
        workers.set(workerKey, {
          name: shift.workerName || workerKey,
          ms: dates.map(() => 0),
        });
      }
      workers.get(workerKey)!.ms[i] += shift.durationMs || 0;
    }

    const groups: TidsunderlagGroup[] = [...byProject.values()]
      .map((project) => {
        const rows = [...project.workers.values()]
          .map((worker) => {
            const cells = worker.ms.map((ms) => {
              const hours = round2(ms / 3600000);
              return hours > 0 ? hours : null;
            });
            return {
              name: worker.name,
              cells,
              total: round2(
                cells.reduce<number>((sum, h) => sum + (h || 0), 0),
              ),
            };
          })
          .filter((row) => row.total > 0)
          .sort((a, b) => a.name.localeCompare(b.name, "sv"));
        return {
          label: project.label,
          name: project.name,
          rows,
          totalHours: round2(rows.reduce((sum, row) => sum + row.total, 0)),
        };
      })
      .filter((group) => group.rows.length)
      .sort((a, b) => a.label.localeCompare(b.label, "sv"));

    // Several projects: a band without a number names its project, otherwise
    // the rows could not be told apart. One project: its name is on top.
    if (groups.length > 1) {
      for (const group of groups) group.label = group.label || group.name || "";
    }

    const tidsDays = toTidsunderlagDays(dates);
    const title =
      groups.length === 1 ? groups[0].name || "Tidsunderlag" : "Tidsunderlag";
    const html = buildTidsunderlagHtml({
      title,
      days: tidsDays,
      groups,
      totalHours: round2(groups.reduce((sum, g) => sum + g.totalHours, 0)),
    });
    const browser = await launchForInvoicePdf();
    try {
      const page = await browser.newPage();
      await page.setContent(html, { waitUntil: "load" });
      return Buffer.from(
        await page.pdf({
          format: tidsunderlagPageFormat(tidsDays),
          landscape: true,
          printBackground: true,
          preferCSSPageSize: true,
        }),
      );
    } finally {
      await browser.close();
    }
  }

  // Every day of the asked period (picked days, from–to, or the month); with
  // no period, the span of the days that have hours.
  private tidsunderlagDates(
    query: ExportShiftsDto,
    days: ShiftDayRecord[],
  ): string[] {
    if (query.dates) {
      return Array.from(
        new Set(
          query.dates
            .split(",")
            .map((d) => d.trim())
            .filter(Boolean),
        ),
      ).sort();
    }
    let from = query.from;
    let to = query.to;
    if (query.month) {
      const [y, m] = query.month.split("-").map(Number);
      from = `${query.month}-01`;
      to = `${query.month}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, "0")}`;
    }
    from = from || days[0]?.date;
    to = to || days[days.length - 1]?.date;
    if (!from || !to || from > to) return [];
    const out: string[] = [];
    const cursor = new Date(`${from}T00:00:00Z`);
    const end = new Date(`${to}T00:00:00Z`);
    while (cursor <= end && out.length < 93) {
      out.push(cursor.toISOString().slice(0, 10));
      cursor.setUTCDate(cursor.getUTCDate() + 1);
    }
    return out;
  }

  private hoursSourceLabel(hoursSource: HoursSource) {
    if (hoursSource === "planned") {
      return "Planned (contract)";
    }
    if (hoursSource === "manual") {
      return "Manual (worker)";
    }
    return "GPS (measured)";
  }

  async findOneAccessible(user: AuthenticatedUser, shiftId: string) {
    await this.finalizeStaleShifts(user.userId);

    const filter = await this.buildAccessibleShiftFilter(user, {});
    const shift = await this.shiftModel
      .findOne({
        _id: shiftId,
        ...filter,
      })
      .exec();

    if (!shift) {
      throw new NotFoundException(`Shift with ID "${shiftId}" not found`);
    }

    return this.serializeShift(shift);
  }

  // Chronological audit log of a single shift's transitions. Authorizes with the
  // same tenant filter as findOneAccessible, so a manager only sees shifts in
  // their company (and a worker only their own).
  async getShiftTimeline(user: AuthenticatedUser, shiftId: string) {
    const filter = await this.buildAccessibleShiftFilter(
      user,
      {} as ListShiftsDto,
    );
    const shift = await this.shiftModel
      .findOne({ _id: shiftId, ...filter })
      .select("_id")
      .lean()
      .exec();

    if (!shift) {
      throw new NotFoundException(`Shift with ID "${shiftId}" not found`);
    }

    return this.shiftEventModel
      .find({ shiftId })
      .sort({ createdAt: 1 })
      .lean()
      .exec();
  }

  /**
   * Append one row to the shift audit log. FIRE-AND-FORGET: the caller does not
   * await this, and any failure (DB hiccup, missing project) is swallowed — a
   * transition must never be broken or slowed because an event failed to log.
   * companyId is resolved from the project (the Shift has none) so admin
   * timeline queries can scope by tenant.
   */
  private recordEvent(
    shift: ShiftDocument,
    type: ShiftEventType,
    source: ShiftEventSource,
    opts: { reason?: string; byUserId?: string | null; occurredAt?: Date } = {},
  ): void {
    const shiftId = String(shift._id);
    const projectId = String(shift.projectId);
    const workerId = String(shift.workerId);

    void (async () => {
      try {
        let companyId: string | null = null;
        try {
          const project = await this.projectModel
            .findById(projectId)
            .select("companyId")
            .lean()
            .exec();
          companyId = project?.companyId ? String(project.companyId) : null;
        } catch {
          companyId = null;
        }

        await this.shiftEventModel.create({
          shiftId,
          projectId,
          workerId,
          companyId,
          type,
          source,
          reason: opts.reason || "",
          byUserId: opts.byUserId ?? null,
          occurredAt: opts.occurredAt ?? new Date(),
        });
      } catch (error) {
        this.logger.warn(
          `Failed to record shift event ${type} for shift ${shiftId}: ${
            (error as Error)?.message || error
          }`,
        );
      }
    })();
  }

  // Map a completion dto.source string onto an event source bucket.
  private completionEventSource(source?: string | null): ShiftEventSource {
    const value = (source || "").trim().toLowerCase();
    if (value === "system") {
      return ShiftEventSource.System;
    }
    if (value === "gps" || value === "geofence") {
      return ShiftEventSource.Gps;
    }
    return ShiftEventSource.Manual;
  }

  // Photos taken with no running shift (owner 15.12) — the worker's own.
  async addLoosePhotos(user: AuthenticatedUser, files: ShiftPhotoFile[]) {
    const created = await this.loosePhotoModel.insertMany(
      files.map((file) => ({ ...file, workerId: user.userId })),
    );
    return created.map((photo) => this.serializeLoosePhoto(photo));
  }

  // A worker sees their own loose photos; an admin may pass workerId to see
  // an employee's (admin photo view marks them «Utan arbetspass»).
  async listLoosePhotos(user: AuthenticatedUser, workerId?: string) {
    let ownerId = user.userId;
    if (
      workerId &&
      String(workerId) !== String(user.userId) &&
      user.role !== UserRole.Worker
    ) {
      const worker = await this.userModel
        .findById(workerId)
        .select("companyId")
        .exec();
      if (!worker) throw new NotFoundException("Worker not found");
      if (
        user.role !== UserRole.SuperAdmin &&
        String(worker.companyId || "") !== String(user.companyId || "")
      ) {
        throw new ForbiddenException("Worker belongs to another company.");
      }
      ownerId = String(workerId);
    }
    const photos = await this.loosePhotoModel
      .find({ workerId: ownerId })
      .sort({ uploadedAt: -1 })
      .exec();
    return photos.map((photo) => this.serializeLoosePhoto(photo));
  }

  // Move a loose photo into one of the worker's own shifts.
  async assignLoosePhoto(
    user: AuthenticatedUser,
    photoId: string,
    shiftId: string,
  ) {
    const photo = await this.loosePhotoModel
      .findOne({ _id: photoId, workerId: user.userId })
      .exec();
    if (!photo) {
      throw new NotFoundException(`Photo with ID "${photoId}" not found`);
    }
    const shift = await this.findOwnedShift(user.userId, shiftId);
    shift.photos = [
      ...(shift.photos || []),
      {
        name: photo.name,
        url: photo.url,
        mimeType: photo.mimeType,
        size: photo.size,
        uploadedAt: photo.uploadedAt,
        ...(photo.comment ? { comment: photo.comment } : {}),
      },
    ];
    await shift.save();
    await this.loosePhotoModel.deleteOne({ _id: photo._id }).exec();
    return this.serializeShift(shift);
  }

  private serializeLoosePhoto(photo: {
    _id: unknown;
    workerId?: string;
    name: string;
    url: string;
    mimeType?: string;
    size?: number;
    uploadedAt?: Date;
    comment?: string;
  }) {
    return {
      id: String(photo._id),
      workerId: String(photo.workerId || ""),
      name: photo.name,
      url: photo.url,
      mimeType: photo.mimeType,
      size: photo.size,
      uploadedAt: photo.uploadedAt,
      comment: photo.comment || "",
    };
  }

  private async findOwnedShift(userId: string, shiftId: string) {
    const shift = await this.shiftModel
      .findOne({ _id: shiftId, workerId: userId })
      .exec();

    if (!shift) {
      throw new NotFoundException(`Shift with ID "${shiftId}" not found`);
    }

    return shift;
  }

  private async ensureProjectAccess(
    user: AuthenticatedUser,
    projectId: string,
  ) {
    const project = await this.projectModel.findById(projectId).exec();

    if (!project) {
      throw new NotFoundException(`Project with ID "${projectId}" not found`);
    }

    if (
      user.role === UserRole.CompanyAdmin ||
      user.role === UserRole.SuperAdmin
    ) {
      if (project.companyId !== user.companyId) {
        throw new ForbiddenException("You do not have access to this project.");
      }

      return project;
    }

    if (user.role === UserRole.ProjectAdmin) {
      const hasAccess =
        project.ownerId === user.userId ||
        project.projectManagerId === user.userId ||
        project.projectAdmins.includes(user.userId);

      if (!hasAccess) {
        throw new ForbiddenException("You do not have access to this project.");
      }

      return project;
    }

    if (
      user.role === UserRole.Worker &&
      !project.workers.includes(user.userId)
    ) {
      throw new ForbiddenException("You do not have access to this project.");
    }

    return project;
  }

  private async findAccessibleShifts(
    user: AuthenticatedUser,
    query: Pick<
      ListShiftsDto,
      "month" | "from" | "to" | "dates" | "projectId" | "workerId"
    >,
    order: "asc" | "desc",
  ) {
    const filter = await this.buildAccessibleShiftFilter(user, query);
    this.applyShiftDateFilter(filter, query);

    return this.shiftModel
      .find(filter)
      .sort({ shiftDate: order === "asc" ? 1 : -1, startedAt: 1 })
      .exec();
  }

  private applyShiftDateFilter(
    filter: Record<string, unknown>,
    query: Pick<ListShiftsDto, "month" | "from" | "to" | "dates">,
  ) {
    if (query.dates) {
      const dateList = query.dates
        .split(",")
        .map((date) => date.trim())
        .filter(Boolean);

      if (dateList.length) {
        filter.shiftDate = { $in: dateList };
      }

      return;
    }

    if (query.month) {
      filter.shiftDate = new RegExp(`^${query.month}`);
      return;
    }

    if (!query.from && !query.to) {
      return;
    }

    filter.shiftDate = {};

    if (query.from) {
      (filter.shiftDate as Record<string, string>).$gte = query.from;
    }

    if (query.to) {
      (filter.shiftDate as Record<string, string>).$lte = query.to;
    }
  }

  // Public so the körjournal report reuses the same who-sees-whose-shifts rule.
  async buildAccessibleShiftFilter(
    user: AuthenticatedUser,
    query: ListShiftsDto,
  ) {
    const filter: Record<string, unknown> = {};

    // Superadmin is scoped to its own company like a company admin.
    if (
      user.role === UserRole.CompanyAdmin ||
      user.role === UserRole.SuperAdmin
    ) {
      const projectFilter: Record<string, unknown> = {
        companyId: user.companyId,
      };

      if (query.projectId) {
        projectFilter._id = query.projectId;
      }

      const projects = await this.projectModel
        .find(projectFilter)
        .select("_id")
        .lean()
        .exec();
      const projectIds = projects.map((project) => project._id.toString());

      if (!projectIds.length) {
        return { projectId: { $in: [] } };
      }

      filter.projectId = { $in: projectIds };

      const scopedWorkerIds = (query.workerIds || "")
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean);
      if (scopedWorkerIds.length) {
        filter.workerId = { $in: scopedWorkerIds };
      } else if (query.workerId) {
        filter.workerId = query.workerId;
      }

      return filter;
    }

    if (user.role === UserRole.ProjectAdmin) {
      const projectFilter: Record<string, unknown> = {
        $or: [
          { ownerId: user.userId },
          { projectManagerId: user.userId },
          { projectAdmins: user.userId },
        ],
      };

      if (query.projectId) {
        projectFilter._id = query.projectId;
      }

      const projects = await this.projectModel
        .find(projectFilter)
        .select("_id")
        .lean()
        .exec();
      const projectIds = projects.map((project) => project._id.toString());

      if (!projectIds.length) {
        return { projectId: { $in: [] } };
      }

      filter.projectId = { $in: projectIds };

      const scopedWorkerIds = (query.workerIds || "")
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean);
      if (scopedWorkerIds.length) {
        filter.workerId = { $in: scopedWorkerIds };
      } else if (query.workerId) {
        filter.workerId = query.workerId;
      }

      return filter;
    }

    if (user.role === UserRole.Subcontractor) {
      const own =
        user.companyId && user.subcontractorId
          ? await this.userModel
              .find({
                companyId: user.companyId,
                subcontractorId: String(user.subcontractorId),
              })
              .select("_id")
              .lean()
              .exec()
          : [];
      filter.workerId = { $in: own.map((u) => String(u._id)) };
      if (query.projectId) {
        filter.projectId = query.projectId;
      }
      return filter;
    }

    filter.workerId = user.userId;

    if (query.projectId) {
      filter.projectId = query.projectId;
    }

    return filter;
  }

  private async finalizeStaleShifts(userId: string) {
    await this.finalizeExpiredOpenShifts(userId);
    await this.finalizeShiftsPastScheduleDeadline(userId);
  }

  /**
   * Reconciles open shifts globally — the per-user finalizers above only run
   * when that user hits the API. For every worker with an open shift it runs the
   * vetted prior-day / past-schedule finalizers, which bound a shift to its
   * scheduled end and the day rollover. A silent device (phone asleep, app
   * backgrounded) does NOT pause an active shift: the worker stays "At work"
   * until they stop manually, leave the project area, or those finalizers close
   * the shift.
   */
  // GDPR data minimisation: drop the stored location snapshot from shifts once
  // they are older than the retention window (default 90 days). Tune with the
  // GPS_RETENTION_DAYS env var.
  @Cron(CronExpression.EVERY_DAY_AT_3AM)
  async purgeOldLocationSnapshots(): Promise<void> {
    if (cronsDisabled()) {
      return;
    }
    const days = Number(process.env.GPS_RETENTION_DAYS) || 90;
    const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    try {
      const result = await this.shiftModel.updateMany(
        { locationSnapshot: { $nin: ["", null] }, createdAt: { $lt: cutoff } },
        { $set: { locationSnapshot: "" } },
      );
      if (result.modifiedCount) {
        this.logger.log(
          `Purged location snapshots from ${result.modifiedCount} shift(s) older than ${days} days`,
        );
      }
    } catch (error) {
      this.logger.error("Failed to purge old location snapshots", error);
    }
  }

  @Cron(CronExpression.EVERY_10_MINUTES)
  async reconcileOpenShifts(): Promise<void> {
    if (cronsDisabled() || this.isReconcilingOpenShifts) {
      return;
    }

    this.isReconcilingOpenShifts = true;

    try {
      const workerIds: string[] = await this.shiftModel.distinct("workerId", {
        status: { $in: [ShiftStatus.Active, ShiftStatus.Paused] },
      });

      for (const workerId of workerIds) {
        await this.finalizeStaleShifts(workerId);
      }
    } catch (error) {
      this.logger.error("Failed to reconcile open shifts", error);
    } finally {
      this.isReconcilingOpenShifts = false;
    }
  }

  /**
   * Pauses a shift document in place: closes the open segment at `at`, banks the
   * accrued duration and marks it Paused. `autoPausedReason` distinguishes an
   * automatic pause (offline / left area — eligible for auto-resume) from a
   * deliberate manual pause (empty string).
   */
  private pauseShiftDocument(
    shift: ShiftDocument,
    at: Date,
    autoPausedReason = "",
  ) {
    this.closeOpenSegment(shift, at);
    shift.durationMs = this.sumSegmentDurations(shift.segments);
    shift.lastResumedAt = null;
    shift.endedAt = at;
    shift.status = ShiftStatus.Paused;
    shift.autoPausedReason = autoPausedReason;
  }

  /**
   * Resumes a paused shift document in place: opens a fresh segment, marks it
   * Active and clears any auto-pause marker.
   */
  private resumeShiftDocument(shift: ShiftDocument, at: Date) {
    shift.status = ShiftStatus.Active;
    shift.lastResumedAt = at;
    shift.endedAt = undefined;
    shift.autoPausedReason = "";
    shift.segments.push({ startedAt: at, durationMs: 0 });
  }

  private assertCanStartShift(project: ProjectDocument) {
    const window = getShiftScheduleWindow(project.shiftSchedule);

    if (window.enforced && !window.canStart) {
      throw new BadRequestException(getStartWindowErrorMessage(window));
    }
  }

  private canCompleteShift(project: ProjectDocument, at: Date = new Date()) {
    const window = getShiftScheduleWindow(project.shiftSchedule, at);
    return !window.enforced || window.canComplete;
  }

  private async getShiftCloseTime(projectId: string, shiftDate: string) {
    const project = await this.projectModel
      .findById(projectId)
      .select("shiftSchedule")
      .lean()
      .exec();
    const scheduledDeadline = project?.shiftSchedule?.enabled
      ? getScheduledShiftDeadline(project.shiftSchedule, shiftDate)
      : null;

    return scheduledDeadline || this.getDayEnd(shiftDate);
  }

  private async finalizeShiftsPastScheduleDeadline(userId: string) {
    const today = this.getDateKey(new Date());
    const openShifts = await this.shiftModel
      .find({
        workerId: userId,
        shiftDate: today,
        status: { $in: [ShiftStatus.Active, ShiftStatus.Paused] },
      })
      .exec();

    for (const shift of openShifts) {
      const project = await this.projectModel
        .findById(shift.projectId)
        .select("shiftSchedule")
        .lean()
        .exec();

      if (!project?.shiftSchedule?.enabled) {
        continue;
      }

      if (!isPastShiftScheduleDeadline(project.shiftSchedule)) {
        continue;
      }

      const closeAt =
        getScheduledShiftDeadline(project.shiftSchedule, shift.shiftDate) ||
        new Date();

      if (shift.status === ShiftStatus.Active) {
        this.closeOpenSegment(shift, closeAt);
        shift.durationMs = this.sumSegmentDurations(shift.segments);
        shift.lastResumedAt = null;
      }

      shift.endedAt =
        shift.endedAt ||
        shift.segments[shift.segments.length - 1]?.endedAt ||
        closeAt;
      shift.status = ShiftStatus.Completed;
      shift.completionReason = shift.completionReason || "schedule_deadline";
      shift.completionSource = shift.completionSource || "system";
      await shift.save();

      await this.usersService.setOffDutyStatus(userId, {
        reason: "schedule_deadline",
        updatedAt: closeAt,
      });

      this.recordEvent(
        shift,
        ShiftEventType.Completed,
        ShiftEventSource.System,
        {
          reason: shift.completionReason || "schedule_deadline",
          occurredAt: closeAt,
        },
      );
    }
  }

  private async finalizeExpiredOpenShifts(userId: string) {
    const today = this.getDateKey(new Date());
    const outdatedShifts = await this.shiftModel
      .find({
        workerId: userId,
        shiftDate: { $lt: today },
        status: { $in: [ShiftStatus.Active, ShiftStatus.Paused] },
      })
      .exec();

    for (const shift of outdatedShifts) {
      const shiftDayEnd = await this.getShiftCloseTime(
        shift.projectId,
        shift.shiftDate,
      );

      if (shift.status === ShiftStatus.Active) {
        this.closeOpenSegment(shift, shiftDayEnd);
        shift.durationMs = this.sumSegmentDurations(shift.segments);
        shift.lastResumedAt = null;
      }

      shift.endedAt =
        shift.endedAt ||
        shift.segments[shift.segments.length - 1]?.endedAt ||
        shiftDayEnd;
      shift.status = ShiftStatus.Completed;
      shift.completionReason = shift.completionReason || "expired_day_end";
      shift.completionSource = shift.completionSource || "system";
      await shift.save();

      await this.usersService.setOffDutyStatus(userId, {
        reason: "expired_day_end",
        updatedAt: shiftDayEnd,
      });

      this.recordEvent(
        shift,
        ShiftEventType.Completed,
        ShiftEventSource.System,
        {
          reason: shift.completionReason || "expired_day_end",
          occurredAt: shiftDayEnd,
        },
      );
    }
  }

  private closeOpenSegment(shift: ShiftDocument, endedAt: Date) {
    const activeSegment = [...shift.segments]
      .reverse()
      .find((segment) => !segment.endedAt);

    if (!activeSegment) {
      return;
    }

    const startedAt = new Date(activeSegment.startedAt);
    const safeEnd =
      endedAt.getTime() < startedAt.getTime() ? startedAt : endedAt;

    activeSegment.endedAt = safeEnd;
    activeSegment.durationMs = Math.max(
      0,
      safeEnd.getTime() - startedAt.getTime(),
    );
  }

  private sumMonthDurations(workerId: string, month: string) {
    return this.shiftModel
      .find({ workerId, shiftDate: new RegExp(`^${month}`) })
      .exec()
      .then((shifts) => this.sumShiftDurations(shifts));
  }

  private sumShiftDurations(shifts: ShiftDocument[]) {
    return shifts.reduce(
      (total, shift) => total + this.getEffectiveDuration(shift),
      0,
    );
  }

  private sumSegmentDurations(segments: ShiftSegment[]) {
    return segments.reduce(
      (total, segment) => total + (segment.durationMs || 0),
      0,
    );
  }

  private groupSerializedShiftsByDay(
    shifts: SerializedShiftRecord[],
    order: "asc" | "desc",
  ): ShiftDayRecord[] {
    const grouped = new Map<string, ShiftDayRecord>();

    for (const shift of shifts) {
      const key = shift.shiftDate;
      const current = grouped.get(key) || {
        date: key,
        totalDurationMs: 0,
        plannedDurationMs: 0,
        manualDurationMs: 0,
        overtimeMs: 0,
        obMs: 0,
        shifts: [],
      };

      current.totalDurationMs += shift.durationMs;
      current.manualDurationMs += shift.manualDurationMs || 0;
      current.overtimeMs += shift.overtimeMs || 0;
      current.obMs += shift.obMs || 0;
      current.shifts.push(shift);
      grouped.set(key, current);
    }

    return Array.from(grouped.values()).sort((left, right) =>
      order === "asc"
        ? left.date.localeCompare(right.date)
        : right.date.localeCompare(left.date),
    );
  }

  private async serializeShifts(shifts: ShiftDocument[]) {
    const serializedShifts = shifts.map((shift) => this.serializeShift(shift));

    if (!serializedShifts.length) {
      return serializedShifts;
    }

    const workerIds = Array.from(
      new Set(serializedShifts.map((shift) => shift.workerId).filter(Boolean)),
    );
    const users = await this.userModel
      .find({ _id: { $in: workerIds } })
      .select("_id name")
      .lean()
      .exec();
    const workerNamesById = new Map(
      users.map((user) => [user._id.toString(), user.name]),
    );

    return serializedShifts.map((shift) => ({
      ...shift,
      workerName: workerNamesById.get(shift.workerId) || null,
    }));
  }

  // Hours per worker per project for the period — the month-end view payroll
  // asks for ("which sites was he on, and how long"), so one file covers every
  // project a worker touched instead of one export per project.
  private summarizeByWorkerProject(shifts: SerializedShiftRecord[]) {
    const byWorker = new Map<
      string,
      {
        workerName: string;
        totalMs: number;
        projects: Map<
          string,
          { projectName: string; dates: Set<string>; ms: number }
        >;
      }
    >();
    for (const shift of shifts) {
      const workerKey = String(shift.workerId);
      if (!byWorker.has(workerKey)) {
        byWorker.set(workerKey, {
          workerName: shift.workerName || workerKey,
          totalMs: 0,
          projects: new Map(),
        });
      }
      const worker = byWorker.get(workerKey)!;
      const projectKey = String(shift.projectId);
      if (!worker.projects.has(projectKey)) {
        worker.projects.set(projectKey, {
          projectName: shift.projectName || projectKey,
          dates: new Set(),
          ms: 0,
        });
      }
      const project = worker.projects.get(projectKey)!;
      project.dates.add(shift.shiftDate);
      project.ms += shift.durationMs || 0;
      worker.totalMs += shift.durationMs || 0;
    }
    return [...byWorker.values()]
      .sort((a, b) => a.workerName.localeCompare(b.workerName, "sv"))
      .map((worker) => ({
        workerName: worker.workerName,
        totalMs: worker.totalMs,
        projects: [...worker.projects.values()]
          .sort((a, b) => b.ms - a.ms)
          .map((project) => ({
            projectName: project.projectName,
            days: project.dates.size,
            ms: project.ms,
          })),
      }));
  }

  private msToHours(ms: number) {
    return Math.round((ms / 3_600_000) * 100) / 100;
  }

  private async buildExcelReport(
    shifts: SerializedShiftRecord[],
    days: ShiftDayRecord[],
    query: ExportShiftsDto,
    totalDurationMs: number,
    hoursSource: HoursSource,
  ) {
    const workbook = new ExcelJS.Workbook();
    const worksheet = workbook.addWorksheet("Shift report");

    worksheet.columns = [
      { header: "Date", key: "date", width: 14 },
      { header: "Worker", key: "worker", width: 24 },
      { header: "Project", key: "project", width: 28 },
      { header: "Location", key: "location", width: 24 },
      { header: "Start", key: "start", width: 22 },
      { header: "End", key: "end", width: 22 },
      { header: "Duration", key: "duration", width: 14 },
      { header: "Status", key: "status", width: 14 },
      { header: "Photos", key: "photos", width: 10 },
      // Dagens rapport — the columns payroll actually needs out of the app.
      { header: "Hour type", key: "hourType", width: 14 },
      // Övertid inside the day's duration; only "approved" is paid as overtime.
      { header: "Overtime h", key: "overtimeHours", width: 12 },
      { header: "Overtime", key: "overtimeStatus", width: 12 },
      // OB inside the day's duration; only "approved" is paid as OB.
      { header: "OB h", key: "obHours", width: 10 },
      { header: "OB", key: "obStatus", width: 12 },
      { header: "Travel km", key: "travelKm", width: 12 },
      { header: "Travel h", key: "travelHours", width: 12 },
      { header: "Daily allowance", key: "perDiem", width: 16 },
      { header: "Approved", key: "approved", width: 12 },
      { header: "Note", key: "note", width: 40 },
    ];

    worksheet.addRow(["Shift report"]);
    worksheet.mergeCells("A1:S1");
    worksheet.getCell("A1").font = { size: 16, bold: true };

    worksheet.addRow(["Generated at", this.formatDateTimeValue(new Date())]);
    worksheet.addRow(["Period", this.getReportPeriodLabel(query, days)]);
    worksheet.addRow(["Hours source", this.hoursSourceLabel(hoursSource)]);
    worksheet.addRow(["Total shifts", shifts.length]);
    worksheet.addRow([
      "Total duration",
      this.formatDurationLabel(totalDurationMs),
    ]);
    worksheet.addRow([]);

    const headerRow = worksheet.addRow({
      date: "Date",
      worker: "Worker",
      project: "Project",
      location: "Location",
      start: "Start",
      end: "End",
      duration: "Duration",
      status: "Status",
      photos: "Photos",
      hourType: "Hour type",
      overtimeHours: "Overtime h",
      overtimeStatus: "Overtime",
      obHours: "OB h",
      obStatus: "OB",
      travelKm: "Travel km",
      travelHours: "Travel h",
      perDiem: "Daily allowance",
      approved: "Approved",
      note: "Note",
    });

    headerRow.font = { bold: true };
    headerRow.eachCell((cell) => {
      cell.fill = {
        type: "pattern",
        pattern: "solid",
        fgColor: { argb: "FFEAF4FF" },
      };
      cell.border = {
        top: { style: "thin", color: { argb: "FFD8E6F3" } },
        left: { style: "thin", color: { argb: "FFD8E6F3" } },
        bottom: { style: "thin", color: { argb: "FFD8E6F3" } },
        right: { style: "thin", color: { argb: "FFD8E6F3" } },
      };
    });

    for (const day of days) {
      const dayRow = worksheet.addRow({
        date: day.date,
        duration: this.formatDurationLabel(day.totalDurationMs),
      });
      dayRow.font = { bold: true };

      for (const shift of day.shifts) {
        worksheet.addRow({
          date: shift.shiftDate,
          worker: shift.workerName || shift.workerId,
          project: shift.projectName || shift.projectId,
          location: shift.location || "-",
          start: this.formatDateTimeValue(shift.startedAt),
          end: this.formatDateTimeValue(shift.endedAt),
          duration: this.formatDurationLabel(shift.durationMs),
          status: shift.status,
          photos: shift.photos?.length || 0,
          hourType: shift.hourType || "normal",
          overtimeHours: this.msToHours(shift.overtimeMs || 0),
          overtimeStatus: shift.overtimeMs ? shift.overtimeStatus || "" : "",
          obHours: this.msToHours(shift.obMs || 0),
          obStatus: shift.obMs ? shift.obStatus || "" : "",
          travelKm: shift.travelKm || 0,
          travelHours: shift.travelMinutes
            ? Math.round((shift.travelMinutes / 60) * 100) / 100
            : 0,
          perDiem: shift.perDiem || "none",
          approved: shift.approvedAt
            ? this.formatDateTimeValue(shift.approvedAt)
            : "",
          note: shift.dayNote || "",
        });
      }
    }

    const summarySheet = workbook.addWorksheet("Per project");
    summarySheet.columns = [
      { header: "Worker", key: "worker", width: 26 },
      { header: "Project", key: "project", width: 32 },
      { header: "Days", key: "days", width: 8 },
      { header: "Hours", key: "hours", width: 10 },
    ];
    summarySheet.getRow(1).font = { bold: true };
    for (const worker of this.summarizeByWorkerProject(shifts)) {
      for (const project of worker.projects) {
        summarySheet.addRow({
          worker: worker.workerName,
          project: project.projectName,
          days: project.days,
          hours: this.msToHours(project.ms),
        });
      }
      const totalRow = summarySheet.addRow({
        worker: worker.workerName,
        project: "Total",
        hours: this.msToHours(worker.totalMs),
      });
      totalRow.font = { bold: true };
      summarySheet.addRow({});
    }

    return Buffer.from(await workbook.xlsx.writeBuffer());
  }

  private serializeShift(shift: ShiftDocument) {
    const effectiveDurationMs = this.getEffectiveDuration(shift);
    const shiftId = (
      shift as unknown as { _id: { toString(): string } }
    )._id.toString();

    return {
      id: shiftId,
      workerId: shift.workerId,
      projectId: shift.projectId,
      projectName: shift.projectNameSnapshot,
      location: shift.locationSnapshot,
      shiftDate: shift.shiftDate,
      startedAt: shift.startedAt,
      endedAt: shift.endedAt,
      lastResumedAt: shift.lastResumedAt,
      status: shift.status,
      durationMs: effectiveDurationMs,
      storedDurationMs: shift.durationMs,
      manualDurationMs:
        shift.manualDurationMs == null ? null : shift.manualDurationMs,
      // Dagens rapport — sent back with the shift, otherwise the app reopens the
      // report empty and the day looks unreported however often it is saved.
      hourType: shift.hourType || "normal",
      overtimeMs: shift.overtimeMs || 0,
      overtimeStatus: shift.overtimeStatus || null,
      obMs: shift.obMs || 0,
      obStatus: shift.obStatus || null,
      travelKm: shift.travelKm || 0,
      trips: shift.trips || [],
      // Tells the app this server keeps GPS-measured trips (older servers
      // would strip the measurement).
      tripsGps: true,
      // …and checks trips against a trip order's planned route (owner 05.12).
      tripsRoute: true,
      travelMinutes: shift.travelMinutes || 0,
      perDiem: shift.perDiem || "none",
      dayNote: shift.dayNote || "",
      ataId: shift.ataId || null,
      reportedAt: shift.reportedAt || null,
      approvedAt: shift.approvedAt || null,
      completionReason: shift.completionReason || null,
      completionSource: shift.completionSource || null,
      completionNotifiedAt: shift.completionNotifiedAt || null,
      photos: (shift.photos || []).map((photo) => ({
        name: photo.name,
        url: photo.url,
        mimeType: photo.mimeType,
        size: photo.size,
        uploadedAt: photo.uploadedAt,
        comment: photo.comment || "",
      })),
      segments: (shift.segments || []).map((segment) => ({
        startedAt: segment.startedAt,
        endedAt: segment.endedAt,
        durationMs:
          segment.durationMs ||
          (segment.endedAt
            ? Math.max(
                0,
                new Date(segment.endedAt).getTime() -
                  new Date(segment.startedAt).getTime(),
              )
            : 0),
      })),
    };
  }

  private getEffectiveDuration(shift: ShiftDocument) {
    if (shift.status !== ShiftStatus.Active || !shift.lastResumedAt) {
      return shift.durationMs || this.sumSegmentDurations(shift.segments || []);
    }

    return (
      shift.durationMs +
      Math.max(0, Date.now() - new Date(shift.lastResumedAt).getTime())
    );
  }

  // Planned hours for a day from the project's workday window (same rule the
  // Hours grid uses). null when the project has no enforced schedule, so there
  // is no planned baseline.
  private schedulePlannedHours(
    project?: { shiftSchedule?: Project["shiftSchedule"] } | null,
  ): number | null {
    // Same rule as the Hours grid: the window is the plan even when the
    // project doesn't enforce it at check-in.
    const schedule = project?.shiftSchedule;
    if (!schedule) {
      return null;
    }
    const window =
      parseTimeToMinutes(schedule.workDayEndTime || "16:00") -
      parseTimeToMinutes(schedule.workDayStartTime || "07:00");
    if (!(window > 0)) return null;
    // Same rule as the Hours grid: the window minus the project's lunch.
    const lunch = Math.max(0, Number(schedule.lunchMinutes ?? 60) || 0);
    const minutes = window > lunch ? window - lunch : window;
    return minutes / 60;
  }

  /**
   * Planned duration (ms) per `projectId|workerId|date` for the given shifts.
   * Planned = the admin's corrected hours (HourAdjustment) when present, else
   * the project's schedule window. Deduped by key so two shifts on the same
   * day/project don't double-count the planned baseline.
   */
  private async computePlannedMsByKey(
    shifts: Array<Pick<Shift, "projectId" | "workerId" | "shiftDate">>,
  ): Promise<Map<string, number>> {
    const plannedByKey = new Map<string, number>();
    if (!shifts.length) {
      return plannedByKey;
    }

    const projectIds = [...new Set(shifts.map((s) => String(s.projectId)))];
    const dates = shifts.map((s) => String(s.shiftDate));
    const minDate = dates.reduce((a, b) => (a < b ? a : b));
    const maxDate = dates.reduce((a, b) => (a > b ? a : b));

    const [projects, adjustments] = await Promise.all([
      this.projectModel
        .find({ _id: { $in: projectIds } })
        .select("_id shiftSchedule")
        .lean()
        .exec(),
      this.adjustmentModel
        .find({
          projectId: { $in: projectIds },
          date: { $gte: minDate, $lte: maxDate },
        })
        .lean()
        .exec(),
    ]);

    const projectById = new Map(projects.map((p) => [String(p._id), p]));
    const adjByKey = new Map(
      adjustments.map((a) => [`${a.projectId}|${a.workerId}|${a.date}`, a]),
    );

    for (const shift of shifts) {
      const key = `${String(shift.projectId)}|${String(shift.workerId)}|${String(shift.shiftDate)}`;
      if (plannedByKey.has(key)) {
        continue;
      }
      const adj = adjByKey.get(key);
      const hours = adj
        ? adj.plannedHours
        : this.schedulePlannedHours(projectById.get(String(shift.projectId)));
      plannedByKey.set(key, hours == null ? 0 : hours * MS_PER_HOUR);
    }

    return plannedByKey;
  }

  // Re-value each shift's durationMs to the chosen hours source so downstream
  // day/total sums and report rows reflect that source. GPS is the stored
  // measured value (unchanged). Planned is a per-day-per-project quantity, so
  // it is assigned to the first shift of each key and 0 to the rest.
  private applySourceDuration(
    shifts: SerializedShiftRecord[],
    hoursSource: HoursSource,
    plannedByKey: Map<string, number>,
  ): SerializedShiftRecord[] {
    if (hoursSource === "gps") {
      return shifts;
    }

    const usedPlannedKeys = new Set<string>();

    return shifts.map((shift) => {
      let durationMs: number;

      if (hoursSource === "manual") {
        durationMs = shift.manualDurationMs || 0;
      } else {
        const key = `${shift.projectId}|${shift.workerId}|${shift.shiftDate}`;
        if (usedPlannedKeys.has(key)) {
          durationMs = 0;
        } else {
          usedPlannedKeys.add(key);
          durationMs = plannedByKey.get(key) || 0;
        }
      }

      return { ...shift, durationMs };
    });
  }

  private getDateKey(date: Date) {
    const year = date.getFullYear();
    const month = `${date.getMonth() + 1}`.padStart(2, "0");
    const day = `${date.getDate()}`.padStart(2, "0");

    return `${year}-${month}-${day}`;
  }

  private getMonthKey(date: Date) {
    return this.getDateKey(date).slice(0, 7);
  }

  private getPreviousMonthKey(monthKey: string) {
    const [year, month] = monthKey.split("-").map(Number);
    const previousMonthDate = new Date(year, month - 2, 1);

    return this.getMonthKey(previousMonthDate);
  }

  private getDayEnd(shiftDate: string) {
    const [year, month, day] = shiftDate.split("-").map(Number);

    return new Date(year, month - 1, day, 23, 59, 59, 999);
  }

  private getReportPeriodLabel(
    query: Pick<ListShiftsDto, "month" | "from" | "to" | "dates">,
    days: ShiftDayRecord[],
  ) {
    if (query.dates) {
      const dateList = query.dates
        .split(",")
        .map((date) => date.trim())
        .filter(Boolean);

      if (dateList.length === 1) {
        return dateList[0];
      }

      if (dateList.length > 1) {
        return `${dateList[0]} - ${dateList[dateList.length - 1]} (${dateList.length} days)`;
      }
    }

    if (query.month) {
      return query.month;
    }

    if (query.from || query.to) {
      return `${query.from || "..."} - ${query.to || "..."}`;
    }

    if (!days.length) {
      return "All time";
    }

    return `${days[0].date} - ${days[days.length - 1].date}`;
  }

  private formatDurationLabel(durationMs: number) {
    const totalMinutes = Math.round(Math.max(0, durationMs) / 60000);
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;

    return `${hours}h ${String(minutes).padStart(2, "0")}m`;
  }

  private formatDateTimeValue(value?: Date | string | null) {
    if (!value) {
      return "-";
    }

    const date = new Date(value);

    if (Number.isNaN(date.getTime())) {
      return "-";
    }

    return date.toLocaleString("en-US", {
      year: "numeric",
      month: "short",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  }

  private formatTimeValue(value?: Date | string | null) {
    if (!value) {
      return "-";
    }

    const date = new Date(value);

    if (Number.isNaN(date.getTime())) {
      return "-";
    }

    return date.toLocaleTimeString("en-US", {
      hour: "2-digit",
      minute: "2-digit",
    });
  }

  private buildExportFileBaseName(
    query: Pick<ListShiftsDto, "month" | "from" | "to">,
    days: ShiftDayRecord[],
  ) {
    const rawRange =
      query.month || query.from || query.to
        ? `${query.month || query.from || "from"}-${query.to || query.month || "to"}`
        : days.length
          ? `${days[0].date}-${days[days.length - 1].date}`
          : "all-time";

    return `shift-report-${this.sanitizeFilePart(rawRange)}`;
  }

  private sanitizeFilePart(value: string) {
    return value
      .replace(/[^a-zA-Z0-9-_]+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "")
      .toLowerCase();
  }
}
