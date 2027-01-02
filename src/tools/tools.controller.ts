import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Put,
  Request,
  UploadedFiles,
  UseGuards,
  UseInterceptors,
} from "@nestjs/common";
import { AuthGuard } from "@nestjs/passport";
import { FileFieldsInterceptor } from "@nestjs/platform-express";
import { diskStorage } from "multer";
import { extname } from "path";
import { Roles } from "../common/decorators/roles.decorator";
import { RolesGuard } from "../common/guards/roles.guard";
import { UserRole } from "../users/schemas/user.schema";
import { CreateToolDto } from "./dto/create-tool.dto";
import { UpdateToolDto } from "./dto/update-tool.dto";
import { HandoffToolDto, InspectToolDto } from "./dto/tool-action.dto";
import {
  AttachToolsToProjectDto,
  AttachToolsToWorkerDto,
} from "./dto/attach-tools.dto";
import { ToolsService } from "./tools.service";

const toolPhotoStorage = diskStorage({
  destination: "./uploads/tool-photos",
  filename: (_req, file, callback) => {
    const safeBaseName =
      file.originalname
        .replace(extname(file.originalname), "")
        .replace(/[^a-zA-Z0-9-_]/g, "_")
        .slice(0, 80) || "tool";

    callback(
      null,
      `${Date.now()}-${safeBaseName}${extname(file.originalname)}`,
    );
  },
});

type UploadedPhotoFile = {
  filename: string;
};

const MAX_TOOL_PHOTOS = 20;

const toolPhotoUploadInterceptor = FileFieldsInterceptor(
  [
    { name: "photos", maxCount: MAX_TOOL_PHOTOS },
    { name: "photo", maxCount: 1 },
  ],
  { storage: toolPhotoStorage },
);

const mapUploadedPhotos = (files: UploadedPhotoFile[] = []) =>
  files.map((file) => `/uploads/tool-photos/${file.filename}`);

const collectUploadedPhotos = (files?: {
  photos?: UploadedPhotoFile[];
  photo?: UploadedPhotoFile[];
}) => [...(files?.photos ?? []), ...(files?.photo ?? [])];

const normalizeToolPhotoPayload = (
  dto: { photoUrl?: string; photoUrls?: string[] },
  files: UploadedPhotoFile[] = [],
) => {
  const uploadedUrls = mapUploadedPhotos(files);
  const existingUrls = Array.isArray(dto.photoUrls)
    ? dto.photoUrls.filter(Boolean)
    : [];
  const legacyUrl =
    dto.photoUrl && !existingUrls.includes(dto.photoUrl) ? [dto.photoUrl] : [];
  const photoUrls = [...existingUrls, ...legacyUrl, ...uploadedUrls];

  dto.photoUrls = photoUrls;
  dto.photoUrl = photoUrls[0] || "";
};

@Controller("tools")
@UseGuards(AuthGuard("jwt"), RolesGuard)
export class ToolsController {
  constructor(private readonly toolsService: ToolsService) {}

  @Get()
  @Roles(
    UserRole.SuperAdmin,
    UserRole.CompanyAdmin,
    UserRole.ProjectAdmin,
    UserRole.Worker,
  )
  findAllAccessible(@Request() req) {
    return this.toolsService.findAccessible(req.user);
  }

  // The company's whole tool register — what the "attach tools to project"
  // picker offers. A worker's own list (GET /tools) holds only the tools of
  // their projects, so they had nothing to attach.
  @Get("register")
  @Roles(
    UserRole.SuperAdmin,
    UserRole.CompanyAdmin,
    UserRole.ProjectAdmin,
    UserRole.Worker,
  )
  findCompanyRegister(@Request() req) {
    return this.toolsService.findCompanyRegister(req.user);
  }

  @Post("attach-to-worker")
  @Roles(UserRole.SuperAdmin, UserRole.CompanyAdmin, UserRole.ProjectAdmin)
  async attachToWorker(@Body() dto: AttachToolsToWorkerDto, @Request() req) {
    await this.toolsService.assertToolsInCompany(dto.toolIds, req.user);
    return this.toolsService.attachToWorker(dto.workerId, dto.toolIds, req.user.companyId);
  }

  @Put("worker/:workerId/assignments")
  @Roles(UserRole.SuperAdmin, UserRole.CompanyAdmin, UserRole.ProjectAdmin)
  async replaceWorkerAssignments(
    @Param("workerId") workerId: string,
    @Body() dto: AttachToolsToWorkerDto,
    @Request() req,
  ) {
    await this.toolsService.assertToolsInCompany(dto.toolIds, req.user);
    return this.toolsService.replaceWorkerAssignments(workerId, dto.toolIds, req.user.companyId);
  }

  // A worker may attach tools to a project they work on (not any project).
  @Post("attach-to-project")
  @Roles(
    UserRole.SuperAdmin,
    UserRole.CompanyAdmin,
    UserRole.ProjectAdmin,
    UserRole.Worker,
  )
  async attachToProject(@Body() dto: AttachToolsToProjectDto, @Request() req) {
    await this.toolsService.assertToolsInCompany(dto.toolIds, req.user);
    await this.toolsService.assertWorkerOnProject(dto.projectId, req.user);
    return this.toolsService.attachToProject(dto.projectId, dto.toolIds, req.user.companyId);
  }

  @Post()
  @Roles(UserRole.SuperAdmin, UserRole.CompanyAdmin, UserRole.ProjectAdmin)
  @UseInterceptors(toolPhotoUploadInterceptor)
  create(
    @Request() req,
    @Body() createToolDto: CreateToolDto,
    @UploadedFiles()
    files?: { photos?: UploadedPhotoFile[]; photo?: UploadedPhotoFile[] },
  ) {
    normalizeToolPhotoPayload(createToolDto, collectUploadedPhotos(files));

    return this.toolsService.create(createToolDto, req.user);
  }

  // ---- QR + hand-off + inspection (static/specific routes before :id) ----

  @Get("scan/:qrId")
  @Roles(
    UserRole.SuperAdmin,
    UserRole.CompanyAdmin,
    UserRole.ProjectAdmin,
    UserRole.Worker,
  )
  scan(@Param("qrId") qrId: string, @Request() req) {
    return this.toolsService.findByQr(qrId, req.user);
  }

  @Post(":id/handoff")
  @Roles(
    UserRole.SuperAdmin,
    UserRole.CompanyAdmin,
    UserRole.ProjectAdmin,
    UserRole.Worker,
  )
  handoff(
    @Param("id") id: string,
    @Body() dto: HandoffToolDto,
    @Request() req,
  ) {
    return this.toolsService.handoff(id, dto, req.user);
  }

  @Post(":id/inspection")
  @Roles(UserRole.SuperAdmin, UserRole.CompanyAdmin, UserRole.ProjectAdmin)
  inspect(
    @Param("id") id: string,
    @Body() dto: InspectToolDto,
    @Request() req,
  ) {
    return this.toolsService.inspect(id, dto, req.user);
  }

  @Post(":id/qr")
  @Roles(UserRole.SuperAdmin, UserRole.CompanyAdmin, UserRole.ProjectAdmin)
  ensureQr(@Param("id") id: string, @Request() req) {
    return this.toolsService.ensureQr(id, req.user);
  }

  @Get(":id/history")
  @Roles(
    UserRole.SuperAdmin,
    UserRole.CompanyAdmin,
    UserRole.ProjectAdmin,
    UserRole.Worker,
  )
  history(@Param("id") id: string, @Request() req) {
    return this.toolsService.history(id, req.user);
  }

  @Put(":id")
  @Roles(UserRole.SuperAdmin, UserRole.CompanyAdmin, UserRole.ProjectAdmin)
  @UseInterceptors(toolPhotoUploadInterceptor)
  async update(
    @Param("id") id: string,
    @Body() updateToolDto: UpdateToolDto,
    @Request() req,
    @UploadedFiles()
    files?: { photos?: UploadedPhotoFile[]; photo?: UploadedPhotoFile[] },
  ) {
    await this.toolsService.assertToolAccessById(id, req.user);

    // Non-superadmin can never move a tool to another company.
    if (req.user.role !== UserRole.SuperAdmin) {
      delete (updateToolDto as { companyId?: string }).companyId;
    }

    const uploadedFiles = collectUploadedPhotos(files);
    const photoFieldsTouched =
      updateToolDto.photoUrl !== undefined ||
      updateToolDto.photoUrls !== undefined ||
      uploadedFiles.length > 0;

    if (photoFieldsTouched) {
      normalizeToolPhotoPayload(updateToolDto, uploadedFiles);
    }

    const user = (req as { user: Parameters<ToolsService["update"]>[2] }).user;
    return this.toolsService.update(id, updateToolDto, user);
  }

  @Delete(":id")
  @Roles(UserRole.SuperAdmin, UserRole.CompanyAdmin, UserRole.ProjectAdmin)
  async remove(@Param("id") id: string, @Request() req) {
    await this.toolsService.assertToolAccessById(id, req.user);
    return this.toolsService.remove(id);
  }

  @Get(":id")
  @Roles(
    UserRole.SuperAdmin,
    UserRole.CompanyAdmin,
    UserRole.ProjectAdmin,
    UserRole.Worker,
  )
  findOne(@Param("id") id: string, @Request() req) {
    return this.toolsService.assertToolAccessById(id, req.user);
  }
}
