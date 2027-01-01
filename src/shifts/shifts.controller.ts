import {
  Body,
  Patch,
  Controller,
  Get,
  Param,
  Post,
  Query,
  Res,
  Request,
  StreamableFile,
  UploadedFiles,
  UseGuards,
  UseInterceptors,
} from "@nestjs/common";
import type { Response as ExpressResponse } from "express";
import { AuthGuard } from "@nestjs/passport";
import { FilesInterceptor } from "@nestjs/platform-express";
import { diskStorage } from "multer";
import { extname } from "path";
import { Roles } from "../common/decorators/roles.decorator";
import { RolesGuard } from "../common/guards/roles.guard";
import { UserRole } from "../users/schemas/user.schema";
import { CompleteShiftDto } from "./dto/complete-shift.dto";
import { ExportShiftsDto } from "./dto/export-shifts.dto";
import { ListShiftsDto } from "./dto/list-shifts.dto";
import { DayReportDto } from "./dto/day-report.dto";
import { SetManualHoursDto } from "./dto/set-manual-hours.dto";
import { AddManualHoursDto } from "./dto/add-manual-hours.dto";
import { OvertimeDecisionDto } from "./dto/overtime-decision.dto";
import { PauseShiftDto } from "./dto/pause-shift.dto";
import { ResumeShiftDto } from "./dto/resume-shift.dto";
import { StartShiftDto } from "./dto/start-shift.dto";
import { ShiftsService } from "./shifts.service";
import { KorjournalService } from "./korjournal.service";
import { TripRouteAlertsService } from "./trip-route-alerts.service";
import { TripRouteEventDto } from "./dto/trip-route-event.dto";

const shiftPhotosStorage = diskStorage({
  destination: "./uploads/shift-photos",
  filename: (_req, file, callback) => {
    const safeBaseName =
      file.originalname
        .replace(extname(file.originalname), "")
        .replace(/[^a-zA-Z0-9-_]/g, "_")
        .slice(0, 80) || "photo";

    callback(
      null,
      `${Date.now()}-${safeBaseName}${extname(file.originalname)}`,
    );
  },
});

type UploadedPhotoFile = {
  originalname: string;
  filename: string;
  mimetype: string;
  size: number;
};

@Controller("shifts")
@UseGuards(AuthGuard("jwt"), RolesGuard)
export class ShiftsController {
  constructor(
    private readonly shiftsService: ShiftsService,
    private readonly korjournalService: KorjournalService,
    private readonly tripRouteAlerts: TripRouteAlertsService,
  ) {}

  @Post("start")
  @Roles(
    UserRole.SuperAdmin,
    UserRole.CompanyAdmin,
    UserRole.ProjectAdmin,
    UserRole.Worker,
  )
  start(@Request() req, @Body() dto: StartShiftDto) {
    return this.shiftsService.start(req.user, dto);
  }

  // Manual hours with no clock-in on the app. Admins log for any worker on a
  // project they manage; a worker may log only their own hours (enforced in the
  // service by matching dto.workerId to the caller).
  @Post("manual")
  @Roles(
    UserRole.SuperAdmin,
    UserRole.CompanyAdmin,
    UserRole.ProjectAdmin,
    UserRole.Worker,
  )
  addManualHours(@Request() req, @Body() dto: AddManualHoursDto) {
    return this.shiftsService.addManualHours(req.user, dto);
  }

  @Get("personalliggare/:projectId")
  @Roles(UserRole.SuperAdmin, UserRole.CompanyAdmin, UserRole.ProjectAdmin)
  getPersonalliggare(
    @Request() req,
    @Param("projectId") projectId: string,
    @Query("from") from: string,
    @Query("to") to: string,
  ) {
    return this.shiftsService.getPersonalliggare(req.user, projectId, from, to);
  }

  @Get("personalliggare/:projectId/pdf")
  @Roles(UserRole.SuperAdmin, UserRole.CompanyAdmin, UserRole.ProjectAdmin)
  async getPersonalliggarePdf(
    @Request() req,
    @Param("projectId") projectId: string,
    @Query("from") from: string,
    @Query("to") to: string,
    @Res() res: ExpressResponse,
  ) {
    const pdf = await this.shiftsService.buildPersonalliggarePdf(
      req.user,
      projectId,
      from,
      to,
    );
    res.set({
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename=personalliggare-${from}_${to}.pdf`,
      "Content-Length": pdf.length,
    });
    res.end(pdf);
  }

  // Route control on a «Resa» order (owner 05.12): the driver's phone reports
  // leaving the planned route's corridor / coming back → push + e-mail to the
  // boss.
  @Post("trip-route-event")
  @Roles(
    UserRole.SuperAdmin,
    UserRole.CompanyAdmin,
    UserRole.ProjectAdmin,
    UserRole.Worker,
  )
  tripRouteEvent(@Request() req, @Body() dto: TripRouteEventDto) {
    return this.tripRouteAlerts.report(req.user, dto);
  }

  // Körjournal (business trips) of one worker; a worker gets their own.
  @Get("korjournal")
  @Roles(
    UserRole.SuperAdmin,
    UserRole.CompanyAdmin,
    UserRole.ProjectAdmin,
    UserRole.Worker,
  )
  getKorjournal(
    @Request() req,
    @Query("workerId") workerId: string,
    @Query("from") from: string,
    @Query("to") to: string,
  ) {
    return this.korjournalService.get(req.user, workerId, from, to);
  }

  // Everyone's trips for a period — the admin's Körjournal page (owner 30.12).
  @Get("korjournal-overview")
  @Roles(
    UserRole.SuperAdmin,
    UserRole.CompanyAdmin,
    UserRole.ProjectAdmin,
    UserRole.Worker,
  )
  getKorjournalOverview(
    @Request() req,
    @Query("from") from: string,
    @Query("to") to: string,
  ) {
    return this.korjournalService.overview(req.user, from, to);
  }

  @Get("korjournal/:format")
  @Roles(
    UserRole.SuperAdmin,
    UserRole.CompanyAdmin,
    UserRole.ProjectAdmin,
    UserRole.Worker,
  )
  async getKorjournalFile(
    @Request() req,
    @Param("format") format: string,
    @Query("workerId") workerId: string,
    @Query("from") from: string,
    @Query("to") to: string,
    @Res() res: ExpressResponse,
  ) {
    const isXlsx = format === "xlsx";
    if (!isXlsx && format !== "pdf") {
      res.status(404).end();
      return;
    }
    const { data, file } = isXlsx
      ? await this.korjournalService.xlsx(req.user, workerId, from, to)
      : await this.korjournalService.pdf(req.user, workerId, from, to);
    const name = `korjournal-${(data.workerName || "").replace(/[^\p{L}\p{N}]+/gu, "-")}-${from}_${to}.${format}`;
    res.set({
      "Content-Type": isXlsx
        ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        : "application/pdf",
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
      "Content-Length": file.length,
    });
    res.end(file);
  }

  @Post(":id/pause")
  @Roles(
    UserRole.SuperAdmin,
    UserRole.CompanyAdmin,
    UserRole.ProjectAdmin,
    UserRole.Worker,
  )
  pause(
    @Request() req,
    @Param("id") id: string,
    @Body() dto: PauseShiftDto = {},
  ) {
    return this.shiftsService.pause(req.user, id, dto);
  }

  @Post(":id/resume")
  @Roles(
    UserRole.SuperAdmin,
    UserRole.CompanyAdmin,
    UserRole.ProjectAdmin,
    UserRole.Worker,
  )
  resume(
    @Request() req,
    @Param("id") id: string,
    @Body() dto: ResumeShiftDto = {},
  ) {
    return this.shiftsService.resume(req.user, id, dto);
  }

  @Post(":id/complete")
  @Roles(
    UserRole.SuperAdmin,
    UserRole.CompanyAdmin,
    UserRole.ProjectAdmin,
    UserRole.Worker,
  )
  complete(
    @Request() req,
    @Param("id") id: string,
    @Body() dto: CompleteShiftDto,
  ) {
    return this.shiftsService.complete(req.user, id, dto);
  }

  @Get("last-report")
  @Roles(
    UserRole.SuperAdmin,
    UserRole.CompanyAdmin,
    UserRole.ProjectAdmin,
    UserRole.Worker,
  )
  getLastDayReport(@Request() req) {
    return this.shiftsService.getLastDayReport(req.user);
  }

  @Patch(":id/approval")
  @Roles(UserRole.SuperAdmin, UserRole.CompanyAdmin, UserRole.ProjectAdmin)
  setApproval(
    @Request() req,
    @Param("id") id: string,
    @Body() body: { approved?: boolean },
  ) {
    return this.shiftsService.setShiftApproval(
      req.user,
      id,
      body?.approved !== false,
    );
  }

  // Godkänn / Neka a day's övertid.
  @Patch(":id/overtime")
  @Roles(UserRole.SuperAdmin, UserRole.CompanyAdmin, UserRole.ProjectAdmin)
  decideOvertime(
    @Request() req,
    @Param("id") id: string,
    @Body() dto: OvertimeDecisionDto,
  ) {
    return this.shiftsService.decideOvertime(req.user, id, dto.approved);
  }

  // Godkänn / Neka a day's OB.
  @Patch(":id/ob")
  @Roles(UserRole.SuperAdmin, UserRole.CompanyAdmin, UserRole.ProjectAdmin)
  decideOb(
    @Request() req,
    @Param("id") id: string,
    @Body() dto: OvertimeDecisionDto,
  ) {
    return this.shiftsService.decideOb(req.user, id, dto.approved);
  }

  @Get(":id/ata-options")
  @Roles(
    UserRole.SuperAdmin,
    UserRole.CompanyAdmin,
    UserRole.ProjectAdmin,
    UserRole.Worker,
  )
  getAtaOptions(@Request() req, @Param("id") id: string) {
    return this.shiftsService.getAtaOptionsForShift(req.user, id);
  }

  @Patch(":id/report")
  @Roles(
    UserRole.SuperAdmin,
    UserRole.CompanyAdmin,
    UserRole.ProjectAdmin,
    UserRole.Worker,
  )
  saveDayReport(
    @Request() req,
    @Param("id") id: string,
    @Body() dto: DayReportDto,
  ) {
    return this.shiftsService.saveDayReport(req.user, id, dto);
  }

  @Post(":id/manual-hours")
  @Roles(
    UserRole.SuperAdmin,
    UserRole.CompanyAdmin,
    UserRole.ProjectAdmin,
    UserRole.Worker,
  )
  setManualHours(
    @Request() req,
    @Param("id") id: string,
    @Body() dto: SetManualHoursDto,
  ) {
    return this.shiftsService.setManualHours(req.user, id, dto);
  }

  @Post(":id/photos")
  @Roles(
    UserRole.SuperAdmin,
    UserRole.CompanyAdmin,
    UserRole.ProjectAdmin,
    UserRole.Worker,
  )
  @UseInterceptors(
    FilesInterceptor("photos", 10, { storage: shiftPhotosStorage }),
  )
  uploadPhotos(
    @Request() req,
    @Param("id") id: string,
    @UploadedFiles() files: UploadedPhotoFile[],
    @Body() body: { comment?: string },
  ) {
    const comment = String(body?.comment || "").trim();
    const photos = (files || []).map((file) => ({
      name: file.originalname,
      url: `/uploads/shift-photos/${file.filename}`,
      mimeType: file.mimetype,
      size: file.size,
      uploadedAt: new Date(),
      ...(comment ? { comment } : {}),
    }));

    return this.shiftsService.uploadPhotos(req.user, id, photos);
  }

  // Photos taken with no running shift stay on their own (owner 15.12).
  @Post("photos")
  @Roles(
    UserRole.SuperAdmin,
    UserRole.CompanyAdmin,
    UserRole.ProjectAdmin,
    UserRole.Worker,
  )
  @UseInterceptors(
    FilesInterceptor("photos", 10, { storage: shiftPhotosStorage }),
  )
  uploadLoosePhotos(
    @Request() req,
    @UploadedFiles() files: UploadedPhotoFile[],
    @Body() body: { comment?: string },
  ) {
    const comment = String(body?.comment || "").trim();
    return this.shiftsService.addLoosePhotos(
      req.user,
      (files || []).map((file) => ({
        name: file.originalname,
        url: `/uploads/shift-photos/${file.filename}`,
        mimeType: file.mimetype,
        size: file.size,
        uploadedAt: new Date(),
        ...(comment ? { comment } : {}),
      })),
    );
  }

  @Get("photos/loose")
  @Roles(
    UserRole.SuperAdmin,
    UserRole.CompanyAdmin,
    UserRole.ProjectAdmin,
    UserRole.Worker,
  )
  listLoosePhotos(@Request() req, @Query("workerId") workerId?: string) {
    return this.shiftsService.listLoosePhotos(req.user, workerId);
  }

  @Post("photos/loose/:photoId/assign")
  @Roles(
    UserRole.SuperAdmin,
    UserRole.CompanyAdmin,
    UserRole.ProjectAdmin,
    UserRole.Worker,
  )
  assignLoosePhoto(
    @Request() req,
    @Param("photoId") photoId: string,
    @Body() body: { shiftId?: string },
  ) {
    return this.shiftsService.assignLoosePhoto(
      req.user,
      photoId,
      String(body?.shiftId || ""),
    );
  }

  // A site photo with a comment onto an ÄTA of the shift's order — the chosen
  // one, or a new ÄTA when ataId is empty (owner 09.12).
  @Post(":id/ata-photo")
  @Roles(
    UserRole.SuperAdmin,
    UserRole.CompanyAdmin,
    UserRole.ProjectAdmin,
    UserRole.Worker,
  )
  @UseInterceptors(
    FilesInterceptor("photos", 10, { storage: shiftPhotosStorage }),
  )
  addAtaPhoto(
    @Request() req,
    @Param("id") id: string,
    @UploadedFiles() files: UploadedPhotoFile[],
    @Body() body: { ataId?: string; comment?: string },
  ) {
    const urls = (files || []).map(
      (file) => `/uploads/shift-photos/${file.filename}`,
    );
    return this.shiftsService.addAtaPhoto(
      req.user,
      id,
      urls,
      String(body?.comment || "").trim(),
      body?.ataId ? String(body.ataId) : null,
    );
  }

  @Get("current")
  @Roles(
    UserRole.SuperAdmin,
    UserRole.CompanyAdmin,
    UserRole.ProjectAdmin,
    UserRole.Worker,
  )
  getCurrent(@Request() req, @Query("projectId") projectId?: string) {
    return this.shiftsService.getCurrent(req.user, projectId);
  }

  // Photo count per order for the Order list (owner 28.12).
  @Get("photo-counts")
  @Roles(
    UserRole.SuperAdmin,
    UserRole.CompanyAdmin,
    UserRole.ProjectAdmin,
    UserRole.Worker,
  )
  getPhotoCounts(@Request() req, @Query("by") by?: string) {
    return this.shiftsService.getPhotoCounts(
      req.user,
      by === "worker" ? "workerId" : "projectId",
    );
  }

  @Get("months")
  @Roles(
    UserRole.SuperAdmin,
    UserRole.CompanyAdmin,
    UserRole.ProjectAdmin,
    UserRole.Worker,
  )
  getMonths(@Request() req, @Query() query: ListShiftsDto) {
    return this.shiftsService.getMonths(req.user, query);
  }

  // Days whose övertid waits for a manager — the admin's approvals queue.
  @Get("overtime/pending")
  @Roles(UserRole.SuperAdmin, UserRole.CompanyAdmin, UserRole.ProjectAdmin)
  getPendingOvertime(@Request() req) {
    return this.shiftsService.getPendingOvertime(req.user);
  }

  // Days whose OB waits for a manager — the admin's approvals queue.
  @Get("ob/pending")
  @Roles(UserRole.SuperAdmin, UserRole.CompanyAdmin, UserRole.ProjectAdmin)
  getPendingOb(@Request() req) {
    return this.shiftsService.getPendingOb(req.user);
  }

  @Get("history")
  @Roles(
    UserRole.SuperAdmin,
    UserRole.CompanyAdmin,
    UserRole.ProjectAdmin,
    UserRole.Worker,
  )
  getHistory(@Request() req, @Query() query: ListShiftsDto) {
    return this.shiftsService.getHistory(req.user, query);
  }

  @Get("list")
  @Roles(
    UserRole.SuperAdmin,
    UserRole.CompanyAdmin,
    UserRole.ProjectAdmin,
    UserRole.Subcontractor,
    UserRole.Worker,
  )
  list(@Request() req, @Query() query: ListShiftsDto) {
    return this.shiftsService.list(req.user, query);
  }

  @Get("export")
  @Roles(
    UserRole.SuperAdmin,
    UserRole.CompanyAdmin,
    UserRole.ProjectAdmin,
    UserRole.Worker,
  )
  async export(
    @Request() req,
    @Query() query: ExportShiftsDto,
    @Res({ passthrough: true }) res: ExpressResponse,
  ) {
    const report = await this.shiftsService.export(req.user, query);
    res.setHeader("Content-Type", report.mimeType);
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${report.fileName}"`,
    );

    return new StreamableFile(report.buffer);
  }

  @Get(":id/timeline")
  @Roles(
    UserRole.SuperAdmin,
    UserRole.CompanyAdmin,
    UserRole.ProjectAdmin,
    UserRole.Worker,
  )
  getTimeline(@Request() req, @Param("id") id: string) {
    return this.shiftsService.getShiftTimeline(req.user, id);
  }

  @Get(":id")
  @Roles(
    UserRole.SuperAdmin,
    UserRole.CompanyAdmin,
    UserRole.ProjectAdmin,
    UserRole.Worker,
  )
  findOne(@Request() req, @Param("id") id: string) {
    return this.shiftsService.findOneAccessible(req.user, id);
  }
}
