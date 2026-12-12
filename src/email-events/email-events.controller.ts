import {
  Body,
  Controller,
  ForbiddenException,
  HttpCode,
  HttpStatus,
  Post,
  Query,
} from "@nestjs/common";
import { Public } from "../common/decorators/public.decorator";
import { EmailEventsService } from "./email-events.service";

// Brevo → Transactional → Settings → Webhook posts here
// (https://api.byggexp.se/mail/brevo-events). If BREVO_WEBHOOK_TOKEN is set,
// the webhook URL must carry ?token=<it>.
@Public()
@Controller("mail")
export class EmailEventsController {
  constructor(private readonly events: EmailEventsService) {}

  @Post("brevo-events")
  @HttpCode(HttpStatus.OK)
  async brevoEvents(@Body() body: unknown, @Query("token") token?: string) {
    const expected = process.env.BREVO_WEBHOOK_TOKEN;
    if (expected && token !== expected) throw new ForbiddenException();
    const applied = await this.events.handle(body as any);
    return { ok: true, applied };
  }
}
