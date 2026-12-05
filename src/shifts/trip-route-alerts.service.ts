import {
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { Model } from "mongoose";

import { MailService } from "../mail/mail.service";
import { NotificationsService } from "../notifications/notifications.service";
import { Project, ProjectDocument } from "../projects/schemas/project.schema";
import { User, UserDocument, UserRole } from "../users/schemas/user.schema";
import { TripRouteEventDto } from "./dto/trip-route-event.dto";

type Actor = { userId?: string; companyId?: string | null; role?: UserRole };

const idText = (value: unknown) =>
  value === null || value === undefined
    ? ""
    : typeof value === "string"
      ? value
      : typeof (value as { toString?: unknown }).toString === "function"
        ? (value as { toString: () => string }).toString()
        : "";
const errorText = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

const kmText = (n: unknown) =>
  (Math.round((Number(n) || 0) * 10) / 10).toFixed(1).replace(".", ",");

// «Roger Eriksson» → «Roger E.» (as on the app's person cards).
const shortName = (name: unknown) => {
  const parts = (typeof name === "string" ? name : "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (parts.length < 2) return parts[0] || "";
  return `${parts[0]} ${parts[parts.length - 1].charAt(0).toUpperCase()}.`;
};

// Route control on a «Resa» order (owner 05.12, variant A): the driver's phone
// reports leaving the planned route's corridor and coming back; the boss gets
// a push and an e-mail each time. Recipients: the company's admins, the
// order's owner, project manager and project admins — never the driver.
@Injectable()
export class TripRouteAlertsService {
  private readonly logger = new Logger(TripRouteAlertsService.name);

  constructor(
    @InjectModel(Project.name)
    private readonly projectModel: Model<ProjectDocument>,
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
    private readonly notifications: NotificationsService,
    private readonly mail: MailService,
  ) {}

  async report(actor: Actor, dto: TripRouteEventDto) {
    const project = await this.projectModel
      .findById(dto.projectId)
      .select(
        "name companyId ownerId projectManagerId projectAdmins workers orderType tripRoute.toLocation location",
      )
      .lean()
      .exec();
    if (!project) throw new NotFoundException("Order not found");
    if (String(project.companyId) !== String(actor.companyId || "")) {
      throw new ForbiddenException();
    }

    const driver = await this.userModel
      .findById(actor.userId)
      .select("name")
      .lean()
      .exec();
    const who = shortName(driver?.name) || "En anställd";
    const route = `${project.location || "?"} → ${project.tripRoute?.toLocation || "?"}`;
    const left = dto.type === "left";
    const title = left
      ? `${who} har lämnat rutten`
      : `${who} är tillbaka på rutten`;
    const body = left
      ? `Resa «${route}» · ${kmText(dto.distanceKm)} km från rutten.`
      : `Resa «${route}» · avvikelse ${dto.deviationMinutes ?? 0} min, +${kmText(dto.deviationKm)} km.`;

    const recipients = await this.recipients(project, actor.userId);
    if (!recipients.length) return { notified: 0 };

    await this.notifications
      .sendToUsers(
        recipients.map((r) => r.id),
        {
          title,
          body,
          data: {
            type: left ? "trip_route_left" : "trip_route_returned",
            screen: "Korjournal",
            projectId: String(project._id),
            workerId: actor.userId,
          },
        },
      )
      .catch((error) =>
        this.logger.warn(`Trip route push failed: ${errorText(error)}`),
      );

    await this.mail
      .sendTripRouteAlertEmail(recipients.map((r) => r.email).filter(Boolean), {
        subject: title,
        line: `${title}. ${body}`,
        latitude: dto.latitude,
        longitude: dto.longitude,
      })
      .catch((error) =>
        this.logger.warn(`Trip route e-mail failed: ${errorText(error)}`),
      );

    return { notified: recipients.length };
  }

  private async recipients(
    project: {
      companyId?: unknown;
      ownerId?: unknown;
      projectManagerId?: unknown;
      projectAdmins?: unknown[];
    },
    driverId?: string,
  ) {
    const ids = new Set(
      [
        idText(project.ownerId),
        idText(project.projectManagerId),
        ...(project.projectAdmins || []).map(idText),
      ].filter(Boolean),
    );
    const users = await this.userModel
      .find({
        companyId: project.companyId,
        $or: [{ role: UserRole.CompanyAdmin }, { _id: { $in: [...ids] } }],
      })
      .select("_id email")
      .lean()
      .exec();
    return users
      .map((u) => ({ id: String(u._id), email: String(u.email || "") }))
      .filter((u) => u.id !== String(driverId || ""));
  }
}
