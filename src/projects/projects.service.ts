import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { Cron, CronExpression } from "@nestjs/schedule";
import { cronsDisabled } from "../common/cron.util";
import { InjectModel } from "@nestjs/mongoose";
import {
  PaymentPlan,
  PaymentPlanDocument,
  PaymentPlanRowStatus,
} from "../payment-plans/schemas/payment-plan.schema";
import { Model } from "mongoose";
import { Project, ProjectDocument } from "./schemas/project.schema";
import { Client, ClientDocument } from "../clients/schemas/client.schema";
import { Task, TaskDocument } from "../tasks/schemas/task.schema";
import { CreateProjectDto } from "./dto/create-project.dto";
import { computeTripRoute } from "./trip-route";
import { UsersService } from "../users/users.service";
import { CompanyService } from "../company/company.service";
import { User, UserRole } from "../users/schemas/user.schema";
import {
  getGoogleMapsApiKey,
  reverseGeocodeWithGoogle,
  autocompleteAddressesWithGoogle,
  searchAddressesWithGoogle,
} from "./google-geocoder";

type ProjectAuthUser = {
  userId?: string;
  role?: UserRole;
  companyId?: string | null;
};

@Injectable()
export class ProjectsService {
  private readonly logger = new Logger(ProjectsService.name);
  private isReconcilingStatuses = false;

  private readonly geocoderHeaders = {
    Accept: "application/json",
    "Accept-Language": "en",
    "User-Agent":
      process.env.GEOCODER_USER_AGENT || "ByggExp/1.0 (server geocoding proxy)",
  };

  constructor(
    @InjectModel(Project.name) private projectModel: Model<ProjectDocument>,
    @InjectModel(Client.name) private clientModel: Model<ClientDocument>,
    @InjectModel(Task.name) private taskModel: Model<TaskDocument>,
    @InjectModel(PaymentPlan.name)
    private paymentPlanModel: Model<PaymentPlanDocument>,
    private usersService: UsersService,
    private companyService: CompanyService,
  ) {}

  // Resolves an optional clientId against the project's own
  // company. Returns null when unset, or throws if the client is missing or
  // belongs to a different company (prevents cross-tenant references).
  private async resolveClientId(
    clientId: string | null | undefined,
    companyId: string,
  ): Promise<string | null> {
    if (!clientId) {
      return null;
    }

    const client = await this.clientModel.findById(clientId).exec();
    if (!client || String(client.companyId) !== String(companyId)) {
      throw new BadRequestException(
        "Selected client does not belong to this company",
      );
    }

    return String(clientId);
  }

  private getEntityId(value: unknown): string {
    if (!value) {
      return "";
    }

    if (typeof value === "string") {
      return value;
    }

    const entity = value as { _id?: unknown; id?: unknown };
    return String(entity._id ?? entity.id ?? "");
  }

  private pickUserIdByRole(users: User[], roles: UserRole[]): string {
    for (const role of roles) {
      const match = users.find((user) => user.role === role);
      const matchId = this.getEntityId(match);
      if (matchId) {
        return matchId;
      }
    }

    return "";
  }

  // ---- Tenant / project-scope access control ----
  // Mirrors the pattern used by invoices/shifts: companyId is derived from the
  // authenticated user, and every by-id access is checked against it.

  private resolveCompanyId(
    _companyId: string | undefined | null,
    user: ProjectAuthUser,
  ): string {
    // Every actor (superadmin included) is scoped to its own company.
    if (!user.companyId) {
      throw new ForbiddenException("Your account is not attached to a company");
    }
    return String(user.companyId);
  }

  private isProjectMember(project: Project, userId?: string): boolean {
    if (!userId) {
      return false;
    }
    const uid = String(userId);
    const inList = (list?: unknown) =>
      Array.isArray(list) && list.some((m) => this.getEntityId(m) === uid);
    return (
      this.getEntityId(project.ownerId) === uid ||
      this.getEntityId(project.projectManagerId) === uid ||
      inList(project.projectAdmins) ||
      inList(project.workers)
    );
  }

  private assertCanAccessProject(
    project: Project,
    user: ProjectAuthUser,
  ): void {
    if (
      !user.companyId ||
      String(project.companyId) !== String(user.companyId)
    ) {
      throw new ForbiddenException("You do not have access to this project");
    }
    // ProjectAdmin / Worker are further limited to projects they belong to.
    if (
      (user.role === UserRole.ProjectAdmin || user.role === UserRole.Worker) &&
      !this.isProjectMember(project, user.userId)
    ) {
      throw new ForbiddenException("You do not have access to this project");
    }
  }

  // Who may DELETE a project. Company-level admins may remove any project in
  // their company; a ProjectAdmin may only remove projects they lead — i.e.
  // the ones they created (create() stamps them as projectManagerId) or own.
  // Workers may never delete.
  assertCanDeleteProject(project: Project, user: ProjectAuthUser): void {
    if (
      user.role === UserRole.SuperAdmin ||
      user.role === UserRole.CompanyAdmin
    ) {
      return;
    }
    if (user.role === UserRole.ProjectAdmin) {
      const uid = String(user.userId || "");
      const leadsProject =
        this.getEntityId(project.ownerId) === uid ||
        this.getEntityId(project.projectManagerId) === uid;
      if (leadsProject) {
        return;
      }
    }
    throw new ForbiddenException("You can only delete projects you created");
  }

  async assertProjectAccessById(
    id: string,
    user: ProjectAuthUser,
  ): Promise<ProjectDocument> {
    const project = await this.projectModel.findById(id).exec();
    if (!project) {
      throw new NotFoundException(`Project with ID "${id}" not found`);
    }
    this.assertCanAccessProject(project, user);
    return project;
  }

  private async fetchGeocoderJson(
    pathname: string,
    params: Record<string, string>,
  ): Promise<unknown> {
    const searchParams = new URLSearchParams(params);
    const response = await fetch(
      `https://nominatim.openstreetmap.org${pathname}?${searchParams.toString()}`,
      {
        headers: this.geocoderHeaders,
      },
    );

    if (!response.ok) {
      throw new InternalServerErrorException(
        `Geocoder request failed with status ${response.status}`,
      );
    }

    return response.json();
  }

  private formatNominatimAddressLabel(match: {
    display_name?: string;
    address?: {
      house_number?: string;
      road?: string;
      street?: string;
      pedestrian?: string;
      footway?: string;
      city?: string;
      town?: string;
      village?: string;
      municipality?: string;
      suburb?: string;
      postcode?: string;
      country?: string;
    };
  }): string {
    const address = match.address;
    if (!address) {
      return match.display_name?.trim() || "";
    }

    const houseNumber = address.house_number?.trim();
    const road = (
      address.road ||
      address.street ||
      address.pedestrian ||
      address.footway
    )?.trim();

    let streetLine = "";
    if (road && houseNumber) {
      streetLine = `${road} ${houseNumber}`;
    } else if (road) {
      streetLine = road;
    } else if (houseNumber) {
      streetLine = houseNumber;
    }

    const locality =
      address.city ||
      address.town ||
      address.village ||
      address.municipality ||
      address.suburb;

    const parts = [
      streetLine,
      locality,
      address.postcode,
      address.country,
    ].filter(Boolean);

    if (parts.length) {
      return parts.join(", ");
    }

    return match.display_name?.trim() || "";
  }

  // Coerce a project date to a real Date or null. Empty strings, unparseable
  // values and the Unix-epoch fallback (a zeroed/missing date often lands on
  // 1970-01-01) all become null, so the DB never stores "Invalid Date" garbage
  // and the app never has to render "1/1/1970".
  private cleanProjectDate(value: unknown): Date | null {
    if (value === undefined || value === null || value === "") {
      return null;
    }
    const date = new Date(value as string | number | Date);
    if (Number.isNaN(date.getTime()) || date.getUTCFullYear() <= 1970) {
      return null;
    }
    return date;
  }

  private async resolveCreatePayload(
    createProjectDto: CreateProjectDto,
    currentUser?: {
      userId?: string;
      role?: UserRole;
      companyId?: string | null;
    },
  ): Promise<CreateProjectDto> {
    // Every actor (superadmin included) creates projects only in its own
    // company; any companyId/clientCompanyId in the body is ignored (anti-tamper).
    const companyId: string = currentUser?.companyId || "";

    if (!companyId) {
      throw new BadRequestException(
        "No company available for project creation",
      );
    }

    const company = await this.companyService.findOne(companyId);
    let candidateUsers = await this.usersService.findAllByCompany(companyId);

    if (!candidateUsers.length) {
      candidateUsers = await this.usersService.findAll();
    }

    const currentUserId = currentUser?.userId || "";
    const currentCompanyUserId = candidateUsers.find(
      (user) => this.getEntityId(user) === currentUserId,
    )
      ? currentUserId
      : "";

    const primaryCompanyAdminId =
      (Array.isArray(company.companyAdmins)
        ? company.companyAdmins.find(Boolean)
        : "") || this.pickUserIdByRole(candidateUsers, [UserRole.CompanyAdmin]);

    const fallbackOwnerId =
      primaryCompanyAdminId ||
      currentCompanyUserId ||
      this.pickUserIdByRole(candidateUsers, [UserRole.ProjectAdmin]) ||
      this.getEntityId(candidateUsers[0]);

    const fallbackProjectManagerId =
      this.pickUserIdByRole(candidateUsers, [UserRole.ProjectAdmin]) ||
      primaryCompanyAdminId ||
      currentCompanyUserId ||
      fallbackOwnerId ||
      this.getEntityId(candidateUsers[0]);

    const ownerId = createProjectDto.ownerId || fallbackOwnerId;
    const projectManagerId =
      createProjectDto.projectManagerId || fallbackProjectManagerId;

    if (!ownerId || !projectManagerId) {
      throw new BadRequestException(
        "No suitable users available to assign project ownership",
      );
    }

    const clientId = await this.resolveClientId(
      createProjectDto.clientId,
      companyId,
    );

    return {
      ...createProjectDto,
      companyId,
      clientId,
      ownerId,
      projectManagerId,
      beginningDate:
        this.cleanProjectDate(createProjectDto.beginningDate) ?? undefined,
      endDate: this.cleanProjectDate(createProjectDto.endDate) ?? undefined,
    };
  }

  async create(
    createProjectDto: CreateProjectDto,
    currentUser?: {
      userId?: string;
      role?: UserRole;
      companyId?: string | null;
    },
  ): Promise<Project> {
    const resolvedProjectDto = await this.resolveCreatePayload(
      createProjectDto,
      currentUser,
    );
    if (resolvedProjectDto.parentProjectId) {
      const parent = await this.projectModel
        .findOne({
          _id: resolvedProjectDto.parentProjectId,
          companyId: resolvedProjectDto.companyId,
        })
        .select("_id")
        .lean();
      if (!parent) {
        throw new BadRequestException("Parent order not found");
      }
    }
    const tripRoute = await this.tripRouteFor(createProjectDto, {
      orderType: resolvedProjectDto.orderType,
      locationLatitude: resolvedProjectDto.locationLatitude,
      locationLongitude: resolvedProjectDto.locationLongitude,
    });
    const createdProject = new this.projectModel({
      ...this.withoutTripFields(resolvedProjectDto),
      ...(tripRoute ? { tripRoute } : {}),
      // A stage remembers its first planned end (baseline for delays).
      ...(resolvedProjectDto.parentProjectId && resolvedProjectDto.endDate
        ? { plannedEndDate: resolvedProjectDto.endDate }
        : {}),
    });
    const project = await createdProject.save();

    await this.companyService.addProject(
      resolvedProjectDto.companyId!,
      project._id.toString(),
    );
    await this.usersService.addUserToProject(
      resolvedProjectDto.projectManagerId!,
      project._id.toString(),
    );

    if (resolvedProjectDto.projectAdmins) {
      for (const adminId of resolvedProjectDto.projectAdmins) {
        await this.usersService.addUserToProject(
          adminId,
          project._id.toString(),
        );
      }
    }

    // Workers on the create payload need the same reverse link (user.projectIds)
    // as admins — otherwise they're stored in project.workers but never show on
    // the team (findAllByProject queries by user.projectIds) and can't see the
    // project in the app. Mirrors what addWorkers/update do.
    if (resolvedProjectDto.workers) {
      for (const workerId of resolvedProjectDto.workers) {
        await this.usersService.addUserToProject(
          workerId,
          project._id.toString(),
        );
      }
    }

    if (resolvedProjectDto.parentProjectId) {
      await this.syncStageMoney(String(resolvedProjectDto.parentProjectId));
    }

    return project;
  }

  // A stage's budget is the money of the whole order (owner 09.12): the order's
  // budget is the sum of its stages, and every stage with a budget is a row of
  // the order's payment plan (amount = budget, due at the stage end). Rows
  // already invoiced are left as billed; planned rows of removed stages go.
  async syncStageMoney(parentId?: string | null): Promise<void> {
    if (!parentId) return;
    const parent = await this.projectModel
      .findById(parentId)
      .select("_id companyId")
      .lean();
    if (!parent) return;
    const stages = await this.projectModel
      .find({ parentProjectId: String(parentId) })
      .select("_id name budget endDate")
      .lean();
    const total = stages.reduce((sum, st) => sum + (Number(st.budget) || 0), 0);
    await this.projectModel.updateOne({ _id: parentId }, { budget: total });

    const day = (d?: Date | string | null) =>
      d
        ? new Date(new Date(d).getTime() + 12 * 3600 * 1000)
            .toISOString()
            .slice(0, 10)
        : "";
    const ids = new Set(stages.map((st) => String(st._id)));
    let plan = await this.paymentPlanModel
      .findOne({ projectId: String(parentId) })
      .sort({ createdAt: -1 })
      .exec();
    const withBudget = stages.filter((st) => (Number(st.budget) || 0) > 0);
    if (!plan) {
      if (!withBudget.length) return;
      plan = new this.paymentPlanModel({
        companyId: String(parent.companyId),
        projectId: String(parentId),
        contractAmount: total,
        rows: [],
      });
    }
    const rows = (plan.rows || []).filter(
      (r) =>
        !r.subProjectId ||
        ids.has(String(r.subProjectId)) ||
        r.status === PaymentPlanRowStatus.Invoiced,
    );
    for (const st of withBudget) {
      const sid = String(st._id);
      const row = rows.find((r) => String(r.subProjectId || "") === sid);
      if (row && row.status === PaymentPlanRowStatus.Invoiced) continue;
      if (row) {
        row.amount = Number(st.budget) || 0;
        row.percent = 0;
        row.plannedDate = day(st.endDate) || row.plannedDate;
        if (!row.description) row.description = st.name || "";
      } else {
        rows.push({
          description: st.name || "",
          amount: Number(st.budget) || 0,
          percent: 0,
          plannedDate: day(st.endDate),
          status: PaymentPlanRowStatus.Planned,
          invoiceNumber: null,
          note: "",
          subProjectId: sid,
        });
      }
    }
    plan.rows = rows;
    if (!plan.contractAmount) plan.contractAmount = total;
    plan.markModified("rows");
    await plan.save();
  }

  async findAll(): Promise<Project[]> {
    return this.projectModel.find().exec();
  }

  // Sub-projects of one order, in timeline order (start date, then name).
  async findSubprojects(parentId: string): Promise<Project[]> {
    return this.projectModel
      .find({ parentProjectId: parentId })
      .sort({ beginningDate: 1, createdAt: 1 })
      .exec();
  }

  async findAllByCompany(companyId: string): Promise<Project[]> {
    return this.projectModel.find({ companyId }).exec();
  }

  async findAllByUser(userId: string): Promise<Project[]> {
    const user = await this.usersService.findOne(userId);
    const userProjectIds = Array.isArray(user.projectIds)
      ? user.projectIds.filter(Boolean).map((projectId) => String(projectId))
      : [];

    return this.projectModel
      .find({
        $or: [
          { ownerId: userId },
          { projectManagerId: userId },
          { projectAdmins: userId },
          { workers: userId },
          ...(userProjectIds.length ? [{ _id: { $in: userProjectIds } }] : []),
        ],
      })
      .exec();
  }

  async findByIds(ids: string[], user?: ProjectAuthUser): Promise<Project[]> {
    const query: Record<string, unknown> = { _id: { $in: ids } };
    // Non-superadmin callers only ever get projects from their own company.
    // Superadmin is scoped to its own company like any other actor.
    if (user) {
      query.companyId = user.companyId || "__no_company__";
    }
    return this.projectModel
      .find(query)
      .select(
        "companyId ownerId projectManagerId name status location locationLatitude locationLongitude locationRadiusMeters shiftSchedule",
      )
      .exec();
  }

  async findProjectById(id: string): Promise<{
    id: string;
    name: string;
    status: string;
    companyId: string;
    location: string;
    locationLatitude?: number;
    locationLongitude?: number;
    locationRadiusMeters?: number;
    shiftSchedule?: Project["shiftSchedule"];
  } | null> {
    const project = await this.projectModel
      .findById(id)
      .select(
        "name status companyId location locationLatitude locationLongitude locationRadiusMeters shiftSchedule",
      )
      .exec();
    if (!project) return null;
    return {
      id: project._id.toString(),
      name: project.name,
      status: project.status,
      companyId: project.companyId,
      location: project.location || "",
      locationLatitude: project.locationLatitude,
      locationLongitude: project.locationLongitude,
      locationRadiusMeters: project.locationRadiusMeters,
      shiftSchedule: project.shiftSchedule,
    };
  }

  async searchAddressSuggestions(query: string, limit = 8) {
    const normalizedQuery = query.trim();
    if (normalizedQuery.length < 2) {
      return [];
    }

    const normalizedLimit = Math.max(1, Math.min(limit, 10));

    // Google when a key is configured; any Google failure (quota, bad key,
    // outage) falls back to Nominatim so address search never goes dark.
    const googleApiKey = getGoogleMapsApiKey();
    if (googleApiKey) {
      try {
        // Several towns for a bare street name first; one exact hit otherwise.
        const many = await autocompleteAddressesWithGoogle(
          normalizedQuery,
          normalizedLimit,
          googleApiKey,
        ).catch(() => []);
        if (many.length > 1) return many;
        return await searchAddressesWithGoogle(
          normalizedQuery,
          normalizedLimit,
          googleApiKey,
        );
      } catch (error) {
        this.logger.warn(
          `Google address search failed, falling back to Nominatim: ${(error as Error).message}`,
        );
      }
    }

    const data = await this.fetchGeocoderJson("/search", {
      format: "jsonv2",
      addressdetails: "1",
      limit: String(normalizedLimit),
      q: normalizedQuery,
    });

    const matches = Array.isArray(data) ? data : [];
    const seenLabels = new Set<string>();

    return matches.reduce<
      Array<{ id: string; label: string; latitude: number; longitude: number }>
    >((suggestions, match, index) => {
      const candidate = match as {
        place_id?: string | number;
        display_name?: string;
        lat?: string | number;
        lon?: string | number;
        address?: {
          house_number?: string;
          road?: string;
          street?: string;
          pedestrian?: string;
          footway?: string;
          city?: string;
          town?: string;
          village?: string;
          municipality?: string;
          suburb?: string;
          postcode?: string;
          country?: string;
        };
      };
      const label = this.formatNominatimAddressLabel(candidate);
      const latitude = Number(candidate.lat);
      const longitude = Number(candidate.lon);

      if (
        !label ||
        Number.isNaN(latitude) ||
        Number.isNaN(longitude) ||
        seenLabels.has(label)
      ) {
        return suggestions;
      }

      seenLabels.add(label);
      suggestions.push({
        id: String(candidate.place_id || `${label}-${index}`),
        label,
        latitude,
        longitude,
      });

      return suggestions;
    }, []);
  }

  async reverseGeocodeCoordinate(latitude: number, longitude: number) {
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
      throw new BadRequestException(
        "Latitude and longitude must be valid numbers",
      );
    }

    const googleApiKey = getGoogleMapsApiKey();
    if (googleApiKey) {
      try {
        const label = await reverseGeocodeWithGoogle(
          latitude,
          longitude,
          googleApiKey,
        );
        if (label) {
          return { label };
        }
      } catch (error) {
        this.logger.warn(
          `Google reverse geocode failed, falling back to Nominatim: ${(error as Error).message}`,
        );
      }
    }

    const data = (await this.fetchGeocoderJson("/reverse", {
      format: "jsonv2",
      addressdetails: "1",
      lat: String(latitude),
      lon: String(longitude),
    })) as {
      display_name?: string;
      address?: {
        house_number?: string;
        road?: string;
        street?: string;
        pedestrian?: string;
        footway?: string;
        city?: string;
        town?: string;
        village?: string;
        municipality?: string;
        suburb?: string;
        postcode?: string;
        country?: string;
      };
    };

    return {
      label: this.formatNominatimAddressLabel(data) || data?.display_name || "",
    };
  }

  async findOne(id: string): Promise<Project> {
    const project = await this.projectModel.findById(id).exec();
    if (!project) {
      throw new NotFoundException(`Project with ID "${id}" not found`);
    }
    return project;
  }

  async findOneWithPopulated(id: string): Promise<Project> {
    const project = await this.projectModel
      .findById(id)
      .populate("ownerId", "name email role avatarUrl")
      .populate("projectManagerId", "name email role avatarUrl")
      .populate("companyId", "name email")
      .populate(
        "clientId",
        "clientType companyName firstName lastName contactPerson email phone",
      )
      .populate("projectAdmins", "name email role avatarUrl")
      .populate(
        "workers",
        "name email role profession avatarUrl workStatus workStatusProjectId workStatusUpdatedAt",
      )
      .populate(
        "tasks",
        "taskTitle taskDescription startDate dueDate documents status completedAt completedByUserId assigneeUserId assigneeUserName",
      )
      .exec();
    if (!project) {
      throw new NotFoundException(`Project with ID "${id}" not found`);
    }
    return project;
  }

  async addWorkers(projectId: string, workerIds: string[]): Promise<Project> {
    const project = await this.findOne(projectId);

    for (const workerId of workerIds) {
      const user = await this.usersService.findOne(workerId);
      // Tenant boundary is the only hard rule: a user must belong to the same
      // company as the project. Any company member (worker, project admin,
      // company admin) can be a project team member — this mirrors create(),
      // which adds whoever is on the payload without a role check. The old
      // role=Worker restriction is why the "add workers" picker showed nobody
      // for companies whose members aren't tagged as workers.
      if (String(user.companyId) !== String(project.companyId)) {
        throw new ForbiddenException(
          `User ${workerId} belongs to another company`,
        );
      }

      if (!project.workers.includes(workerId)) {
        await this.projectModel.findByIdAndUpdate(projectId, {
          $push: { workers: workerId },
        });
      }

      await this.usersService.addUserToProject(workerId, projectId);
    }

    return this.findOneWithPopulated(projectId);
  }

  async removeWorker(projectId: string, workerId: string): Promise<Project> {
    await this.projectModel.findByIdAndUpdate(projectId, {
      $pull: { workers: workerId },
    });

    await this.usersService.removeUserFromProject(workerId, projectId);

    return this.findOneWithPopulated(projectId);
  }

  async addProjectAdmin(projectId: string, userId: string): Promise<Project> {
    const project = await this.findOne(projectId);

    const user = await this.usersService.findOne(userId);
    if (String(user.companyId) !== String(project.companyId)) {
      throw new ForbiddenException(`User ${userId} belongs to another company`);
    }

    if (!project.projectAdmins.includes(userId)) {
      await this.projectModel.findByIdAndUpdate(projectId, {
        $push: { projectAdmins: userId },
      });
    }

    await this.usersService.addUserToProject(userId, projectId);

    return this.findOneWithPopulated(projectId);
  }

  async uploadDocuments(
    id: string,
    documents: Array<
      | string
      | {
          name: string;
          url: string;
          mimeType?: string;
          size?: number;
          uploadedAt?: Date;
          uploadedBy?: string;
          uploadedByName?: string;
        }
    >,
    actorUserId?: string,
  ): Promise<Project> {
    const existingProject = await this.findOne(id);
    let uploadedByName: string | undefined;

    if (actorUserId) {
      const actor = await this.usersService.findOne(actorUserId);
      uploadedByName = actor?.name || actor?.email;
    }

    const enrichedDocuments = (documents || []).map((document) =>
      typeof document === "string"
        ? document
        : {
            ...document,
            ...(actorUserId
              ? {
                  uploadedBy: actorUserId,
                  uploadedByName: document.uploadedByName || uploadedByName,
                }
              : {}),
          },
    );

    const updatedProject = await this.projectModel
      .findByIdAndUpdate(
        id,
        {
          documents: this.dedupeDocuments([
            ...(existingProject.documents || []),
            ...enrichedDocuments,
          ]),
        },
        { new: true },
      )
      .exec();

    if (!updatedProject) {
      throw new NotFoundException(`Project with ID "${id}" not found`);
    }

    return this.findOneWithPopulated(id);
  }

  // Collapse a documents array so the same file (by url) never appears twice.
  // The edit-project form resends the existing documents on save, and uploads
  // append — without this, every save doubled the list.
  private dedupeDocuments<T>(documents: T[]): T[] {
    const seen = new Set<string>();
    const result: T[] = [];
    for (const doc of documents || []) {
      const key =
        typeof doc === "string"
          ? doc
          : (doc as { url?: string })?.url || JSON.stringify(doc);
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(doc);
    }
    return result;
  }

  // Route control on a «Resa» order (owner 05.12): the road from the order's
  // location to «Till», when both have coordinates. undefined = nothing to do
  // (no «Till» sent), null = clear the route.
  private async tripRouteFor(
    dto: Partial<CreateProjectDto>,
    project: {
      orderType?: string;
      locationLatitude?: number;
      locationLongitude?: number;
    },
  ) {
    const sent =
      "tripToLatitude" in dto ||
      "tripToLongitude" in dto ||
      "tripToLocation" in dto;
    if (!sent) return undefined;
    if (project.orderType !== "trip") return null;
    if (dto.tripToLatitude == null || dto.tripToLongitude == null) return null;
    return computeTripRoute(
      {
        fromLatitude: project.locationLatitude,
        fromLongitude: project.locationLongitude,
        toLocation: dto.tripToLocation,
        toLatitude: dto.tripToLatitude,
        toLongitude: dto.tripToLongitude,
        corridorKm: dto.tripCorridorKm,
      },
      {
        apiKey: process.env.GOOGLE_MAPS_API_KEY?.trim() || "",
        userAgent: this.geocoderHeaders["User-Agent"],
        log: (message) => this.logger.warn(message),
      },
    );
  }

  // The trip* inputs are turned into tripRoute; they're never stored as they
  // are, and tripRoute itself is never taken from the client.
  private withoutTripFields<T extends object>(dto: T): T {
    const rest = { ...dto } as Record<string, unknown>;
    for (const key of [
      "tripToLocation",
      "tripToLatitude",
      "tripToLongitude",
      "tripCorridorKm",
      "tripRoute",
    ]) {
      delete rest[key];
    }
    return rest as T;
  }

  async update(
    id: string,
    updateProjectDto: Partial<CreateProjectDto>,
  ): Promise<Project> {
    const existingProject = await this.findOne(id);
    const nextTripRoute = await this.tripRouteFor(updateProjectDto, {
      orderType: updateProjectDto.orderType ?? existingProject.orderType,
      locationLatitude:
        updateProjectDto.locationLatitude ?? existingProject.locationLatitude,
      locationLongitude:
        updateProjectDto.locationLongitude ?? existingProject.locationLongitude,
    });
    const tripRoutePatch =
      nextTripRoute === undefined ? {} : { tripRoute: nextTripRoute };
    const nextDocuments =
      Array.isArray(updateProjectDto.documents) &&
      updateProjectDto.documents.length > 0
        ? this.dedupeDocuments([
            ...(existingProject.documents || []),
            ...updateProjectDto.documents,
          ])
        : existingProject.documents;

    // Validate the customer belongs to the project's company only
    // when the caller actually sends the field, so unrelated updates are left
    // untouched. An explicit null clears the reference.
    const clientPatch =
      "clientId" in updateProjectDto
        ? {
            clientId: await this.resolveClientId(
              updateProjectDto.clientId,
              String(existingProject.companyId),
            ),
          }
        : {};

    // Normalise any date the caller actually sends, so editing a project can
    // both set a real date and clear a bad one (empty/invalid/epoch → null).
    const datePatch: Record<string, Date | null> = {};
    if ("beginningDate" in updateProjectDto) {
      datePatch.beginningDate = this.cleanProjectDate(
        updateProjectDto.beginningDate,
      );
    }
    if ("endDate" in updateProjectDto) {
      datePatch.endDate = this.cleanProjectDate(updateProjectDto.endDate);
    }

    const updatedProject = await this.projectModel
      .findByIdAndUpdate(
        id,
        {
          ...this.withoutTripFields(updateProjectDto),
          ...tripRoutePatch,
          ...clientPatch,
          ...datePatch,
          documents: nextDocuments,
        },
        { new: true },
      )
      .exec();
    if (!updatedProject) {
      throw new NotFoundException(`Project with ID "${id}" not found`);
    }

    if (updateProjectDto.workers) {
      const previousWorkerIds = (existingProject.workers || []).map((worker) =>
        this.getEntityId(worker),
      );
      const nextWorkerIds = updateProjectDto.workers.map((worker) =>
        this.getEntityId(worker),
      );

      const addedWorkerIds = nextWorkerIds.filter(
        (workerId) => !previousWorkerIds.includes(workerId),
      );
      const removedWorkerIds = previousWorkerIds.filter(
        (workerId) => !nextWorkerIds.includes(workerId),
      );

      await Promise.all([
        ...addedWorkerIds.map((workerId) =>
          this.usersService.addUserToProject(workerId, id),
        ),
        ...removedWorkerIds.map((workerId) =>
          this.usersService.removeUserFromProject(workerId, id),
        ),
      ]);
    }

    // Keep project-admin membership in sync too (create() already does this on
    // add; update() previously only synced workers, so admins added/removed via
    // the edit form never had their projectIds updated).
    if (updateProjectDto.projectAdmins) {
      const previousAdminIds = (existingProject.projectAdmins || []).map(
        (admin) => this.getEntityId(admin),
      );
      const nextAdminIds = updateProjectDto.projectAdmins.map((admin) =>
        this.getEntityId(admin),
      );

      const addedAdminIds = nextAdminIds.filter(
        (adminId) => !previousAdminIds.includes(adminId),
      );
      const removedAdminIds = previousAdminIds.filter(
        (adminId) => !nextAdminIds.includes(adminId),
      );

      await Promise.all([
        ...addedAdminIds.map((adminId) =>
          this.usersService.addUserToProject(adminId, id),
        ),
        ...removedAdminIds.map((adminId) =>
          this.usersService.removeUserFromProject(adminId, id),
        ),
      ]);
    }

    const parentOf = (p: unknown) => {
      const v = (p as { parentProjectId?: unknown })?.parentProjectId;
      return v ? this.getEntityId(v) : "";
    };
    if (parentOf(existingProject)) {
      await this.syncStageMoney(parentOf(existingProject));
    }

    return updatedProject;
  }

  @Cron(CronExpression.EVERY_10_MINUTES)
  async reconcileProjectStatuses(): Promise<void> {
    if (cronsDisabled() || this.isReconcilingStatuses) {
      return;
    }

    this.isReconcilingStatuses = true;

    try {
      const now = new Date();
      const dueProjects = await this.projectModel
        .find({ status: "planning", beginningDate: { $lte: now } })
        .exec();

      for (const project of dueProjects) {
        const nextStatus =
          project.endDate && project.endDate < now
            ? "completed"
            : "in_progress";

        await this.projectModel
          .findByIdAndUpdate(project._id, { status: nextStatus })
          .exec();
      }
    } catch (error) {
      this.logger.error("Failed to reconcile project statuses", error);
    } finally {
      this.isReconcilingStatuses = false;
    }
  }

  async remove(id: string): Promise<Project> {
    const deletedProject = await this.projectModel.findByIdAndDelete(id).exec();
    if (!deletedProject) {
      throw new NotFoundException(`Project with ID "${id}" not found`);
    }
    // Cascade: remove the project's tasks so none are left orphaned pointing at
    // a deleted project (which previously showed a raw project id in the UI).
    await this.taskModel.deleteMany({ projectId: id }).exec();
    if (deletedProject.parentProjectId) {
      await this.syncStageMoney(String(deletedProject.parentProjectId));
    }
    return deletedProject;
  }

  async findAllPopulated(actor?: {
    role?: UserRole;
    companyId?: string | null;
  }) {
    // Tenant isolation: only superadmin may see every company's projects.
    // Everyone else is scoped to their own company (empty result if unattached).
    // Superadmin is scoped to its own company; only internal (no-actor) calls
    // are allowed to span every company.
    const filter = !actor
      ? {}
      : actor.companyId
        ? { companyId: actor.companyId }
        : { _id: null };

    return this.projectModel
      .find(filter)
      .populate({
        path: "ownerId",
        select: "name email role avatarUrl",
      })
      .populate({
        path: "projectManagerId",
        select: "name email role avatarUrl",
      })
      .populate({
        path: "companyId",
        select: "name email",
      })
      .populate({
        path: "clientId",
        select:
          "clientType companyName firstName lastName contactPerson email phone",
      })
      .populate({
        path: "projectAdmins",
        select: "name email role avatarUrl",
      })
      .populate({
        path: "workers",
        select:
          "name email role profession avatarUrl workStatus workStatusProjectId workStatusUpdatedAt",
      })
      .lean();
  }

  // One-shot populated fetch of every project the caller can see. Access
  // scoping mirrors GET /projects/my (SuperAdmin = all, CompanyAdmin = own
  // company, ProjectAdmin/Worker = own/assigned projects) and each project is
  // populated the same way as findOneWithPopulated (incl. tasks). Lets the
  // mobile app replace its per-project N+1 loop over /projects/:id/populated
  // with a single request.
  // Lazily makes the company's "Intern tid" project and adds the caller to it
  // (workers/project admins), so every staff member can log internal time.
  async ensureInternalProject(user: ProjectAuthUser): Promise<void> {
    if (!user?.companyId || !user.userId || user.role === UserRole.SuperAdmin) {
      return;
    }
    const staff = await this.usersService.findAllByCompany(user.companyId);
    const admin = staff.find((u) => u.role === UserRole.CompanyAdmin);
    const ownerId = admin
      ? String((admin as { _id?: unknown })._id)
      : user.userId;
    await this.projectModel
      .updateOne(
        { companyId: user.companyId, internal: true },
        {
          $setOnInsert: {
            name: "Intern tid",
            status: "in_progress",
            ownerId,
            projectManagerId: ownerId,
            location: "",
          },
          ...(user.role === UserRole.Worker
            ? { $addToSet: { workers: user.userId } }
            : {}),
        },
        { upsert: true },
      )
      .exec();
  }

  // Orders that a subcontractor firm's people are assigned to, cut down to
  // what its contact person may see: no client, budget, rates or documents.
  async findForSubcontractor(user: {
    companyId?: string | null;
    subcontractorId?: string | null;
  }): Promise<Project[]> {
    if (!user?.companyId || !user?.subcontractorId) return [];
    const ownIds = await this.usersService.findSubcontractorUserIds(
      String(user.companyId),
      String(user.subcontractorId),
    );
    if (!ownIds.length) return [];
    return this.projectModel
      .find({ companyId: user.companyId, workers: { $in: ownIds } })
      .select("name status location beginningDate endDate workType companyId")
      .sort({ name: 1 })
      .lean()
      .exec() as unknown as Promise<Project[]>;
  }

  async findMyPopulated(user: ProjectAuthUser) {
    let filter: Record<string, unknown>;
    if (user?.role === UserRole.SuperAdmin) {
      filter = {};
    } else if (user?.role === UserRole.CompanyAdmin) {
      filter = user.companyId ? { companyId: user.companyId } : { _id: null };
    } else {
      // ProjectAdmin / Worker: only projects they own or are assigned to.
      const owner = user?.userId
        ? await this.usersService.findOne(user.userId)
        : null;
      const userProjectIds = Array.isArray(owner?.projectIds)
        ? owner.projectIds.filter(Boolean).map((projectId) => String(projectId))
        : [];
      filter = {
        $or: [
          { ownerId: user?.userId },
          { projectManagerId: user?.userId },
          { projectAdmins: user?.userId },
          { workers: user?.userId },
          ...(userProjectIds.length ? [{ _id: { $in: userProjectIds } }] : []),
        ],
      };
    }

    return this.projectModel
      .find(filter)
      .populate("ownerId", "name email role avatarUrl")
      .populate("projectManagerId", "name email role avatarUrl")
      .populate("companyId", "name email")
      .populate(
        "clientId",
        "clientType companyName firstName lastName contactPerson email phone",
      )
      .populate("projectAdmins", "name email role avatarUrl")
      .populate(
        "workers",
        "name email role profession avatarUrl workStatus workStatusProjectId workStatusUpdatedAt",
      )
      .populate(
        "tasks",
        "taskTitle taskDescription startDate dueDate documents status completedAt completedByUserId assigneeUserId assigneeUserName",
      )
      .lean();
  }
}
