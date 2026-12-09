import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Put,
  Request,
  UseGuards,
} from "@nestjs/common";
import { AuthGuard } from "@nestjs/passport";
import { Public } from "../common/decorators/public.decorator";
import { Roles } from "../common/decorators/roles.decorator";
import { RolesGuard } from "../common/guards/roles.guard";
import { UserRole } from "../users/schemas/user.schema";
import { ScheduleShareService } from "./schedule-share.service";
import type { ShareShow } from "./schedule-share.schema";

@Controller("projects/:projectId/schedule-shares")
@UseGuards(AuthGuard("jwt"), RolesGuard)
@Roles(UserRole.SuperAdmin, UserRole.CompanyAdmin, UserRole.ProjectAdmin)
export class ScheduleShareController {
  constructor(private readonly service: ScheduleShareService) {}

  @Get()
  list(@Request() req, @Param("projectId") projectId: string) {
    return this.service.list(req.user, projectId);
  }

  @Put(":audience")
  update(
    @Request() req,
    @Param("projectId") projectId: string,
    @Param("audience") audience: string,
    @Body()
    body: {
      active?: boolean;
      show?: Partial<ShareShow>;
      clearStrokes?: boolean;
    },
  ) {
    return this.service.update(req.user, projectId, audience, body);
  }
}

// The schedule a link opens — no login, the token is the only key.
@Public()
@Controller("public/schedule")
export class ScheduleSharePublicController {
  constructor(private readonly service: ScheduleShareService) {}

  @Get(":token")
  view(@Param("token") token: string) {
    return this.service.publicView(token);
  }

  // A guest's pencil marks, appended to the link's drawing.
  @Post(":token/strokes")
  addStrokes(
    @Param("token") token: string,
    @Body() body: { strokes?: unknown },
  ) {
    return this.service.addStrokes(token, body?.strokes);
  }

  // A guest rubs one mark out (owner 09.12: «и стереть можно было»).
  @Delete(":token/strokes/:id")
  removeStroke(@Param("token") token: string, @Param("id") id: string) {
    return this.service.removeStroke(token, id);
  }
}
