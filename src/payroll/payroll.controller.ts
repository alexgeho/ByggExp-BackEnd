import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Put,
  Request,
  Res,
  UseGuards,
} from "@nestjs/common";
import { AuthGuard } from "@nestjs/passport";
import type { Response } from "express";
import { Roles } from "../common/decorators/roles.decorator";
import { RolesGuard } from "../common/guards/roles.guard";
import { UserRole } from "../users/schemas/user.schema";
import {
  CreatePayrollRunDto,
  LonebeskedDto,
  LonebeskedPreviewDto,
  ManualPayrollRunDto,
} from "./dto/create-payroll-run.dto";
import { LoneartDto } from "./dto/loneart.dto";
import { LoneartService } from "./loneart.service";
import { PayrollStatus } from "./schemas/payroll-run.schema";
import { PayrollService } from "./payroll.service";

@Controller("payroll")
@UseGuards(AuthGuard("jwt"), RolesGuard)
@Roles(UserRole.SuperAdmin, UserRole.CompanyAdmin)
export class PayrollController {
  constructor(
    private readonly payrollService: PayrollService,
    private readonly loneartService: LoneartService,
  ) {}

  // ---- Lönearter (Lön → Inställningar), declared before ":id" routes.
  @Get("lonearter")
  lonearter(@Request() req) {
    return this.loneartService.list(companyOf(req));
  }

  @Get("skv-rates")
  skvRates() {
    return this.loneartService.skvRates();
  }

  @Post("lonearter")
  createLoneart(@Request() req, @Body() dto: LoneartDto) {
    return this.loneartService.create(companyOf(req), dto);
  }

  @Put("lonearter/:code")
  updateLoneart(
    @Request() req,
    @Param("code") code: string,
    @Body() dto: LoneartDto,
  ) {
    return this.loneartService.update(companyOf(req), code, dto);
  }

  // Built-in → back to default; own → deleted.
  @Delete("lonearter/:code")
  resetLoneart(@Request() req, @Param("code") code: string) {
    return this.loneartService.reset(companyOf(req), code);
  }

  // Lönebesked figures for rows, without saving (live summary).
  @Post("lonebesked/preview")
  previewLonebesked(@Request() req, @Body() dto: LonebeskedPreviewDto) {
    return this.payrollService.previewLonebesked(dto, req.user);
  }

  @Get()
  findAll(@Request() req) {
    return this.payrollService.findAll(req.user);
  }

  @Post()
  create(@Request() req, @Body() dto: CreatePayrollRunDto) {
    return this.payrollService.create(dto, req.user);
  }

  // Manual run: hours / månadslön / other rows entered per worker.
  @Post("manual")
  createManual(@Request() req, @Body() dto: ManualPayrollRunDto) {
    return this.payrollService.createManual(dto, req.user);
  }

  @Put(":id/manual")
  updateManual(
    @Request() req,
    @Param("id") id: string,
    @Body() dto: ManualPayrollRunDto,
  ) {
    return this.payrollService.updateManual(id, dto, req.user);
  }

  // AGI for a month the pay went out (YYYYMM): summary + blocking problems.
  @Get("agi/:period")
  async agi(@Request() req, @Param("period") period: string) {
    const { summary, problems } = await this.payrollService.agi(
      period,
      req.user,
    );
    return { ...summary, problems };
  }

  @Get("agi/:period/xml")
  async agiXml(
    @Request() req,
    @Param("period") period: string,
    @Res() res: Response,
  ) {
    const xml = await this.payrollService.agiXml(period, req.user);
    res.set({
      "Content-Type": "application/xml; charset=utf-8",
      "Content-Disposition": `attachment; filename=agi-${period}.xml`,
    });
    res.end(xml);
  }

  @Get(":id")
  findOne(@Request() req, @Param("id") id: string) {
    return this.payrollService.findOne(id, req.user);
  }

  @Get(":id/payslip/:userId")
  async payslip(
    @Request() req,
    @Param("id") id: string,
    @Param("userId") userId: string,
    @Res() res: Response,
  ) {
    const pdf = await this.payrollService.buildPayslipPdf(id, userId, req.user);
    res.set({
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename=lonespec-${userId}.pdf`,
      "Content-Length": pdf.length,
    });
    res.end(pdf);
  }

  // One worker's lönebesked in a draft run: replace its rows.
  @Put(":id/lines/:userId")
  updateLonebesked(
    @Request() req,
    @Param("id") id: string,
    @Param("userId") userId: string,
    @Body() dto: LonebeskedDto,
  ) {
    return this.payrollService.updateLonebesked(id, userId, dto, req.user);
  }

  @Delete(":id/lines/:userId")
  removeLonebesked(
    @Request() req,
    @Param("id") id: string,
    @Param("userId") userId: string,
  ) {
    return this.payrollService.removeLonebesked(id, userId, req.user);
  }

  @Patch(":id/lines/:userId/status")
  setLonebeskedStatus(
    @Request() req,
    @Param("id") id: string,
    @Param("userId") userId: string,
    @Body() body: { status: "draft" | "ready" },
  ) {
    if (!["draft", "ready"].includes(body?.status)) {
      throw new BadRequestException("Invalid status");
    }
    return this.payrollService.setLonebeskedStatus(
      id,
      userId,
      body.status,
      req.user,
    );
  }

  @Patch(":id/status")
  setStatus(
    @Request() req,
    @Param("id") id: string,
    @Body() body: { status: PayrollStatus },
  ) {
    if (!Object.values(PayrollStatus).includes(body?.status)) {
      throw new BadRequestException("Invalid status");
    }
    return this.payrollService.setStatus(id, req.user, body.status);
  }

  // Approved → draft (explicit; status PATCH never goes back to draft).
  @Post(":id/reopen")
  reopen(@Request() req, @Param("id") id: string) {
    return this.payrollService.reopen(id, req.user);
  }

  @Delete(":id")
  remove(@Request() req, @Param("id") id: string) {
    return this.payrollService.remove(id, req.user);
  }
}

function companyOf(req: { user?: { companyId?: string | null } }): string {
  const id = req.user?.companyId;
  if (!id)
    throw new BadRequestException("Your account is not attached to a company");
  return String(id);
}
