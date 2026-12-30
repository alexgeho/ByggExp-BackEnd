import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { Model } from "mongoose";
import { Project, ProjectDocument } from "../projects/schemas/project.schema";
import {
  Shift,
  ShiftDocument,
  ShiftStatus,
} from "../shifts/schemas/shift.schema";
import { User, UserDocument, UserRole } from "../users/schemas/user.schema";
import { parseTimeToMinutes } from "../shifts/shift-schedule.util";
import {
  HourAdjustment,
  HourAdjustmentDocument,
} from "./schemas/hour-adjustment.schema";
import {
  LeaveRequest,
  LeaveRequestDocument,
  LeaveStatus,
} from "../leave/schemas/leave-request.schema";
import { HoursQueryDto } from "./dto/hours-query.dto";
import { SaveAdjustmentDto } from "./dto/save-adjustment.dto";
import { DemoSeedDto } from "./dto/demo-seed.dto";
import { combinePlannedDay, PlannedPart } from "./planned-day.util";
import { isSwedishDayOff } from "../common/swedish-holidays";

type AuthenticatedUser = {
  userId: string;
  role: UserRole;
  companyId?: string | null;
  subcontractorId?: string | null;
};

const MS_PER_HOUR = 1000 * 60 * 60;
// TEMPORARY — the only company demoSeed may write to (the video demo account).
const DEMO_COMPANY_ID = "6a6621b011e14c117d0f9275";
const round = (value: number) => Math.round(value * 100) / 100;

@Injectable()
export class HoursService {
  constructor(
    @InjectModel(Shift.name) private shiftModel: Model<ShiftDocument>,
    @InjectModel(Project.name) private projectModel: Model<ProjectDocument>,
    @InjectModel(User.name) private userModel: Model<UserDocument>,
    @InjectModel(HourAdjustment.name)
    private adjustmentModel: Model<HourAdjustmentDocument>,
    @InjectModel(LeaveRequest.name)
    private leaveModel: Model<LeaveRequestDocument>,
  ) {}

  private getEntityId(value: unknown): string {
    if (!value) return "";
    if (typeof value === "string") return value;
    const entity = value as { _id?: unknown; id?: unknown };
    return String(entity._id ?? entity.id ?? "");
  }

  // Planned hours for a day = project workday window; null when the project has
  // no enforced schedule (then there is no planned baseline to compare against).
  private schedulePlanned(
    project: Pick<Project, "shiftSchedule">,
  ): number | null {
    // The work-day window is the plan whether or not the project ENFORCES it
    // at check-in (`enabled` only decides whether a shift may start outside
    // the window). A project created with 07:00–16:00 and enforcement off used
    // to plan nothing at all.
    const schedule = project.shiftSchedule;
    if (!schedule) return null;
    const window =
      parseTimeToMinutes(schedule.workDayEndTime || "16:00") -
      parseTimeToMinutes(schedule.workDayStartTime || "07:00");
    if (!(window > 0)) return null;
    // Planned = the working window minus the project's own lunch break:
    // 07:00–16:00 with an hour's lunch is an 8-hour day, not 9. The schema
    // defaults lunch to 60; a lean read of an older project may not carry it.
    const lunch = Math.max(0, Number(schedule.lunchMinutes ?? 60) || 0);
    const minutes = window > lunch ? window - lunch : window;
    return round(minutes / 60);
  }

  // Normalise a Date/date-string to a "YYYY-MM-DD" key (UTC), matching how
  // shiftDate is stored and how query.from/to are compared.
  private toDateKey(value: unknown): string | null {
    if (!value) return null;
    const date = value instanceof Date ? value : new Date(value as string);
    if (Number.isNaN(date.getTime())) return null;
    return date.toISOString().slice(0, 10);
  }

  // A project's start/end date is picked as a calendar day in the admin and
  // saved as local midnight, i.e. the evening before in UTC: 23.09 arrives as
  // 2026-09-22T22:00Z. Read it back in the project's own timezone, or the plan
  // starts (and ends) a day early.
  private projectDateKey(value: unknown, timeZone?: string): string | null {
    if (!value) return null;
    const date = value instanceof Date ? value : new Date(value as string);
    if (Number.isNaN(date.getTime())) return null;
    try {
      return date.toLocaleDateString("en-CA", {
        timeZone: timeZone || "Europe/Stockholm",
      });
    } catch {
      return date.toISOString().slice(0, 10);
    }
  }

  // First day hours may be planned/entered for a project ("YYYY-MM-DD"), or
  // null when the project has no start date (then nothing is locked).
  private projectStartKey(project: ProjectDocument): string | null {
    return this.projectDateKey(
      project.beginningDate,
      project.shiftSchedule?.timezone,
    );
  }

  // Working days (Mon–Fri) between two YYYY-MM-DD keys, inclusive.
  // Saturday/Sunday and Swedish public holidays (incl. julafton, nyårsafton,
  // midsommarafton) are days off: no schedule baseline, only an explicit
  // planned entry puts hours there (owner 2026-12-30).
  private isWeekendKey(date: string): boolean {
    const dow = new Date(`${date}T00:00:00Z`).getUTCDay();
    return dow === 0 || dow === 6 || isSwedishDayOff(date);
  }

  private eachWorkingDate(start: string, end: string): string[] {
    const out: string[] = [];
    const cur = new Date(`${start}T00:00:00Z`);
    const last = new Date(`${end}T00:00:00Z`);
    let guard = 0;
    while (cur.getTime() <= last.getTime() && guard < 1000) {
      const key = cur.toISOString().slice(0, 10);
      if (!this.isWeekendKey(key)) out.push(key);
      cur.setUTCDate(cur.getUTCDate() + 1);
      guard += 1;
    }
    return out;
  }

  // Projects the caller may read hours for, optionally narrowed to one project.
  private async accessibleProjects(
    user: AuthenticatedUser,
    projectId?: string,
    includeOwnAsWorker = false,
  ): Promise<ProjectDocument[]> {
    const filter: Record<string, unknown> = {};

    if (
      user.role === UserRole.SuperAdmin ||
      user.role === UserRole.CompanyAdmin
    ) {
      // Superadmin behaves like a company admin here — scoped to its own
      // company, never across tenants (empty until it has a companyId).
      if (!user.companyId) return [];
      filter.companyId = user.companyId;
      if (projectId) filter._id = projectId;
    } else if (user.role === UserRole.ProjectAdmin) {
      filter.$or = [
        { ownerId: user.userId },
        { projectManagerId: user.userId },
        { projectAdmins: user.userId },
      ];
      if (projectId) filter._id = projectId;
    } else if (includeOwnAsWorker && user.role === UserRole.Subcontractor) {
      // A subcontractor's contact reads the sites its own people are on; the
      // grid is then cut down to those people in getGrid.
      if (!user.companyId || !user.subcontractorId) return [];
      const ownIds = await this.subcontractorUserIds(
        user.companyId,
        user.subcontractorId,
      );
      if (!ownIds.length) return [];
      filter.companyId = user.companyId;
      filter.workers = { $in: ownIds };
      if (projectId) filter._id = projectId;
    } else if (includeOwnAsWorker && user.role === UserRole.Worker) {
      // A worker reads only the sites they are on — their own row is cut out
      // of the grid in getGrid, so they never see a colleague's hours.
      if (!user.companyId) return [];
      filter.companyId = user.companyId;
      filter.workers = user.userId;
      if (projectId) filter._id = projectId;
    } else {
      return [];
    }

    return this.projectModel.find(filter).exec();
  }

  private async subcontractorUserIds(
    companyId: string,
    subcontractorId: string,
  ): Promise<string[]> {
    const users = await this.userModel
      .find({ companyId, subcontractorId: String(subcontractorId) })
      .select("_id")
      .lean()
      .exec();
    return users.map((u) => this.getEntityId(u));
  }

  async getGrid(user: AuthenticatedUser, query: HoursQueryDto) {
    // A worker gets the same grid as the admin, narrowed to their own row: the
    // app's "План" reads it, so the phone plans every working day of the site
    // (07:00–16:00 minus lunch) and not only the days a shift was logged.
    const selfOnly = user.role === UserRole.Worker;
    const projects = await this.accessibleProjects(
      user,
      query.projectId,
      true,
    );
    const projectById = new Map(projects.map((p) => [this.getEntityId(p), p]));
    const projectIds = [...projectById.keys()];

    // Days before a project's start are locked: no planned baseline, no admin
    // corrections (older ones saved before this rule are ignored), and the
    // grid tells the client each start so it can refuse edits there.
    const projectStarts: Record<string, string | null> = {};
    for (const [pid, project] of projectById) {
      projectStarts[pid] = this.projectStartKey(project);
    }
    const beforeStart = (pid: string, date: string) => {
      const start = projectStarts[pid];
      return !!start && date < start;
    };

    if (!projectIds.length) {
      return {
        from: query.from || null,
        to: query.to || null,
        projectId: query.projectId || null,
        projectStarts,
        workers: [],
      };
    }

    const shiftFilter: Record<string, unknown> = {
      projectId: { $in: projectIds },
    };
    if (selfOnly) shiftFilter.workerId = user.userId;
    if (query.from || query.to) {
      const range: Record<string, string> = {};
      if (query.from) range.$gte = query.from;
      if (query.to) range.$lte = query.to;
      shiftFilter.shiftDate = range;
    }

    // Approved Frånvaro (leave) overlapping the period — those days render as an
    // absence in the grid (amber dash, not counted). Company-scoped and keyed by
    // worker below; dates stored as "YYYY-MM-DD" strings so range compares work.
    const companyIds = [
      ...new Set(
        projects
          .map((p) => this.getEntityId(p.companyId) || String(p.companyId))
          .filter(Boolean),
      ),
    ];
    const leaveFilter: Record<string, unknown> = {
      status: LeaveStatus.Approved,
    };
    if (companyIds.length) leaveFilter.companyId = { $in: companyIds };
    if (query.to) leaveFilter.startDate = { $lte: query.to };
    if (query.from) leaveFilter.endDate = { $gte: query.from };

    const [shifts, allAdjustments, leaves] = await Promise.all([
      this.shiftModel.find(shiftFilter).lean().exec(),
      this.adjustmentModel
        .find({ projectId: { $in: projectIds } })
        .lean()
        .exec(),
      this.leaveModel.find(leaveFilter).lean().exec(),
    ]);
    const adjustments = allAdjustments.filter(
      (adj) => !beforeStart(String(adj.projectId), String(adj.date)),
    );

    // worker → set of absent date keys (Mon–Fri only, clamped to the query range).
    const leaveDatesByWorker = new Map<string, Set<string>>();
    for (const leave of leaves) {
      const start = this.toDateKey(leave.startDate);
      const end = this.toDateKey(leave.endDate) || start;
      if (!start) continue;
      const rangeStart = query.from && query.from > start ? query.from : start;
      const rangeEnd = query.to && query.to < (end || start) ? query.to : end;
      if (!rangeEnd || rangeStart > rangeEnd) continue;
      const workerId = String(leave.userId);
      if (!leaveDatesByWorker.has(workerId))
        leaveDatesByWorker.set(workerId, new Set());
      const set = leaveDatesByWorker.get(workerId)!;
      for (const date of this.eachWorkingDate(rangeStart, rangeEnd))
        set.add(date);
    }

    // adjustments keyed by project|worker|date
    const adjMap = new Map<string, HourAdjustment>();
    for (const adj of adjustments) {
      adjMap.set(`${adj.projectId}|${adj.workerId}|${adj.date}`, adj);
    }

    // group shifts by worker → date → { actualMs, manualMs, projectIds }
    // actualMs = GPS/measured; manualMs = worker-entered hours (null until any
    // shift on the day has one), so the grid can bill on the "Manual" source.
    type DayAgg = {
      actualMs: number;
      manualMs: number;
      hasManual: boolean;
      absent: boolean;
      projects: Set<string>;
    };
    const now = Date.now();
    // Live worked time: an active shift's currently-running segment is not yet
    // banked into durationMs, so add the elapsed time since it last resumed —
    // otherwise an in-progress shift reads as 0 hours until it is paused/stopped
    // (which, since offline auto-pause was removed, no longer happens mid-day).
    const workedMs = (shift: Shift): number => {
      const banked = Number(shift.durationMs) || 0;
      if (shift.status !== ShiftStatus.Active) {
        return banked;
      }
      const resumedAt = shift.lastResumedAt || shift.startedAt;
      if (!resumedAt) {
        return banked;
      }
      return banked + Math.max(0, now - new Date(resumedAt).getTime());
    };
    const byWorker = new Map<string, Map<string, DayAgg>>();
    for (const shift of shifts) {
      const workerId = String(shift.workerId);
      const date = String(shift.shiftDate);
      if (!byWorker.has(workerId)) byWorker.set(workerId, new Map());
      const days = byWorker.get(workerId)!;
      if (!days.has(date))
        days.set(date, {
          actualMs: 0,
          manualMs: 0,
          hasManual: false,
          absent: false,
          projects: new Set(),
        });
      const day = days.get(date)!;
      day.actualMs += workedMs(shift);
      if (shift.manualDurationMs != null) {
        day.manualMs += Number(shift.manualDurationMs) || 0;
        day.hasManual = true;
      }
      day.projects.add(String(shift.projectId));
    }

    // Seed rows from planned adjustments in range so a planned-only (e.g. future)
    // day still shows, and from each accessible project's team so the roster is
    // available to plan against even before any shifts exist in the period.
    const inRange = (date: string) =>
      (!query.from || date >= query.from) && (!query.to || date <= query.to);
    for (const adj of adjustments) {
      const date = String(adj.date);
      if (!inRange(date)) continue;
      const workerId = String(adj.workerId);
      if (!byWorker.has(workerId)) byWorker.set(workerId, new Map());
      const days = byWorker.get(workerId)!;
      if (!days.has(date))
        days.set(date, {
          actualMs: 0,
          manualMs: 0,
          hasManual: false,
          absent: false,
          projects: new Set(),
        });
      days.get(date)!.projects.add(String(adj.projectId));
    }
    // Seed each accessible project's whole team — workers AND project admins —
    // so everyone added to the project shows on the grid even before any shifts
    // exist. When the project has an enabled shift schedule and a date range,
    // also seed the planned baseline onto every working day (Mon–Fri) in range,
    // so `planned` is pre-filled from the project's work-day window.
    for (const project of projects) {
      const pid = this.getEntityId(project);
      const team = new Set(
        [...(project.workers || []), ...(project.projectAdmins || [])].map(
          (id) => String(id),
        ),
      );
      for (const workerId of team) {
        if (!byWorker.has(workerId)) byWorker.set(workerId, new Map());
      }

      // Planned prefill needs a work-day window and a range to fill. A project
      // without an end date (open-ended, the common case for a new site) or
      // without a start date plans across the period being viewed instead of
      // planning nothing.
      if (this.schedulePlanned(project) == null) continue;
      const tz = project.shiftSchedule?.timezone;
      const projStart =
        this.projectDateKey(project.beginningDate, tz) || query.from || null;
      const projEnd =
        this.projectDateKey(project.endDate, tz) || query.to || null;
      if (!projStart || !projEnd) continue;
      const rangeStart =
        query.from && query.from > projStart ? query.from : projStart;
      const rangeEnd = query.to && query.to < projEnd ? query.to : projEnd;
      if (rangeStart > rangeEnd) continue;

      for (const date of this.eachWorkingDate(rangeStart, rangeEnd)) {
        for (const workerId of team) {
          const days = byWorker.get(workerId)!;
          if (!days.has(date))
            days.set(date, {
              actualMs: 0,
              manualMs: 0,
              hasManual: false,
              absent: false,
              projects: new Set(),
            });
          days.get(date)!.projects.add(pid);
        }
      }
    }

    // Mark approved-leave days absent — only for workers already on the grid
    // (i.e. on a project team or with shifts), so leave never pulls in unrelated
    // people. An absent day wins over any planned prefill: the cell renders as an
    // amber dash and its hours are not counted.
    for (const [workerId, dates] of leaveDatesByWorker) {
      if (!byWorker.has(workerId)) continue;
      const days = byWorker.get(workerId)!;
      for (const date of dates) {
        if (!days.has(date))
          days.set(date, {
            actualMs: 0,
            manualMs: 0,
            hasManual: false,
            absent: false,
            projects: new Set(),
          });
        days.get(date)!.absent = true;
      }
    }

    const candidateIds = [...byWorker.keys()].filter(
      (id) => !selfOnly || id === String(user.userId),
    );
    const users = await this.userModel
      .find({ _id: { $in: candidateIds } })
      .select("name role profession avatarUrl subcontractorId")
      .lean()
      .exec();
    const userById = new Map(users.map((u) => [this.getEntityId(u), u]));

    // Which firm's people to show. A subcontractor's contact always gets its
    // own firm only; the company's admins may narrow the grid with the filter
    // ("own" = own staff, an id = that subcontractor).
    const firmFilter =
      user.role === UserRole.Subcontractor
        ? String(user.subcontractorId || "none")
        : selfOnly
          ? null
          : query.subcontractorId || null;
    const workerIds = candidateIds.filter((id) => {
      if (!firmFilter) return true;
      const firm = userById.get(id)?.subcontractorId
        ? String(userById.get(id)?.subcontractorId)
        : null;
      return firmFilter === "own" ? !firm : firm === firmFilter;
    });

    // Company admins work and log hours too, so their shifts count on the Hours
    // grid. Only the platform superadmin is excluded.
    const isStaffRole = (id: string) => {
      const role = userById.get(id)?.role;
      return role !== UserRole.SuperAdmin;
    };

    const workers = workerIds.filter(isStaffRole).map((workerId) => {
      const u = userById.get(workerId);
      const days = byWorker.get(workerId)!;
      const cells: Record<string, unknown> = {};

      for (const [date, day] of days) {
        const projectList = [...day.projects];
        // One person, one day: see combinePlannedDay for how several orders
        // add up (they do not — the schedule default counts once).
        const adjustedParts: PlannedPart[] = [];
        const baselines: number[] = [];
        let edited = false;

        for (const pid of projectList) {
          const project = projectById.get(pid);
          // A weekend shift (GPS/Manual) must not pull in the weekday plan.
          const basePlanned =
            project && !this.isWeekendKey(date)
              ? this.schedulePlanned(project)
              : null;
          const adj = adjMap.get(`${pid}|${workerId}|${date}`);
          if (adj) {
            edited = true;
            adjustedParts.push({
              planned: adj.plannedHours,
              orig: adj.originalPlannedHours,
            });
          } else if (basePlanned != null) {
            baselines.push(basePlanned);
          }
        }
        const plan = combinePlannedDay(adjustedParts, baselines);
        const hasPlan = plan != null;
        const plannedSum = plan?.planned ?? 0;
        const origSum = plan?.orig ?? 0;

        if (day.absent) {
          // Approved Frånvaro — the worker is away: no planned/GPS/manual, so the
          // day is deducted from Total Planned straight away. The grid flags the
          // cell amber (same "attention" colour as under/over) and shows a dash.
          cells[date] = {
            actual: null,
            manual: null,
            planned: null,
            orig: null,
            edited: false,
            absent: true,
            projectId: projectList.length === 1 ? projectList[0] : null,
            multiProject: projectList.length > 1,
          };
          continue;
        }
        cells[date] = {
          actual: round(day.actualMs / MS_PER_HOUR),
          manual: day.hasManual ? round(day.manualMs / MS_PER_HOUR) : null,
          planned: hasPlan ? round(plannedSum) : null,
          orig: hasPlan ? round(origSum) : null,
          edited,
          projectId: projectList.length === 1 ? projectList[0] : null,
          multiProject: projectList.length > 1,
        };
      }

      return {
        workerId,
        name: u?.name || "Unknown",
        role: u?.role || null,
        profession: u?.profession || null,
        subcontractorId: u?.subcontractorId ? String(u.subcontractorId) : null,
        avatarUrl: u?.avatarUrl || null,
        cells,
      };
    });

    return {
      from: query.from || null,
      to: query.to || null,
      projectId: query.projectId || null,
      projectStarts,
      workers,
    };
  }

  // Labor cost per project = Σ (worked hours × the worker's hourly rate) over
  // all shifts on accessible projects. Workers without a rate contribute 0.
  async laborCostByProject(user: AuthenticatedUser) {
    const projects = await this.accessibleProjects(user);
    const projectIds = projects.map((p) => this.getEntityId(p));
    if (!projectIds.length) {
      return { byProject: {}, total: 0 };
    }

    const shifts = await this.shiftModel
      .find({ projectId: { $in: projectIds } })
      .select("workerId projectId durationMs")
      .lean()
      .exec();

    const workerIds = [...new Set(shifts.map((s) => String(s.workerId)))];
    const users = await this.userModel
      .find({ _id: { $in: workerIds } })
      .select("hourlyRate")
      .lean()
      .exec();
    const rateById = new Map(
      users.map((u) => [this.getEntityId(u), Number(u.hourlyRate) || 0]),
    );

    const byProject: Record<string, number> = {};
    let total = 0;
    for (const shift of shifts) {
      const hours = (Number(shift.durationMs) || 0) / MS_PER_HOUR;
      const cost = hours * (rateById.get(String(shift.workerId)) || 0);
      if (!cost) continue;
      const projectId = String(shift.projectId);
      byProject[projectId] = (byProject[projectId] || 0) + cost;
      total += cost;
    }

    for (const key of Object.keys(byProject)) {
      byProject[key] = round(byProject[key]);
    }
    return { byProject, total: round(total) };
  }

  async saveAdjustment(user: AuthenticatedUser, dto: SaveAdjustmentDto) {
    const [project] = await this.accessibleProjects(user, dto.projectId);
    if (!project) {
      throw new NotFoundException("Project not found or not accessible");
    }

    const companyId =
      this.getEntityId(project.companyId) || String(project.companyId);
    if (!companyId) {
      throw new BadRequestException("Project has no company");
    }
    if (
      (user.role === UserRole.CompanyAdmin ||
        user.role === UserRole.SuperAdmin) &&
      String(user.companyId) !== String(companyId)
    ) {
      throw new ForbiddenException("Project belongs to another company");
    }

    const start = this.projectStartKey(project);
    if (start && dto.date < start) {
      throw new BadRequestException(
        `Hours can't be entered before the project start (${start})`,
      );
    }

    const existing = await this.adjustmentModel
      .findOne({
        companyId,
        projectId: dto.projectId,
        workerId: dto.workerId,
        date: dto.date,
      })
      .exec();

    // Keep the very first schedule-derived value as the trail's origin.
    const originalPlannedHours = existing
      ? existing.originalPlannedHours
      : this.isWeekendKey(dto.date)
        ? 0
        : (this.schedulePlanned(project) ?? 0);

    const saved = await this.adjustmentModel
      .findOneAndUpdate(
        {
          companyId,
          projectId: dto.projectId,
          workerId: dto.workerId,
          date: dto.date,
        },
        {
          companyId,
          projectId: dto.projectId,
          workerId: dto.workerId,
          date: dto.date,
          plannedHours: dto.plannedHours,
          originalPlannedHours,
          updatedByUserId: user.userId,
          ...(dto.note !== undefined ? { note: dto.note } : {}),
        },
        { new: true, upsert: true, setDefaultsOnInsert: true },
      )
      .exec();

    return saved;
  }

  // Delete every planned correction for a project (optionally within a date
  // range). The affected worker-days then read their schedule-derived baseline
  // again — used to undo test/bulk edits that got stuck overriding the schedule.
  async resetAdjustments(
    user: AuthenticatedUser,
    {
      projectId,
      from,
      to,
      workerId,
    }: { projectId: string; from?: string; to?: string; workerId?: string },
  ): Promise<{ deleted: number }> {
    if (!projectId) {
      throw new BadRequestException("projectId is required");
    }
    const [project] = await this.accessibleProjects(user, projectId);
    if (!project) {
      throw new NotFoundException("Project not found or not accessible");
    }
    const companyId =
      this.getEntityId(project.companyId) || String(project.companyId);
    if (
      (user.role === UserRole.CompanyAdmin ||
        user.role === UserRole.SuperAdmin) &&
      String(user.companyId) !== String(companyId)
    ) {
      throw new ForbiddenException("Project belongs to another company");
    }

    const filter: Record<string, unknown> = { companyId, projectId };
    // One worker only — clearing a single cell (from = to = that day).
    if (workerId) filter.workerId = workerId;
    if (from || to) {
      filter.date = {
        ...(from ? { $gte: from } : {}),
        ...(to ? { $lte: to } : {}),
      };
    }

    const res = await this.adjustmentModel.deleteMany(filter).exec();
    return { deleted: res.deletedCount || 0 };
  }

  // TEMPORARY — demo data for the feature videos; remove after recording.
  // Replaces every shift of one project of the demo company inside [from, to]
  // with the given days: GPS hours as tracked segments around a lunch break,
  // manual hours as the worker's own entry.
  async demoSeed(user: AuthenticatedUser, dto: DemoSeedDto) {
    if (String(user.companyId || "") !== DEMO_COMPANY_ID) {
      throw new ForbiddenException("Demo data is not available here.");
    }
    const project = await this.projectModel
      .findOne({ _id: dto.projectId, companyId: DEMO_COMPANY_ID })
      .exec();
    if (!project) {
      throw new NotFoundException("Project not found");
    }
    if (dto.from > dto.to) {
      throw new BadRequestException("from must not be after to");
    }

    const workerIds = [...new Set(dto.entries.map((e) => e.workerId))];
    const known = await this.userModel
      .find({ _id: { $in: workerIds }, companyId: DEMO_COMPANY_ID })
      .select("_id")
      .lean()
      .exec();
    if (known.length !== workerIds.length) {
      throw new BadRequestException("Unknown worker in entries");
    }
    if (dto.entries.some((e) => e.date < dto.from || e.date > dto.to)) {
      throw new BadRequestException("Entry outside the from–to range");
    }

    const lunchMs = MS_PER_HOUR;
    const docs = dto.entries.map((entry) => {
      const startedAt = new Date(entry.startedAt);
      const durationMs = Math.round(entry.gpsHours * MS_PER_HOUR);
      const firstMs = Math.min(durationMs, 4 * MS_PER_HOUR);
      const restMs = durationMs - firstMs;
      const firstEnd = new Date(startedAt.getTime() + firstMs);
      const segments = [{ startedAt, endedAt: firstEnd, durationMs: firstMs }];
      let endedAt = firstEnd;
      if (restMs > 0) {
        const secondStart = new Date(firstEnd.getTime() + lunchMs);
        endedAt = new Date(secondStart.getTime() + restMs);
        segments.push({ startedAt: secondStart, endedAt, durationMs: restMs });
      }
      const manual = entry.manualHours;
      return {
        workerId: entry.workerId,
        projectId: dto.projectId,
        projectNameSnapshot: project.name,
        locationSnapshot: project.location || "",
        shiftDate: entry.date,
        startedAt,
        endedAt,
        status: ShiftStatus.Completed,
        segments: durationMs > 0 ? segments : [],
        durationMs,
        manualDurationMs:
          manual == null ? null : Math.round(manual * MS_PER_HOUR),
        reportedAt: manual == null ? null : endedAt,
        completionReason: durationMs > 0 ? "shift_completed" : "manual",
        completionSource: "worker",
        photos: [],
      };
    });

    const removed = await this.shiftModel
      .deleteMany({
        projectId: dto.projectId,
        shiftDate: { $gte: dto.from, $lte: dto.to },
        status: { $ne: ShiftStatus.Active },
      })
      .exec();
    const created = await this.shiftModel.insertMany(docs);
    return { removed: removed.deletedCount || 0, created: created.length };
  }
}
