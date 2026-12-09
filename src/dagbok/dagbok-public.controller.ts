import { Controller, Get, Param, Res } from "@nestjs/common";
import type { Response } from "express";
import { Public } from "../common/decorators/public.decorator";
import { sendPdf } from "./dagbok.controller";
import { DagbokService } from "./dagbok.service";

// The client's read-only view of a project's diary, opened from the link the
// company shares (no login). The token is the only key.
@Public()
@Controller("public/dagbok")
export class DagbokPublicController {
  constructor(private readonly service: DagbokService) {}

  @Get(":token")
  view(@Param("token") token: string) {
    return this.service.publicView(token);
  }

  @Get(":token/pdf")
  async pdf(@Param("token") token: string, @Res() res: Response) {
    const { data, file } = await this.service.publicPdf(token);
    sendPdf(res, file, data.projectName, data.from, data.to);
  }
}
