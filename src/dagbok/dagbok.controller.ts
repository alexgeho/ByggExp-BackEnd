import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Put,
  Query,
  Request,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from "@nestjs/common";
import { AuthGuard } from "@nestjs/passport";
import type { Response } from "express";
import { FileInterceptor } from "@nestjs/platform-express";
import { diskStorage } from "multer";
import { extname } from "path";
import * as fs from "fs";
import { Roles } from "../common/decorators/roles.decorator";
import { RolesGuard } from "../common/guards/roles.guard";
import { UserRole } from "../users/schemas/user.schema";
import { CreateDagbokDto } from "./dto/create-dagbok.dto";
import { UpdateDagbokDto } from "./dto/update-dagbok.dto";
import { DagbokService } from "./dagbok.service";

const photoStorage = diskStorage({
  destination: (_req, _file, cb) => {
    const dir = "./uploads/dagbok";
    fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (_req, file, cb) => {
    const base =
      (file.originalname || "dagbok")
        .replace(/\.[^.]+$/, "")
        .replace(/[^a-zA-Z0-9-_]/g, "-")
        .slice(0, 60) || "dagbok";
    cb(null, `${base}-${Date.now()}${extname(file.originalname) || ".jpg"}`);
  },
});

export function sendPdf(
  res: Response,
  file: Buffer,
  projectName: string,
  from: string,
  to: string,
) {
  const slug =
    (projectName || "projekt").replace(/[^\p{L}\p{N}]+/gu, "-").slice(0, 60) ||
    "projekt";
  const period =
    from && to ? (from === to ? `-${from}` : `-${from}_${to}`) : "";
  const name = `byggdagbok-${slug}${period}.pdf`;
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader(
    "Content-Disposition",
    `attachment; filename="${name.replace(/[^\x20-\x7e]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(name)}`,
  );
  res.send(file);
}

@Controller("dagbok")
@UseGuards(AuthGuard("jwt"), RolesGuard)
@Roles(
  UserRole.SuperAdmin,
  UserRole.CompanyAdmin,
  UserRole.ProjectAdmin,
  UserRole.Worker,
)
export class DagbokController {
  constructor(private readonly service: DagbokService) {}

  @Get()
  findAll(@Request() req, @Query("projectId") projectId?: string) {
    return this.service.findAll(req.user, projectId);
  }

  // Suggested weather (project address) and crew (shifts) for a day.
  @Get("prefill")
  prefill(
    @Request() req,
    @Query("projectId") projectId: string,
    @Query("date") date: string,
  ) {
    return this.service.prefill(req.user, projectId, date);
  }

  // Diary PDF for a project, optionally a period (from/to = YYYY-MM-DD).
  @Get("pdf")
  async pdf(
    @Request() req,
    @Res() res: Response,
    @Query("projectId") projectId: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    if (!projectId) throw new BadRequestException("projectId required");
    const { data, file } = await this.service.pdf(
      req.user,
      projectId,
      from,
      to,
    );
    sendPdf(res, file, data.projectName, data.from, data.to);
  }

  // Read-only link for the client (beställare).
  @Get("share")
  getShare(@Request() req, @Query("projectId") projectId: string) {
    return this.service.getShare(req.user, projectId);
  }

  @Post("share")
  createShare(@Request() req, @Body() body: { projectId?: string }) {
    if (!body?.projectId) throw new BadRequestException("projectId required");
    return this.service.createShare(req.user, body.projectId);
  }

  @Delete("share")
  removeShare(@Request() req, @Query("projectId") projectId: string) {
    return this.service.removeShare(req.user, projectId);
  }

  @Post()
  create(@Request() req, @Body() dto: CreateDagbokDto) {
    return this.service.create(dto, req.user);
  }

  @Get(":id")
  findOne(@Request() req, @Param("id") id: string) {
    return this.service.findOne(id, req.user);
  }

  @Put(":id")
  update(
    @Request() req,
    @Param("id") id: string,
    @Body() dto: UpdateDagbokDto,
  ) {
    return this.service.update(id, dto, req.user);
  }

  @Post(":id/sign")
  sign(@Request() req, @Param("id") id: string) {
    return this.service.sign(id, req.user);
  }

  @Delete(":id/sign")
  unsign(@Request() req, @Param("id") id: string) {
    return this.service.unsign(id, req.user);
  }

  @Post(":id/photo")
  @UseInterceptors(
    FileInterceptor("file", {
      storage: photoStorage,
      limits: { fileSize: 15 * 1024 * 1024 },
    }),
  )
  async uploadPhoto(
    @Request() req,
    @Param("id") id: string,
    @UploadedFile() file: { filename: string } | undefined,
  ) {
    if (!file) {
      throw new BadRequestException("No file uploaded");
    }
    return this.service.addPhoto(
      id,
      req.user,
      `/uploads/dagbok/${file.filename}`,
    );
  }

  @Delete(":id")
  remove(@Request() req, @Param("id") id: string) {
    return this.service.remove(id, req.user);
  }
}
