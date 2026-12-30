import { maxUsersForPlan } from "../billing/plans";
import {
  HttpException,
  HttpStatus,
  Injectable,
  UnauthorizedException,
  ConflictException,
  BadRequestException,
  Logger,
  Optional,
} from "@nestjs/common";
import { AuditService } from "../audit/audit.service";
import { JwtService } from "@nestjs/jwt";
import { InjectModel } from "@nestjs/mongoose";
import { Model } from "mongoose";
import { randomBytes, createHash } from "crypto";
import * as bcrypt from "bcrypt";
import {
  PendingRegistration,
  PendingRegistrationDocument,
} from "./schemas/pending-registration.schema";
import { UsersService } from "../users/users.service";
import { CompanyService } from "../company/company.service";
import { RegisterCompanyWithAdminDto } from "../company/dto/register-company-with-admin.dto";
import { RegisterCompanyPublicDto } from "./dto/register-company-public.dto";
import { sanitizeSignupSource } from "./signup-source";
import { signupNames } from "./signup-names";
import { sendGaEvent } from "../analytics/ga-measurement";
import { Company, CompanyDocument } from "../company/schemas/company.schema";
import {
  Campaign,
  CampaignDocument,
  CampaignRecipient,
  CampaignRecipientDocument,
} from "../mailer/schemas/mailer.schemas";
import { CreateUserDto } from "../users/dto/create-user.dto";
import { JwtPayload } from "./interfaces/jwt-payload.interface";
import { UserAccountStatus, UserRole } from "../users/schemas/user.schema";
import { getEffectivePermissions } from "../common/permissions/permissions.constants";
import { UserActivityLogLevel } from "../users/schemas/user-activity-log.schema";
import { ConfigService } from "@nestjs/config";
import { MailService } from "../mail/mail.service";
import { resolveMailLang, type MailLang } from "../mail/email-copy";
import { languageCode } from "../common/language";

// Roles that sign in to the web admin (the others only use the mobile app).
export const WEB_ADMIN_ROLES: string[] = [
  "companyAdmin",
  "projectAdmin",
  "subcontractor",
  "superadmin",
];

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private usersService: UsersService,
    private companyService: CompanyService,
    private jwtService: JwtService,
    private mailService: MailService,
    private configService: ConfigService,
    @InjectModel(PendingRegistration.name)
    private pendingRegistrationModel: Model<PendingRegistrationDocument>,
    @InjectModel(Company.name)
    private companyModel: Model<CompanyDocument>,
    @InjectModel(Campaign.name)
    private campaignModel: Model<CampaignDocument>,
    @InjectModel(CampaignRecipient.name)
    private recipientModel: Model<CampaignRecipientDocument>,
    @Optional() private readonly audit?: AuditService,
  ) {}

  // Simple in-memory rate limit for sign-up requests, keyed by email. Blunts a
  // bot spamming registrations; pending records also self-expire (TTL) and no
  // Company is created until the email is verified.
  private readonly registerAttempts = new Map<string, number[]>();
  private static readonly MAX_REGISTER_ATTEMPTS = 5;
  private static readonly REGISTER_WINDOW_MS = 10 * 60 * 1000;

  private assertRegisterAllowed(email: string): void {
    const now = Date.now();
    const recent = (this.registerAttempts.get(email) || []).filter(
      (t) => now - t < AuthService.REGISTER_WINDOW_MS,
    );
    if (recent.length >= AuthService.MAX_REGISTER_ATTEMPTS) {
      throw new HttpException(
        "Too many registration attempts. Please try again later.",
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    recent.push(now);
    this.registerAttempts.set(email, recent);
  }

  // In-memory brute-force protection for password login, keyed by email so it
  // works regardless of the reverse proxy's IP. Single-instance (PM2); move to
  // Redis if the API is ever horizontally scaled.
  private readonly loginAttempts = new Map<
    string,
    { count: number; firstAt: number; lockedUntil: number }
  >();
  private static readonly MAX_LOGIN_ATTEMPTS = 8;
  private static readonly LOGIN_WINDOW_MS = 10 * 60 * 1000;
  private static readonly LOGIN_LOCK_MS = 10 * 60 * 1000;

  private assertLoginAllowed(email: string): void {
    const record = this.loginAttempts.get(email);
    if (!record) return;
    const now = Date.now();
    if (record.lockedUntil > now) {
      const minutes = Math.ceil((record.lockedUntil - now) / 60000);
      throw new HttpException(
        `För många inloggningsförsök. Försök igen om ${minutes} minut(er).`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    // Window elapsed and not locked → forget the old failures.
    if (now - record.firstAt > AuthService.LOGIN_WINDOW_MS) {
      this.loginAttempts.delete(email);
    }
  }

  private registerLoginFailure(email: string): void {
    const now = Date.now();
    const record = this.loginAttempts.get(email);
    if (!record || now - record.firstAt > AuthService.LOGIN_WINDOW_MS) {
      this.loginAttempts.set(email, { count: 1, firstAt: now, lockedUntil: 0 });
      return;
    }
    record.count += 1;
    if (record.count >= AuthService.MAX_LOGIN_ATTEMPTS) {
      record.lockedUntil = now + AuthService.LOGIN_LOCK_MS;
    }
  }

  private clearLoginFailures(email: string): void {
    this.loginAttempts.delete(email);
  }

  private async hashPassword(password: string): Promise<string> {
    return bcrypt.hash(password, 10);
  }

  private async comparePasswords(
    plain: string,
    hashed: string,
  ): Promise<boolean> {
    return bcrypt.compare(plain, hashed);
  }

  // Register a new user
  async register(createUserDto: CreateUserDto) {
    // Public self-registration: NEVER trust caller-supplied privileged fields.
    // A self-registered account is always a company-less Worker; role, company
    // and project membership are assigned later by an admin via authenticated
    // endpoints (POST /users). Stripping these closes a full-takeover hole where
    // an unauthenticated request could create a superadmin or join any company.
    const {
      email,
      password,
      role: _ignoredRole,
      companyId: _ignoredCompanyId,
      projectIds: _ignoredProjectIds,
      ...userData
    } = createUserDto;

    if (!password) {
      throw new ConflictException("Password is required");
    }

    const existing = await this.usersService.findByEmail(email);
    if (existing) throw new ConflictException("Email already exists");

    const hashedPassword = await this.hashPassword(password);

    const user = await this.usersService.create({
      ...userData,
      email,
      password: hashedPassword,
      role: UserRole.Worker,
      companyId: null,
      projectIds: [],
    });

    return this.generateTokens(user);
  }

  private static readonly TRIAL_DAYS = 14;
  // Trial seats = 10 workers + 2 admins (Alexander 02.12); the seat check
  // counts everyone, admins included.
  private static readonly TRIAL_WORKERS = 10;
  private static readonly TRIAL_ADMINS = 2;
  private static readonly TRIAL_MAX_USERS =
    AuthService.TRIAL_WORKERS + AuthService.TRIAL_ADMINS;

  // Step 1 of sign-up: DON'T create the company yet. Validate, store a pending
  // registration (with the user's chosen password hashed) and email a 6-digit
  // code. The company is only created once the code is verified — so spammed
  // sign-ups never create real tenants.
  async registerCompany(dto: RegisterCompanyPublicDto, userAgent = "") {
    const email = dto.email.trim().toLowerCase();
    this.assertRegisterAllowed(email);

    const existing = await this.usersService.findByEmail(email);
    if (existing) {
      throw new ConflictException(
        "An account with this email already exists. Please log in instead.",
      );
    }

    // No password yet — the user sets it on the page opened from the emailed
    // link (step 2). We only store a hashed link token here.
    // Not a confirmed account, but a pending registration may already exist for
    // this email — surface that to the client so it can tell the user the link
    // is being re-sent instead of looking like a brand-new sign-up.
    const alreadyPending = !!(await this.pendingRegistrationModel.findOne({
      email,
    }));

    // Both names are optional (owner 04.12) — filled from the e-mail if empty.
    const { companyName, userName } = signupNames({
      email,
      companyName: dto.companyName,
      userName: dto.userName || dto.companyName,
    });
    const plainToken = randomBytes(32).toString("hex");
    const codeHash = createHash("sha256").update(plainToken).digest("hex");
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

    await this.pendingRegistrationModel.findOneAndUpdate(
      { email },
      {
        email,
        companyName,
        userName,
        plan: dto.plan || null,
        source: sanitizeSignupSource(dto.source, userAgent),
        passwordHash: null,
        codeHash,
        expiresAt,
        attempts: 0,
      },
      { upsert: true, new: true },
    );

    try {
      await this.mailService.sendCompanyVerificationEmail(
        email,
        userName,
        plainToken,
      );
    } catch (error) {
      this.logger.error(`Failed to send verification email: ${String(error)}`);
    }

    return { pendingVerification: true, email, alreadyPending };
  }

  private hashToken(token: string): string {
    return createHash("sha256")
      .update(String(token || "").trim())
      .digest("hex");
  }

  // Step 2a: the user clicked the link. Validate the token so the controller
  // can show the "choose a password" page. Returns the pending record.
  async getPendingByToken(token: string) {
    const pending = await this.pendingRegistrationModel
      .findOne({ codeHash: this.hashToken(token) })
      .exec();
    if (!pending || pending.expiresAt.getTime() < Date.now()) {
      throw new BadRequestException(
        "This confirmation link is invalid or has expired. Please sign up again.",
      );
    }
    return pending;
  }

  // Step 2b: the user submitted a password on the confirmation page. Create the
  // company + admin with that password and mint a magic code so the app can
  // sign them in via the deep link.
  async completeRegistration(
    token: string,
    password: string,
  ): Promise<{ magicLoginCode: string }> {
    if (!password || password.length < 6) {
      throw new BadRequestException("Password must be at least 6 characters.");
    }
    const pending = await this.pendingRegistrationModel
      .findOne({ codeHash: this.hashToken(token) })
      .exec();

    if (!pending || pending.expiresAt.getTime() < Date.now()) {
      throw new BadRequestException(
        "This confirmation link is invalid or has expired. Please sign up again.",
      );
    }

    // Guard against a race / double-click where the account already exists.
    const existing = await this.usersService.findByEmail(pending.email);
    if (existing) {
      await this.pendingRegistrationModel.deleteOne({ _id: pending._id });
      throw new ConflictException(
        "An account with this email already exists. Please log in instead.",
      );
    }

    const fullDto: RegisterCompanyWithAdminDto = {
      name: pending.companyName,
      address: "—",
      email: pending.email,
      adminName: pending.userName || pending.companyName,
      adminEmail: pending.email,
      adminPassword: password,
    };

    const { company, admin } =
      await this.companyService.registerCompanyWithAdmin(fullDto);

    const companyId =
      (company as { _id?: { toString(): string } })?._id?.toString?.() ??
      admin.companyId;
    // A plan picked at sign-up (solo egenkontroll) limits modules + seats from
    // day one; otherwise the trial shows everything.
    const plan = pending.plan || null;
    const trialMaxUsers = maxUsersForPlan(plan) ?? AuthService.TRIAL_MAX_USERS;
    try {
      await this.companyService.startTrialForCompany(companyId, {
        days: AuthService.TRIAL_DAYS,
        maxUsers: trialMaxUsers,
        plan,
      });
    } catch (error) {
      this.logger.error(
        `Failed to start trial for company ${companyId}: ${String(error)}`,
      );
    }

    try {
      await this.saveSignupSource(companyId, pending.email, pending.source);
    } catch (error) {
      this.logger.error(
        `Failed to save signup source for ${companyId}: ${String(error)}`,
      );
    }

    await this.pendingRegistrationModel.deleteOne({ _id: pending._id });

    const adminId = admin._id ? admin._id.toString() : admin.id;

    // Mails go out in the background (in this order) so the password page
    // answers at once — a slow reply made people click "Skapa konto" again and
    // the second click showed "link expired" (owner 02.12).
    void this.sendTrialMails({
      email: pending.email,
      name: admin.name,
      companyName: pending.companyName,
      maxUsers: trialMaxUsers,
    });

    // Single-use magic code the app consumes via the deep link to sign in.
    const magicLoginCode =
      await this.usersService.createMagicLoginCode(adminId);

    return { magicLoginCode };
  }

  // Welcome mail (sign-in on web + app), then the separate onboarding mail with
  // the app links and "Kom igång" videos, then a note to the owner. Never throws.
  private async sendTrialMails(opts: {
    email: string;
    name: string;
    companyName: string;
    maxUsers: number;
  }) {
    const steps: [string, () => Promise<void>][] = [
      [
        "welcome",
        () =>
          this.mailService.sendCompanyWelcomeEmail({
            ...opts,
            trialDays: AuthService.TRIAL_DAYS,
            // Regular trial: "10 arbetare + 2 admin"; a plan with its own
            // seat count keeps "upp till N användare".
            ...(opts.maxUsers === AuthService.TRIAL_MAX_USERS
              ? {
                  workers: AuthService.TRIAL_WORKERS,
                  admins: AuthService.TRIAL_ADMINS,
                }
              : {}),
          }),
      ],
      [
        "onboarding",
        () =>
          this.mailService.sendTrialOnboardingEmail({
            email: opts.email,
            name: opts.name,
          }),
      ],
      [
        "trial notice",
        () =>
          this.mailService.sendTrialStartedNotice({
            email: opts.email,
            name: opts.name,
            companyName: opts.companyName,
            trialEndsAt: new Date(
              Date.now() + AuthService.TRIAL_DAYS * 24 * 60 * 60 * 1000,
            ),
          }),
      ],
    ];
    for (const [what, send] of steps) {
      try {
        await send();
      } catch (error) {
        this.logger.error(`Failed to send ${what} email: ${String(error)}`);
      }
    }
  }

  // Store where the sign-up came from on the company, plus the latest mailer
  // campaign that reached this e-mail (clicked ones win) — so cold-mail
  // registrations show up even when the person typed the URL by hand.
  private async saveSignupSource(
    companyId: string,
    email: string,
    source: Record<string, unknown> | null | undefined,
  ) {
    const recipient = await this.recipientModel
      .findOne({ email, status: "sent" })
      .sort({ clickedAt: -1, sentAt: -1 })
      .lean();
    const campaign = recipient
      ? await this.campaignModel
          .findById(recipient.campaignId, { name: 1 })
          .lean()
      : null;
    const signupSource = {
      ...(source || {}),
      campaign: campaign?.name || "",
      campaignClicked: !!recipient?.clickedAt,
    };
    await this.companyModel.updateOne({ _id: companyId }, { signupSource });

    // GA4 key event; joins the visitor's web session when the ids are known.
    const str = (v: unknown) => (typeof v === "string" ? v : "");
    sendGaEvent(
      "sign_up",
      {
        method: "email",
        signup_client: str(signupSource["client"]) || "web",
        ...(campaign?.name ? { mailer_campaign: campaign.name } : {}),
      },
      {
        clientId: str(signupSource["gaClientId"]),
        sessionId: str(signupSource["gaSessionId"]),
      },
    ).catch((error) =>
      this.logger.warn(`GA sign_up event failed: ${String(error)}`),
    );
  }

  // Re-issue a fresh confirmation link for a still-pending sign-up. Always
  // resolves so we never reveal whether a pending registration exists.
  async resendRegistrationLink(email: string): Promise<void> {
    const normalizedEmail = email.trim().toLowerCase();
    this.assertRegisterAllowed(normalizedEmail);
    const pending = await this.pendingRegistrationModel
      .findOne({ email: normalizedEmail })
      .select("+codeHash")
      .exec();
    if (!pending) {
      return;
    }
    const plainToken = randomBytes(32).toString("hex");
    pending.codeHash = createHash("sha256").update(plainToken).digest("hex");
    pending.expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
    pending.attempts = 0;
    await pending.save();
    try {
      await this.mailService.sendCompanyVerificationEmail(
        normalizedEmail,
        pending.userName,
        plainToken,
      );
    } catch (error) {
      this.logger.error(
        `Failed to resend verification email: ${String(error)}`,
      );
    }
  }

  // Email an existing active account a fresh 6-digit sign-in code (app
  // re-login). Always resolves — we never reveal whether the email exists.
  async requestLoginCode(email: string): Promise<void> {
    const result = await this.usersService.issueShortLoginCodeForEmail(email);
    if (result) {
      try {
        await this.mailService.sendLoginCodeEmail(
          result.user.email,
          result.user.name,
          result.code,
          languageCode(result.user.language),
        );
      } catch (error) {
        this.logger.error(`Failed to send login code: ${String(error)}`);
      }
    }
  }

  // Exchange an emailed 6-digit code for a session (mobile app sign-in).
  async codeLogin(email: string, code: string) {
    const user = await this.usersService.consumeShortLoginCode(email, code);
    return this.generateTokens(user);
  }

  // Consume a (long) magic code and build the web admin-panel callback URL with
  // freshly minted tokens in the hash, so the emailed admin link is one-click.
  async webMagicRedirectUrl(code: string): Promise<string> {
    const tokens = await this.magicLogin(code);
    const adminUrl = (
      this.configService.get<string>("ADMIN_APP_URL") ||
      this.configService.get<string>("WEB_APP_URL") ||
      "https://admin.byggexp.se"
    ).replace(/\/$/, "");
    const params = new URLSearchParams({
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token,
      user: JSON.stringify(tokens.user),
    });
    return `${adminUrl}/auth/callback#${params.toString()}`;
  }

  // "Forgot password" step 1: email a reset link. Always resolves (and never
  // reveals whether the email is registered) so it can't be used to probe for
  // accounts. Rate-limited per email like sign-up.
  // `lang` = the language of the screen the request came from (admin/app login),
  // so the email matches what the user is looking at; falls back to the profile.
  async requestPasswordReset(email: string, lang?: string): Promise<void> {
    const normalizedEmail = email?.trim().toLowerCase() || "";
    if (!normalizedEmail) {
      return;
    }
    this.assertRegisterAllowed(`reset:${normalizedEmail}`);
    const result =
      await this.usersService.issuePasswordResetForEmail(normalizedEmail);
    this.logger.log(
      `Password reset requested: ${normalizedEmail} (${result ? "mail sent" : "no such account"})`,
    );
    this.audit?.event({
      event: "password_reset_requested",
      companyId: result?.user?.companyId ? String(result.user.companyId) : null,
      userEmail: normalizedEmail,
      success: Boolean(result),
      message: result ? "" : "No such account",
    });
    if (result) {
      try {
        await this.mailService.sendPasswordResetEmail(
          result.user.email,
          result.user.name,
          result.token,
          lang || languageCode(result.user.language),
        );
      } catch (error) {
        this.logger.error(`Failed to send password reset: ${String(error)}`);
      }
    }
  }

  // Validate a reset token so the controller can show the "choose a new
  // password" page. Throws if it's invalid or expired.
  async assertPasswordResetTokenValid(token: string): Promise<void> {
    const count = await this.usersService.countPasswordResetToken(token);
    if (count < 1) {
      throw new BadRequestException(
        "This password reset link is invalid or has expired. Please request a new one.",
      );
    }
  }

  // Resolve the reset token's account language so the reset page matches the
  // language of the reset email. Non-throwing (falls back to sv).
  async getResetMailLang(token: string): Promise<MailLang> {
    const code = await this.usersService.getResetLanguageCode(token);
    return resolveMailLang(code ?? undefined);
  }

  // "Forgot password" step 2: the user submitted a new password on the reset
  // page. Hash it and apply it to every account the token unlocks.
  async resetPassword(
    token: string,
    password: string,
  ): Promise<{ role: string | null; lang: MailLang }> {
    if (!password || password.length < 6) {
      throw new BadRequestException(
        "Password must be at least 6 characters long.",
      );
    }
    const hashedPassword = await this.hashPassword(password);
    const { count, role, language } =
      await this.usersService.applyPasswordReset(token, hashedPassword);
    if (count < 1) {
      throw new BadRequestException(
        "This password reset link is invalid or has expired. Please request a new one.",
      );
    }
    this.logger.log(`Password reset done: new password set (${role})`);
    return { role, lang: resolveMailLang(language ?? undefined) };
  }

  // Invite activation step 1: validate the invite (verify-email) token so the
  // controller can show the "create your password" page, and resolve the invited
  // user's language so that page is shown in the same language as the invite
  // email. Read-only — safe for email preview prefetch. Throws if the link is
  // invalid/expired.
  async getInviteMailLangOrThrow(token: string): Promise<MailLang> {
    const code = await this.usersService.getInviteLanguageCode(token);
    if (code === null) {
      throw new BadRequestException(
        "This invitation link is invalid or has expired. Please ask your admin to re-send it.",
      );
    }
    return resolveMailLang(code);
  }

  // Same lookup but non-throwing — used when re-rendering the form after a failed
  // submit, where we just want the right language and a fallback is fine.
  async getInviteMailLang(token: string): Promise<MailLang> {
    const code = await this.usersService.getInviteLanguageCode(token);
    return resolveMailLang(code ?? undefined);
  }

  // Invite activation step 2: the invited user chose a password on the
  // verify-email page. Hash it, set it, activate the account, and mint a magic
  // code so we can sign them straight in (app or web admin). From here on they
  // sign in everywhere with their email + this password.
  async activateInviteWithPassword(token: string, password: string) {
    if (!password || password.length < 6) {
      throw new BadRequestException(
        "Password must be at least 6 characters long.",
      );
    }
    const hashedPassword = await this.hashPassword(password);
    const { user, magicLoginCode } =
      await this.usersService.setPasswordAndActivateByToken(
        token,
        hashedPassword,
      );

    try {
      await this.usersService.logActivity(user._id.toString(), {
        category: "auth",
        type: "invite_activated",
        level: UserActivityLogLevel.Info,
        message: "Invited user set a password and activated their account.",
        source: "backend",
      });
    } catch (error) {
      this.logger.warn(
        `Failed to store invite-activation activity for user ${user._id.toString()}`,
      );
    }

    // The invite link is spent now. Anyone who can use the web admin gets the
    // permanent way in by mail: the admin login plus the app links (owner
    // 18.11). A failed send must not undo an account that already exists.
    if (WEB_ADMIN_ROLES.includes(user.role)) {
      try {
        const company = user.companyId
          ? await this.companyModel
              .findById(user.companyId)
              .select("name")
              .lean()
              .exec()
          : null;
        await this.mailService.sendAccountReadyEmail({
          email: user.email,
          name: user.name || "",
          companyName: company?.name || "",
          lang: languageCode(user.language) || "sv",
        });
      } catch (error) {
        this.logger.error(
          `Failed to send account-ready email to ${user.email}`,
          error instanceof Error ? error.stack : String(error),
        );
      }
    }

    return {
      magicLoginCode,
      user: {
        id: user._id.toString(),
        email: user.email,
        name: user.name,
        role: user.role,
      },
    };
  }

  // Register the SuperAdmin (first-time only)
  async registerSuperAdmin(createUserDto: CreateUserDto) {
    const { email, password, ...userData } = createUserDto;

    if (!password) {
      throw new ConflictException("Password is required");
    }

    const existing = await this.usersService.findByEmail(email);
    if (existing) throw new ConflictException("Email already exists");

    // Check whether a superadmin already exists
    const superAdmins = await this.usersService.findAllByRole(
      UserRole.SuperAdmin,
    );
    if (superAdmins.length > 0) {
      throw new ConflictException(
        "SuperAdmin already exists. Use existing SuperAdmin to create new companies.",
      );
    }

    const hashedPassword = await this.hashPassword(password);

    const user = await this.usersService.create({
      ...userData,
      email,
      password: hashedPassword,
      role: UserRole.SuperAdmin,
      companyId: null,
      projectIds: [],
    });

    return this.generateTokens(user);
  }

  async login(email: string, password: string) {
    const normalizedEmail = email?.trim().toLowerCase() || "";
    const normalizedPassword = password?.trim();

    // Reject early if this email is temporarily locked from too many failures.
    this.assertLoginAllowed(normalizedEmail);

    // Email is unique per company, so one email may map to several accounts
    // (one per company). Pick the account whose password matches. In practice a
    // returning worker gets a fresh password at the new employer, so exactly one
    // account matches.
    // An account that moved to another company (movedAt) can't sign in —
    // only the newest company's account is active (owner 30.12).
    const candidates = (
      await this.usersService.findAllByEmail(normalizedEmail)
    ).filter((candidate) => !candidate.movedAt);

    let user: (typeof candidates)[number] | null = null;
    if (normalizedPassword) {
      for (const candidate of candidates) {
        if (
          await this.comparePasswords(normalizedPassword, candidate.password)
        ) {
          user = candidate;
          break;
        }
      }
    }

    // Who signed in and how it went is written to the server log, so a
    // "I can't get in" from a customer can be answered from it (owner 17.11).
    // Never the password.
    if (!user) {
      this.logger.warn(
        `Login failed: ${normalizedEmail} (${candidates.length ? "wrong password" : "no such account"})`,
      );
      this.audit?.event({
        event: "login",
        companyId: candidates[0]?.companyId
          ? String(candidates[0].companyId)
          : null,
        userEmail: normalizedEmail,
        success: false,
        message: candidates.length ? "Wrong password" : "No such account",
      });
      this.registerLoginFailure(normalizedEmail);
      throw new UnauthorizedException("Invalid credentials");
    }
    this.logger.log(`Login ok: ${normalizedEmail} (${user.role})`);
    this.audit?.event({
      event: "login",
      companyId: user.companyId ? String(user.companyId) : null,
      userId: user._id.toString(),
      userEmail: normalizedEmail,
      userRole: user.role,
    });

    this.clearLoginFailures(normalizedEmail);

    // Invite users start as waiting_for_approval. Allow email+password login
    // (admin/app) and activate the account on first successful password sign-in.
    if (user.accountStatus === UserAccountStatus.WaitingForApproval) {
      await this.usersService.activateInvitedUser(user._id.toString());
      user.accountStatus = UserAccountStatus.Active;
    }

    try {
      await this.usersService.logActivity(user._id.toString(), {
        category: "auth",
        type: "login_succeeded",
        level: UserActivityLogLevel.Info,
        message: "User logged in successfully.",
        source: "backend",
        details: {
          method: "password",
        },
      });
    } catch (error) {
      this.logger.warn(
        `Failed to store login activity for user ${user._id.toString()}`,
      );
    }

    return this.generateTokens(user);
  }

  async refresh(refreshToken: string) {
    try {
      const payload = this.jwtService.verify(refreshToken);
      const user = await this.validateUser(payload.sub);
      if (!user) throw new UnauthorizedException();
      return this.generateTokens(user);
    } catch {
      throw new UnauthorizedException("Invalid refresh token");
    }
  }

  private generateTokens(user: any) {
    const id = user._id ? user._id.toString() : user.id;
    const email = user.email;
    const role = user.role;
    const companyId = user.companyId;

    const payload: JwtPayload = { sub: id, email, role };
    const access_token = this.jwtService.sign(payload, { expiresIn: "15m" });
    const refresh_token = this.jwtService.sign(payload, { expiresIn: "7d" });

    return {
      user: {
        id,
        email,
        name: user.name,
        // Self-authored job title (yrkestitel). Shown in the app menu instead of
        // the bare system role, so people identify by their trade, not "Arbetare".
        profession: user.profession ?? "",
        role,
        companyId,
        // Effective capabilities (role defaults ∪ granted − revoked) so the
        // client can gate features like invoicing without re-deriving the map.
        effectivePermissions: Array.from(
          getEffectivePermissions(role, user.permissions),
        ),
      },
      access_token,
      refresh_token,
    };
  }

  async validateUser(id: string) {
    const user = await this.usersService.findOne(id);
    // A moved account's open sessions end (owner 30.12).
    if (user?.movedAt) return null;
    return user;
  }

  async magicLogin(code: string) {
    const user = await this.usersService.consumeMagicLoginCode(code);

    try {
      await this.usersService.logActivity(user._id.toString(), {
        category: "auth",
        type: "magic_login_succeeded",
        level: UserActivityLogLevel.Info,
        message: "User signed in via email verification link.",
        source: "backend",
      });
    } catch (error) {
      this.logger.warn(
        `Failed to store magic login activity for user ${user._id.toString()}`,
      );
    }

    return this.generateTokens(user);
  }

  async validateUserForLocal(email: string, password: string) {
    // One email can map to several accounts (unique per company); return the
    // one whose password matches.
    const candidates = (await this.usersService.findAllByEmail(email)).filter(
      (candidate) => !candidate.movedAt,
    );
    for (const user of candidates) {
      if (await this.comparePasswords(password, user.password)) {
        const { password: _, ...safeUser } = user.toObject
          ? user.toObject()
          : { ...user };
        return safeUser;
      }
    }
    return null;
  }
}
