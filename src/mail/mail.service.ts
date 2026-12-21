import { isPlaceholderEmail } from "../users/no-email";
import { Injectable, Logger, Optional } from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { Model } from "mongoose";
import {
  NotifyRecipients,
  NotifyRecipientsDocument,
} from "./schemas/notify-recipients.schema";
import { ConfigService } from "@nestjs/config";
import nodemailer, { Transporter } from "nodemailer";
import { existsSync } from "fs";
import { join } from "path";
import { formatNoDate } from "../invoices/norway";
import {
  MailLang,
  MAIL_LANGS,
  GREETING_FALLBACK,
  COMPANY_FALLBACK,
  companyInviteCopy,
  accountReadyCopy,
  inviteCopy,
  resetCopy,
  loginCodeCopy,
} from "./email-copy";

// Trial onboarding mail (sendTrialOnboardingEmail): links and signature from
// Alexander's onboarding mail of 2026-11-17.
export const TRIAL_APP_LINKS = {
  ios: "https://apps.apple.com/se/app/id6748280779",
  android: "https://play.google.com/store/apps/details?id=se.byggexp.app",
};
export const TRIAL_ONBOARDING_VIDEOS = [
  {
    intro: "Kom igång med webbpanelen:",
    title:
      "Kom igång med ByggExp – webbpanelen från noll | projekt, personal, tid & faktura",
    url: "https://www.youtube.com/watch?v=HkRU1-SefQw",
  },
  {
    intro:
      "Kom igång med appen – projekt, personal, uppgifter, verktyg och tid. Steg 1 av 2",
    title: "Kom igång med ByggExp-appen – steg för steg | Admin, video 1 av 2",
    url: "https://www.youtube.com/watch?v=9bAk4P3wwI8",
  },
  {
    intro: "Skapa och skicka din första faktura. Steg 2 av 2",
    title: "Kom igång med ByggExp-appen – steg för steg | Admin, video 2 av 2",
    url: "https://www.youtube.com/watch?v=9-x-RNedgXw",
  },
  {
    intro: "För dina anställda – så rapporterar de sin tid.",
    title: "Kom igång med ByggExp-appen för anställda – rapportera din tid",
    url: "https://www.youtube.com/watch?v=Q1kl0m_bnvM",
  },
];
export const TRIAL_SIGNATURE = [
  "Alexander Gerhard",
  "Rådgivare, ByggExp.se",
  "070-757 75 75 · 08-446 821 58",
];
const TRIAL_REPLY_TO = "alexander@byggexp.se";

type DemoRequestPayload = {
  name: string;
  email: string;
  phone: string;
  /** Page the lead was sent from, e.g. "byggexp.se/sv/contact". */
  source?: string;
  /** Free-text message from the form ("Berätta mer …"). */
  message?: string;
  /** Where the visitor came from, e.g. "google.se → /sv" (see leadChannel). */
  channel?: string;
};

@Injectable()
export class MailService {
  private readonly logger = new Logger(MailService.name);
  private transporter: Transporter | null = null;

  constructor(
    private readonly configService: ConfigService,
    @Optional()
    @InjectModel(NotifyRecipients.name)
    private readonly notifyModel?: Model<NotifyRecipientsDocument>,
  ) {
    const host = this.configService.get<string>("SMTP_HOST");
    const port = Number(this.configService.get<string>("SMTP_PORT") || 587);
    const user = this.configService.get<string>("SMTP_USER");
    const pass = this.configService.get<string>("SMTP_PASS");

    if (host && user && pass) {
      this.transporter = nodemailer.createTransport({
        host,
        port,
        secure: port === 465,
        auth: { user, pass },
      });
      // Never mail the placeholder logins of employees without e-post.
      const transport = this.transporter;
      type SendOpts = Parameters<Transporter["sendMail"]>[0];
      const realSend = transport.sendMail.bind(transport) as (
        o: SendOpts,
      ) => Promise<unknown>;
      const skip = (opts: SendOpts): boolean => {
        const to = [opts?.to ?? []]
          .flat()
          .map((x) => (typeof x === "string" ? x : String(x?.address ?? "")));
        return to.length > 0 && to.every((x) => isPlaceholderEmail(x));
      };
      transport.sendMail = ((opts: SendOpts) => {
        if (skip(opts)) {
          this.logger.log("Skipped mail to an employee without e-post");
          return Promise.resolve({ skipped: true });
        }
        return realSend(opts);
      }) as Transporter["sendMail"];
    } else {
      this.logger.warn(
        "SMTP is not configured. Worker verification emails will be logged only.",
      );
    }
  }

  // Whether SMTP is wired up (used by the system-status panel).
  isConfigured(): boolean {
    return this.transporter !== null;
  }

  // Send a one-off diagnostic email so an admin can confirm SMTP works right
  // after setting the secrets. Throws if not configured or the send fails.
  async sendTestEmail(to: string): Promise<void> {
    if (!this.transporter) {
      throw new Error("SMTP is not configured");
    }
    await this.transporter.sendMail({
      from: this.getFromAddress(),
      to,
      subject: "ByggExp — test email",
      text: "This is a test email from ByggExp. SMTP is working correctly.",
      html: "<p>This is a test email from <strong>ByggExp</strong>. SMTP is working correctly.</p>",
    });
  }

  // Send an already-rendered HTML mail (newsletter test sends). Throws if SMTP
  // is not configured so the caller can surface the reason to the admin.
  async sendHtmlEmail(params: {
    to: string;
    subject: string;
    html: string;
    text: string;
    replyTo?: string;
    attachments?: {
      filename: string;
      content: Buffer | string;
      contentType?: string;
    }[];
  }): Promise<void> {
    if (!this.transporter) {
      throw new Error("SMTP is not configured");
    }
    await this.transporter.sendMail({
      from: this.getFromAddress(),
      to: params.to,
      subject: params.subject,
      html: params.html,
      text: params.text,
      ...(params.replyTo ? { replyTo: params.replyTo } : {}),
      ...(params.attachments?.length
        ? { attachments: params.attachments }
        : {}),
    });
  }

  private getFromAddress(): string {
    const address =
      this.configService.get<string>("SMTP_FROM") ||
      this.configService.get<string>("SMTP_USER") ||
      "noreply@byggexp.se";
    // Show a friendly sender name ("ByggExp") unless one is already provided.
    if (address.includes("<") || address.includes('"')) {
      return address;
    }
    return `"ByggExp" <${address}>`;
  }

  private getApiPublicUrl(): string {
    const configured =
      this.configService.get<string>("API_PUBLIC_URL") ||
      this.configService.get<string>("APP_PUBLIC_URL");

    if (configured) {
      return configured.replace(/\/$/, "");
    }

    const port = this.configService.get<string>("PORT") || "3000";
    return `http://localhost:${port}`;
  }

  // Public URL of the admin web app (where the invite acceptance page lives).
  private getWebAppUrl(): string {
    const configured =
      this.configService.get<string>("WEB_APP_URL") ||
      this.configService.get<string>("ADMIN_APP_URL");
    if (configured) {
      return configured.replace(/\/$/, "");
    }
    return "http://localhost:5173";
  }

  // The BYGGEXP logo, embedded as a CID attachment so it renders inline in every
  // email client (base64/data: URIs get stripped by Gmail/Outlook). Returns null
  // if the asset is missing so sends still work.
  private logoAttachment(): {
    filename: string;
    path: string;
    cid: string;
  } | null {
    const logoPath = join(process.cwd(), "assets", "email-logo.png");
    if (!existsSync(logoPath)) {
      return null;
    }
    return { filename: "byggexp-logo.png", path: logoPath, cid: "byggexplogo" };
  }

  // White logo shown instead of the navy one when the mail client is in dark mode.
  private logoWhiteAttachment(): {
    filename: string;
    path: string;
    cid: string;
  } | null {
    const logoPath = join(process.cwd(), "assets", "email-logo-white.png");
    if (!existsSync(logoPath)) {
      return null;
    }
    return {
      filename: "byggexp-logo-white.png",
      path: logoPath,
      cid: "byggexplogowhite",
    };
  }

  // Wrap an email body in a branded shell: centered logo header on a light card.
  // Dark mode: clients that honour prefers-color-scheme (Apple Mail, Outlook
  // apps) or tag inverted mails with data-ogsc/data-ogsb (Outlook) get a dark
  // card, light text and the white logo instead of an auto-inverted mix.
  private brandedHtml(innerHtml: string): string {
    const hasLogo = this.logoAttachment() !== null;
    const hasWhiteLogo = this.logoWhiteAttachment() !== null;
    const logo = hasLogo
      ? `<img class="bx-logo" src="cid:byggexplogo" alt="ByggExp" width="150" style="width:150px;max-width:150px;height:auto;display:inline-block;" />` +
        (hasWhiteLogo
          ? `<!--[if !mso]><!--><img class="bx-logo-dark" src="cid:byggexplogowhite" alt="ByggExp" width="150" style="display:none;width:0;max-height:0;overflow:hidden;" /><!--<![endif]-->`
          : "")
      : `<span class="bx-text" style="font-size:22px;font-weight:800;letter-spacing:1px;color:#052d50;">BYGGEXP</span>`;
    const dark = (p: string) => `
      ${p}.bx-outer { background:#0d131a !important; }
      ${p}.bx-card { background:#18212c !important; }
      ${p}.bx-body, ${p}.bx-body p, ${p}.bx-body span, ${p}.bx-body strong, ${p}.bx-text { color:#e8eef5 !important; }
      ${p}.bx-body .bx-muted, ${p}.bx-foot { color:#93a3b5 !important; }`;
    const darkLogo = (p: string) =>
      hasWhiteLogo
        ? `
      ${p}.bx-logo { display:none !important; }
      ${p}.bx-logo-dark { display:inline-block !important; width:150px !important; max-height:none !important; }`
        : "";
    return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta name="color-scheme" content="light dark" />
    <meta name="supported-color-schemes" content="light dark" />
    <style>
      :root { color-scheme: light dark; supported-color-schemes: light dark; }
      @media (prefers-color-scheme: dark) {${dark("")}${darkLogo("")}
      }${dark("[data-ogsc] ")}${darkLogo("[data-ogsc] ")}${dark("[data-ogsb] ")}
    </style>
  </head>
  <body class="bx-outer" style="margin:0;padding:0;background:#eef4fb;">
    <table class="bx-outer" role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#eef4fb;">
      <tr><td align="center" style="padding:48px 16px 0;">
        <table class="bx-card" role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#ffffff;border-radius:16px;overflow:hidden;">
          <tr><td align="center" style="padding:32px 24px 8px;">${logo}</td></tr>
          <tr><td class="bx-body" style="padding:8px 32px 32px;font-family:Arial,Helvetica,sans-serif;color:#052d50;font-size:15px;line-height:1.55;">
            ${innerHtml}
          </td></tr>
        </table>
        <div class="bx-foot" style="max-width:480px;padding:16px;font-family:Arial,Helvetica,sans-serif;color:#8a97a8;font-size:12px;line-height:16px;text-align:center;">© ByggExp</div>
      </td></tr>
    </table>
  </body>
</html>`;
  }

  // Attachments array carrying the inline logo (empty if the asset is missing).
  private brandedAttachments(): Array<{
    filename: string;
    path: string;
    cid: string;
  }> {
    return [this.logoAttachment(), this.logoWhiteAttachment()].filter(
      (a): a is { filename: string; path: string; cid: string } => a !== null,
    );
  }

  // Invite the recipient to set up a company's admin account. No password —
  // they create their own on the acceptance page; no User exists until then.
  async sendCompanyInviteEmail(
    email: string,
    companyName: string,
    token: string,
    lang: string = "sv",
  ): Promise<void> {
    const acceptUrl = `${this.getWebAppUrl()}/invite?token=${encodeURIComponent(token)}`;
    const l = this.resolveMailLang(lang);
    const plainName = companyName || COMPANY_FALLBACK[l];
    const name = this.escapeHtml(plainName);
    const copy = companyInviteCopy[l]({ name, plainName });
    const subject = copy.subject;
    const text = [copy.intro, "", copy.open, acceptUrl, "", copy.expires].join(
      "\n",
    );
    const html = `
      <p>${copy.introHtml}</p>
      <p>${copy.open}</p>
      <p><a href="${acceptUrl}">${copy.link}</a></p>
      <p>${copy.expires}</p>
    `;

    if (!this.transporter) {
      this.logger.log(
        `Company invite for ${email} (${companyName}): ${acceptUrl}`,
      );
      return;
    }

    await this.transporter.sendMail({
      from: this.getFromAddress(),
      to: email,
      subject,
      text,
      html,
    });
  }

  private getEnvNotifyRecipients(): string[] {
    return (
      this.configService.get<string>("DEMO_REQUEST_RECIPIENTS") ||
      this.configService.get<string>("DEMO_REQUEST_RECIPIENT") ||
      "870717ag@gmail.com"
    )
      .split(",")
      .map((recipient) => recipient.trim())
      .filter(Boolean);
  }

  // Owner notices (new trial, demo request, unanswered leads) go to the list
  // the superadmin keeps in Profile; until it is saved once, to the env list.
  async getDemoRequestRecipients(): Promise<string[]> {
    const doc = await this.notifyModel
      ?.findOne({ key: "main" })
      .lean()
      .catch(() => null);
    return doc ? doc.emails : this.getEnvNotifyRecipients();
  }

  async setNotifyRecipients(emails: string[]): Promise<string[]> {
    if (!this.notifyModel) return this.getEnvNotifyRecipients();
    const clean = [
      ...new Set(
        (emails || []).map((e) =>
          String(e || "")
            .trim()
            .toLowerCase(),
        ),
      ),
    ].filter((e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e));
    await this.notifyModel.updateOne(
      { key: "main" },
      { $set: { emails: clean } },
      { upsert: true },
    );
    return clean;
  }

  // Normalise a language/country hint to a supported mail language. Accepts a
  // language code ("sv"/"nb"/"en") or an ISO country code ("SE"/"NO"); anything
  // unknown falls back to Swedish, the product's home market.
  private resolveMailLang(hint?: string): MailLang {
    const h = (hint || "").toLowerCase();
    if (h === "no" || h === "nn") return "nb"; // mobile uses "no", mail uses "nb"
    if (h === "gb" || h === "us") return "en";
    return (MAIL_LANGS as string[]).includes(h) ? (h as MailLang) : "sv";
  }

  private escapeHtml(value: string): string {
    return value
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  async sendUserInviteEmail(
    email: string,
    name: string,
    token: string,
    roleLabel: string,
    lang: string = "sv",
  ): Promise<{ sent: boolean; to: string; messageId?: string }> {
    const verificationUrl = `${this.getApiPublicUrl()}/auth/verify-email?token=${encodeURIComponent(token)}`;
    const l = this.resolveMailLang(lang);
    const copy = inviteCopy[l]({ name, roleLabel });
    const subject = copy.subject;
    const text = [
      copy.hi,
      "",
      copy.invited,
      "",
      copy.open,
      verificationUrl,
      "",
      copy.later,
      copy.expires,
    ].join("\n");

    const html = `
      <p>${copy.hi}</p>
      <p>${copy.invited}</p>
      <p>${copy.open}</p>
      <p><a href="${verificationUrl}">${copy.link}</a></p>
      <p>${copy.later}</p>
      <p>${copy.expires}</p>
    `;

    if (!this.transporter) {
      this.logger.log(
        `User invite email for ${email} (${roleLabel}): ${verificationUrl}`,
      );
      return { sent: false, to: email };
    }

    const info = await this.transporter.sendMail({
      from: this.getFromAddress(),
      to: email,
      subject,
      text,
      html,
    });
    return { sent: true, to: email, messageId: info?.messageId };
  }

  // Sent when a company invite is accepted. The invite link works once, so this
  // is the mail to keep: the permanent sign-in page, the login, the apps.
  async sendAccountReadyEmail(opts: {
    email: string;
    name: string;
    companyName: string;
    lang?: string;
  }): Promise<void> {
    const l = this.resolveMailLang(opts.lang);
    const copy = accountReadyCopy[l];
    // The way in is printed as the full address, not a button, so it can be
    // copied and kept (owner 18.11).
    const loginUrl = `${this.getWebAppUrl()}/login`;
    const appStore = "https://apps.apple.com/app/id6748280779";
    const playStore =
      "https://play.google.com/store/apps/details?id=se.byggexp.app";
    const plainCompany = opts.companyName || COMPANY_FALLBACK[l];
    const greeting = [copy.hello, opts.name].filter(Boolean).join(" ");
    const text = [
      `${greeting},`,
      "",
      copy.ready(plainCompany),
      copy.how,
      "",
      `${copy.login}: ${opts.email}`,
      `${copy.button}: ${loginUrl}`,
      "",
      `${copy.apps}:`,
      `iPhone: ${appStore}`,
      `Android: ${playStore}`,
      "",
      copy.keep,
    ].join("\n");
    const html = this.brandedHtml(`
      <p style="margin:0 0 12px;">${this.escapeHtml(greeting)},</p>
      <p style="margin:0 0 12px;">${copy.ready(`<strong>${this.escapeHtml(plainCompany)}</strong>`)}</p>
      <p style="margin:0 0 12px;">${copy.how}</p>
      <p style="margin:0 0 20px;">${copy.login}: <strong>${this.escapeHtml(opts.email)}</strong></p>
      <p style="margin:0 0 20px;">${copy.button}:<br><a href="${loginUrl}" style="color:#3183ff;font-weight:600;">${loginUrl}</a></p>
      <p style="margin:0 0 12px;">${copy.apps}: <a href="${appStore}">iPhone</a> · <a href="${playStore}">Android</a></p>
      <p class="bx-muted" style="margin:0;color:#6b8199;font-size:13px;">${copy.keep}</p>
    `);

    if (!this.transporter) {
      this.logger.log(`Account ready for ${opts.email}: ${loginUrl}`);
      return;
    }

    await this.transporter.sendMail({
      from: this.getFromAddress(),
      to: opts.email,
      subject: copy.subject,
      text,
      html,
      attachments: this.brandedAttachments(),
    });
  }

  // Sent right after a company self-registers from the mobile app. Delivers
  // both access paths: a 6-digit code to sign in on the app, and a one-click
  // link into the web admin panel. Also states the trial terms.
  async sendCompanyWelcomeEmail(opts: {
    email: string;
    name: string;
    companyName: string;
    trialDays: number;
    maxUsers: number;
    /** Regular trial: shown as "10 arbetare + 2 admin" instead of a total. */
    workers?: number;
    admins?: number;
  }): Promise<void> {
    // First emails to OUR customer (the company admin) are Swedish-first.
    const adminLink = this.getWebAppUrl();
    const seats =
      opts.workers && opts.admins
        ? `${opts.workers} arbetare + ${opts.admins} admin`
        : `upp till ${opts.maxUsers} användare`;
    const name = this.escapeHtml(opts.name || "där");
    const companyName = this.escapeHtml(opts.companyName || "ditt företag");
    const subject = "Välkommen till ByggExp — din provperiod har börjat";
    const text = [
      `Hej ${opts.name || "där"},`,
      "",
      `Ditt företag ${opts.companyName || ""} är uppsatt på ByggExp och din ${opts.trialDays} dagar långa gratis provperiod har börjat (${seats}).`,
      "",
      "Logga in i mobilappen och i webbadmin med din e-post och lösenordet du valde.",
      "",
      `Öppna webbadmin här: ${adminLink}`,
      "",
      "Välkommen ombord!",
    ].join("\n");
    const html = this.brandedHtml(`
      <p style="margin:0 0 12px;">Hej ${name},</p>
      <p style="margin:0 0 12px;">Ditt företag <strong>${companyName}</strong> är uppsatt på <strong>ByggExp</strong> och din <strong>${opts.trialDays} dagar långa gratis provperiod</strong> har börjat (<strong>${seats}</strong>).</p>
      <p style="margin:0 0 20px;">Logga in i mobilappen och i webbadmin med din e-post och lösenordet du valde vid registreringen.</p>
      <p style="margin:0 0 20px;"><a href="${adminLink}" style="display:inline-block;text-align:center;background:#3183ff;color:#ffffff;text-decoration:none;padding:14px 22px;border-radius:24px;font-weight:600;">Logga in i webbadmin</a></p>
      <p style="margin:0;">Välkommen ombord!</p>
    `);

    if (!this.transporter) {
      this.logger.log(`Company welcome for ${opts.email}: admin=${adminLink}`);
      return;
    }

    await this.transporter.sendMail({
      from: this.getFromAddress(),
      to: opts.email,
      subject,
      text,
      html,
      attachments: this.brandedAttachments(),
    });
  }

  // Second mail after a self-serve trial starts (sent right after the welcome
  // mail): app links + the "Kom igång" videos. Text = Alexander's own
  // onboarding mail ("ByggExp - Onboarding", 2026-11-17); replies go to him.
  // Factual only — no sales lines (owner rule for client mails).
  async sendTrialOnboardingEmail(opts: {
    email: string;
    name: string;
  }): Promise<void> {
    const first = (opts.name || "").trim().split(/\s+/)[0] || "";
    const adminLink = this.getWebAppUrl();
    const subject = "ByggExp - Onboarding";
    const videos = TRIAL_ONBOARDING_VIDEOS;
    const text = [
      `Hej${first ? ` ${first}` : ""}!`,
      "",
      "Tack för att du vill testa ByggExp – nu är ditt konto klart. Logga in med din e-post och lösenordet du valde: på datorn på " +
        adminLink +
        ", i mobilen i appen.",
      "",
      "Just nu utvecklar vi aktivt nya funktioner. Om du upptäcker något som inte fungerar som det ska, hör gärna av dig till oss. Skicka också gärna dina önskemål om hur befintliga funktioner kan bli enklare att använda, så fixar vi det.",
      "",
      "Ladda ner appen",
      `iPhone: ${TRIAL_APP_LINKS.ios}`,
      `Android: ${TRIAL_APP_LINKS.android}`,
      "",
      "Kom igång – korta videor, steg för steg",
      "Vi har gjort en kort videoserie som visar allt du behöver för att komma igång.",
      "",
      ...videos.flatMap((v, i) => [`${i + 1}. ${v.intro}`, v.url, ""]),
      "Lycka till!",
      "",
      ...TRIAL_SIGNATURE,
    ].join("\n");
    const link = (href: string, label: string) =>
      `<a href="${href}" style="color:#3183ff;">${this.escapeHtml(label)}</a>`;
    const html = this.brandedHtml(`
      <p style="margin:0 0 12px;">Hej${first ? ` ${this.escapeHtml(first)}` : ""}!</p>
      <p style="margin:0 0 12px;">Tack för att du vill testa ByggExp – nu är ditt konto klart. Logga in med din e-post och lösenordet du valde: på datorn på ${link(adminLink, adminLink.replace(/^https?:\/\//, ""))}, i mobilen i appen.</p>
      <p style="margin:0 0 20px;">Just nu utvecklar vi aktivt nya funktioner. Om du upptäcker något som inte fungerar som det ska, hör gärna av dig till oss. Skicka också gärna dina önskemål om hur befintliga funktioner kan bli enklare att använda, så fixar vi det.</p>
      <p style="margin:0 0 6px;"><strong>Ladda ner appen</strong></p>
      <p style="margin:0 0 20px;">iPhone: ${link(TRIAL_APP_LINKS.ios, "App Store")}<br />Android: ${link(TRIAL_APP_LINKS.android, "Google Play")}</p>
      <p style="margin:0 0 6px;"><strong>Kom igång – korta videor, steg för steg</strong></p>
      <p style="margin:0 0 12px;">Vi har gjort en kort videoserie som visar allt du behöver för att komma igång.</p>
      ${videos
        .map(
          (v, i) =>
            `<p style="margin:0 0 12px;">${i + 1}. ${this.escapeHtml(v.intro)}<br />${link(v.url, v.title)}</p>`,
        )
        .join("")}
      <p style="margin:8px 0 16px;">Lycka till!</p>
      <p style="margin:0;">${TRIAL_SIGNATURE.map((l) => this.escapeHtml(l)).join("<br />")}</p>
    `);

    if (!this.transporter) {
      this.logger.log(`Trial onboarding mail for ${opts.email} (no SMTP)`);
      return;
    }

    await this.transporter.sendMail({
      from: this.getFromAddress(),
      to: opts.email,
      replyTo: TRIAL_REPLY_TO,
      subject,
      text,
      html,
      attachments: this.brandedAttachments(),
    });
  }

  // Tells the owner a company started a trial on its own (site button).
  async sendTrialStartedNotice(opts: {
    email: string;
    name: string;
    companyName: string;
    trialEndsAt: Date;
  }): Promise<void> {
    if (!this.transporter) return;
    const end = opts.trialEndsAt.toLocaleDateString("sv-SE", {
      timeZone: "Europe/Stockholm",
    });
    const rows = [
      `Företag: ${opts.companyName}`,
      `Namn: ${opts.name}`,
      `E-post: ${opts.email}`,
      `Provperiod till: ${end}`,
    ];
    for (const to of await this.getDemoRequestRecipients())
      await this.transporter.sendMail({
        from: this.getFromAddress(),
        to,
        replyTo: opts.email,
        subject: `Ny provperiod: ${opts.companyName}`,
        text: rows.join("\n"),
        html: `<p>${rows.map((r) => this.escapeHtml(r)).join("<br />")}</p>`,
      });
  }

  // Sent at sign-up step 1: a link the user clicks to confirm their email. The
  // account is created only when the link is opened, and the app signs them in
  // automatically via the deep link (same mechanism as worker invites).
  async sendCompanyVerificationEmail(
    email: string,
    name: string,
    token: string,
  ): Promise<void> {
    // First email to OUR customer at sign-up — Swedish-first.
    const confirmUrl = `${this.getApiPublicUrl()}/auth/register-company/confirm?token=${encodeURIComponent(token)}`;
    const safeName = this.escapeHtml(name || "där");
    const subject = "Bekräfta din e-post för att slutföra ditt ByggExp-konto";
    const text = [
      `Hej ${name || "där"},`,
      "",
      "Öppna länken nedan för att bekräfta din e-post och slutföra skapandet av ditt ByggExp-konto — du loggas in automatiskt:",
      confirmUrl,
      "",
      "Sedan jobbar du på webben eller i ByggExp-appen (iPhone och Android).",
      "",
      "Denna länk går ut om 24 timmar. Om du inte begärde detta kan du ignorera mejlet.",
    ].join("\n");
    const html = this.brandedHtml(`
      <p style="margin:0 0 12px;">Hej ${safeName},</p>
      <p style="margin:0 0 20px;">Öppna länken nedan för att bekräfta din e-post och slutföra skapandet av ditt ByggExp-konto — du loggas in automatiskt:</p>
      <p style="margin:0 0 20px;"><a href="${confirmUrl}" style="display:inline-block;text-align:center;background:#3183ff;color:#ffffff;text-decoration:none;padding:14px 22px;border-radius:24px;font-weight:600;">Bekräfta e-post och skapa konto</a></p>
      <p style="margin:0 0 20px;">Sedan jobbar du på webben eller i ByggExp-appen (iPhone och Android).</p>
      <p class="bx-muted" style="color:#5a6b7d;font-size:13px;margin:0;">Denna länk går ut om 24 timmar. Om du inte begärde detta kan du ignorera mejlet.</p>
    `);

    if (!this.transporter) {
      this.logger.log(`Registration confirm for ${email}: ${confirmUrl}`);
      return;
    }

    await this.transporter.sendMail({
      from: this.getFromAddress(),
      to: email,
      subject,
      text,
      html,
      attachments: this.brandedAttachments(),
    });
  }

  // A "reset your password" link. Opens a web page where the user picks a new
  // password (works for both the admin panel and the app — they then sign in
  // with email + the new password).
  async sendPasswordResetEmail(
    email: string,
    name: string,
    token: string,
    lang: string = "sv",
  ): Promise<void> {
    const l = this.resolveMailLang(lang);
    // The page behind the link speaks the same language as this email.
    const resetUrl = `${this.getApiPublicUrl()}/auth/reset-password?token=${encodeURIComponent(token)}&lang=${l}`;
    const greetName = name || GREETING_FALLBACK[l];
    const copy = resetCopy[l]({ name: greetName });
    const subject = copy.subject;
    const text = [copy.hi, "", copy.intro, resetUrl, "", copy.expires].join(
      "\n",
    );
    const html = this.brandedHtml(`
      <p style="margin:0 0 12px;">${this.escapeHtml(copy.hi)}</p>
      <p style="margin:0 0 20px;">${copy.intro}</p>
      <p style="margin:0 0 20px;"><a href="${resetUrl}" style="display:inline-block;text-align:center;background:#3183ff;color:#ffffff;text-decoration:none;padding:14px 22px;border-radius:24px;font-weight:600;">${copy.button}</a></p>
      <p class="bx-muted" style="color:#5a6b7d;font-size:13px;margin:0;">${copy.expires}</p>
    `);

    if (!this.transporter) {
      this.logger.log(`Password reset for ${email}: ${resetUrl}`);
      return;
    }

    await this.transporter.sendMail({
      from: this.getFromAddress(),
      to: email,
      subject,
      text,
      html,
      attachments: this.brandedAttachments(),
    });
  }

  // A fresh 6-digit sign-in code for app re-login (requested from the app).
  async sendLoginCodeEmail(
    email: string,
    name: string,
    code: string,
    lang: string = "sv",
  ): Promise<void> {
    const l = this.resolveMailLang(lang);
    const greetName = name || GREETING_FALLBACK[l];
    const copy = loginCodeCopy[l]({ name: greetName });
    const subject = copy.subject;
    const text = [copy.hi, "", `${copy.intro} ${code}`, copy.expires].join(
      "\n",
    );
    const html = this.brandedHtml(`
      <p style="margin:0 0 8px;">${this.escapeHtml(copy.hi)}</p>
      <p style="margin:0 0 8px;">${copy.intro}</p>
      <p class="bx-text" style="font-size:30px;font-weight:700;letter-spacing:6px;margin:8px 0 16px;color:#052d50;">${this.escapeHtml(code)}</p>
      <p class="bx-muted" style="color:#5a6b7d;font-size:13px;margin:0;">${copy.expires}</p>
    `);

    if (!this.transporter) {
      this.logger.log(`Login code for ${email}: ${code}`);
      return;
    }

    await this.transporter.sendMail({
      from: this.getFromAddress(),
      to: email,
      subject,
      text,
      html,
      attachments: this.brandedAttachments(),
    });
  }

  async sendInvoiceEmail(
    to: string,
    opts: {
      invoiceNumber: string | number;
      senderName?: string;
      dueDate?: string;
      message?: string;
      pdf: Buffer;
      // Customer replies go to the sending company, not to our noreply.
      replyTo?: string;
      // "nb" for Norwegian sellers; omitted = Swedish (unchanged).
      lang?: "nb";
    },
  ): Promise<{ sent: boolean; to: string; messageId?: string }> {
    if (opts.lang === "nb")
      return this.sendNoDocumentEmail(to, "invoice", opts);
    const nr = String(opts.invoiceNumber);
    const subject = `Faktura ${nr}${opts.senderName ? ` — ${opts.senderName}` : ""}`;
    const text = [
      "Hej,",
      "",
      `Bifogat finner du faktura ${nr}${opts.senderName ? ` från ${opts.senderName}` : ""}.`,
      opts.dueDate ? `Förfallodatum: ${opts.dueDate}.` : "",
      opts.message || "",
      "",
      "Med vänliga hälsningar",
      opts.senderName || "",
    ]
      .filter((line, i, arr) => line !== "" || (arr[i - 1] !== "" && i !== 0))
      .join("\n");
    const html = `
      <p>Hej,</p>
      <p>Bifogat finner du <strong>faktura ${this.escapeHtml(nr)}</strong>${opts.senderName ? ` från <strong>${this.escapeHtml(opts.senderName)}</strong>` : ""}.</p>
      ${opts.dueDate ? `<p>Förfallodatum: ${this.escapeHtml(opts.dueDate)}.</p>` : ""}
      ${opts.message ? `<p>${this.escapeHtml(opts.message)}</p>` : ""}
      <p>Med vänliga hälsningar<br>${this.escapeHtml(opts.senderName || "")}</p>
    `;

    if (!this.transporter) {
      this.logger.log(
        `Invoice email for ${to} (faktura ${nr}) — SMTP not configured, skipped`,
      );
      return { sent: false, to };
    }

    const info = await this.transporter.sendMail({
      from: this.getFromAddress(),
      ...(opts.replyTo ? { replyTo: opts.replyTo } : {}),
      to,
      subject,
      text,
      html,
      attachments: [
        {
          filename: `faktura-${nr}.pdf`,
          content: opts.pdf,
          contentType: "application/pdf",
        },
      ],
    });
    return { sent: true, to, messageId: info?.messageId };
  }

  // Betalningspåminnelse for an overdue invoice. Always Swedish (customer-facing
  // outgoing comms). Includes the accrued dröjsmålsränta + påminnelseavgift and
  // the payment details so the customer can pay immediately. Inert-safe: logs and
  // returns { sent:false } when SMTP is not configured.
  async sendReminderEmail(
    to: string,
    opts: {
      invoiceNumber: string | number;
      senderName?: string;
      dueDate?: string;
      daysOverdue: number;
      principal: number;
      interest: number;
      interestRatePercent: number;
      fee: number;
      newTotal: number;
      ocr?: string;
      bankgiro?: string;
      plusgiro?: string;
      currency?: string;
      message?: string;
      pdf?: Buffer;
      // Customer replies go to the sending company, not to our noreply.
      replyTo?: string;
    },
  ): Promise<{ sent: boolean; to: string; messageId?: string }> {
    const nr = String(opts.invoiceNumber);
    const cur = opts.currency || "kr";
    const money = (v: number) =>
      `${new Intl.NumberFormat("sv-SE", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      }).format(Number(v) || 0)} ${cur}`;
    const subject = `Betalningspåminnelse — faktura ${nr}${opts.senderName ? ` — ${opts.senderName}` : ""}`;

    const payLine = opts.bankgiro
      ? `Bankgiro: ${opts.bankgiro}`
      : opts.plusgiro
        ? `Plusgiro: ${opts.plusgiro}`
        : "";

    const lines = [
      "Hej,",
      "",
      `Vi vill påminna om att faktura ${nr}${opts.dueDate ? ` med förfallodatum ${opts.dueDate}` : ""} ännu inte är betald${opts.daysOverdue > 0 ? ` (${opts.daysOverdue} dagar försenad)` : ""}.`,
      "",
      `Fakturabelopp: ${money(opts.principal)}`,
      opts.interest > 0
        ? `Dröjsmålsränta (${opts.interestRatePercent} %): ${money(opts.interest)}`
        : "",
      opts.fee > 0 ? `Påminnelseavgift: ${money(opts.fee)}` : "",
      `Att betala: ${money(opts.newTotal)}`,
      opts.ocr ? `OCR: ${opts.ocr}` : "",
      payLine,
      "",
      opts.message ||
        "Vänligen betala snarast. Har betalning redan skett kan du bortse från denna påminnelse.",
      "",
      "Med vänliga hälsningar",
      opts.senderName || "",
    ];
    const text = lines
      .filter((line, i, arr) => line !== "" || (arr[i - 1] !== "" && i !== 0))
      .join("\n");

    const html = `
      <p>Hej,</p>
      <p>Vi vill påminna om att <strong>faktura ${this.escapeHtml(nr)}</strong>${opts.dueDate ? ` med förfallodatum ${this.escapeHtml(opts.dueDate)}` : ""} ännu inte är betald${opts.daysOverdue > 0 ? ` (${opts.daysOverdue} dagar försenad)` : ""}.</p>
      <table style="border-collapse:collapse">
        <tr><td>Fakturabelopp:</td><td style="text-align:right;padding-left:16px">${this.escapeHtml(money(opts.principal))}</td></tr>
        ${opts.interest > 0 ? `<tr><td>Dröjsmålsränta (${this.escapeHtml(String(opts.interestRatePercent))} %):</td><td style="text-align:right;padding-left:16px">${this.escapeHtml(money(opts.interest))}</td></tr>` : ""}
        ${opts.fee > 0 ? `<tr><td>Påminnelseavgift:</td><td style="text-align:right;padding-left:16px">${this.escapeHtml(money(opts.fee))}</td></tr>` : ""}
        <tr><td><strong>Att betala:</strong></td><td style="text-align:right;padding-left:16px"><strong>${this.escapeHtml(money(opts.newTotal))}</strong></td></tr>
      </table>
      ${opts.ocr ? `<p>OCR: <strong>${this.escapeHtml(opts.ocr)}</strong></p>` : ""}
      ${payLine ? `<p>${this.escapeHtml(payLine)}</p>` : ""}
      <p>${this.escapeHtml(opts.message || "Vänligen betala snarast. Har betalning redan skett kan du bortse från denna påminnelse.")}</p>
      <p>Med vänliga hälsningar<br>${this.escapeHtml(opts.senderName || "")}</p>
    `;

    if (!this.transporter) {
      this.logger.log(
        `Reminder email for ${to} (faktura ${nr}) — SMTP not configured, skipped`,
      );
      return { sent: false, to };
    }

    const info = await this.transporter.sendMail({
      from: this.getFromAddress(),
      ...(opts.replyTo ? { replyTo: opts.replyTo } : {}),
      to,
      subject,
      text,
      html,
      attachments: opts.pdf
        ? [
            {
              filename: `faktura-${nr}.pdf`,
              content: opts.pdf,
              contentType: "application/pdf",
            },
          ]
        : [],
    });
    return { sent: true, to, messageId: info?.messageId };
  }

  // Norwegian (bokmål) cover e-mail for an invoice (faktura) or quote (tilbud)
  // sent by a Norwegian company. Dates in dd.mm.yyyy.
  private async sendNoDocumentEmail(
    to: string,
    kind: "invoice" | "offer",
    opts: {
      invoiceNumber?: string | number;
      offerNumber?: string | number;
      senderName?: string;
      dueDate?: string;
      validUntil?: string;
      message?: string;
      pdf: Buffer;
      replyTo?: string;
    },
  ): Promise<{ sent: boolean; to: string; messageId?: string }> {
    const isInvoice = kind === "invoice";
    const nr = String(isInvoice ? opts.invoiceNumber : opts.offerNumber);
    const word = isInvoice ? "faktura" : "tilbud";
    const Word = isInvoice ? "Faktura" : "Tilbud";
    const dateLine = isInvoice
      ? opts.dueDate
        ? `Forfallsdato: ${formatNoDate(opts.dueDate)}.`
        : ""
      : opts.validUntil
        ? `Gyldig til: ${formatNoDate(opts.validUntil)}.`
        : "";
    const from = opts.senderName ? ` fra ${opts.senderName}` : "";
    const subject = `${Word} ${nr}${opts.senderName ? ` — ${opts.senderName}` : ""}`;
    const text = [
      "Hei,",
      "",
      `Vedlagt finner du ${word} ${nr}${from}.`,
      dateLine,
      opts.message || "",
      "",
      "Med vennlig hilsen",
      opts.senderName || "",
    ]
      .filter((line, i, arr) => line !== "" || (arr[i - 1] !== "" && i !== 0))
      .join("\n");
    const html = `
      <p>Hei,</p>
      <p>Vedlagt finner du <strong>${word} ${this.escapeHtml(nr)}</strong>${opts.senderName ? ` fra <strong>${this.escapeHtml(opts.senderName)}</strong>` : ""}.</p>
      ${dateLine ? `<p>${this.escapeHtml(dateLine)}</p>` : ""}
      ${opts.message ? `<p>${this.escapeHtml(opts.message)}</p>` : ""}
      <p>Med vennlig hilsen<br>${this.escapeHtml(opts.senderName || "")}</p>
    `;

    if (!this.transporter) {
      this.logger.log(
        `${Word} email for ${to} (${word} ${nr}) — SMTP not configured, skipped`,
      );
      return { sent: false, to };
    }

    const info = await this.transporter.sendMail({
      from: this.getFromAddress(),
      ...(opts.replyTo ? { replyTo: opts.replyTo } : {}),
      to,
      subject,
      text,
      html,
      attachments: [
        {
          filename: `${word}-${nr}.pdf`,
          content: opts.pdf,
          contentType: "application/pdf",
        },
      ],
    });
    return { sent: true, to, messageId: info?.messageId };
  }

  // Tells the sending company that its offer / invoice / reminder did not
  // reach the customer (Brevo bounce, owner 12.12), so it can fix the address
  // and send again. Swedish; one short mail with a link to the list.
  async sendDeliveryFailedNotice(
    to: string,
    opts: {
      documentLabel: string; // «Offert 13», «Faktura 1042», «Påminnelse för faktura 1042»
      recipient: string;
      reason: string;
      path: string; // admin path of the list, e.g. /company/invoicing/offers
    },
  ): Promise<void> {
    if (!this.transporter) {
      this.logger.log(
        `Delivery failed notice for ${to}: ${opts.documentLabel} → ${opts.recipient} (${opts.reason})`,
      );
      return;
    }
    const url = `${this.getWebAppUrl()}${opts.path}`;
    const subject = `${opts.documentLabel} kom inte fram till ${opts.recipient}`;
    const text = [
      "Hej,",
      "",
      `${opts.documentLabel} som ni skickade till ${opts.recipient} kom inte fram.`,
      `Orsak: ${opts.reason}.`,
      "",
      "Kontrollera adressen och skicka igen:",
      url,
    ].join("\n");
    const html = this.brandedHtml(`
      <p style="margin:0 0 12px;">Hej,</p>
      <p style="margin:0 0 12px;"><strong>${this.escapeHtml(opts.documentLabel)}</strong> som ni skickade till <strong>${this.escapeHtml(opts.recipient)}</strong> kom inte fram.</p>
      <p style="margin:0 0 20px;">Orsak: ${this.escapeHtml(opts.reason)}.</p>
      <p style="margin:0 0 20px;"><a href="${url}" style="display:inline-block;text-align:center;background:#3183ff;color:#ffffff;text-decoration:none;padding:14px 22px;border-radius:24px;font-weight:600;">Kontrollera adressen och skicka igen</a></p>
    `);
    await this.transporter.sendMail({
      from: this.getFromAddress(),
      to,
      subject,
      text,
      html,
      attachments: this.brandedAttachments(),
    });
  }

  async sendOfferEmail(
    to: string,
    opts: {
      offerNumber: string | number;
      senderName?: string;
      validUntil?: string;
      message?: string;
      pdf: Buffer;
      // Customer replies go to the sending company, not to our noreply.
      replyTo?: string;
      // "nb" for Norwegian sellers; omitted = Swedish (unchanged).
      lang?: "nb";
    },
  ): Promise<{ sent: boolean; to: string; messageId?: string }> {
    if (opts.lang === "nb") return this.sendNoDocumentEmail(to, "offer", opts);
    const nr = String(opts.offerNumber);
    const subject = `Offert ${nr}${opts.senderName ? ` — ${opts.senderName}` : ""}`;
    const text = [
      "Hej,",
      "",
      `Bifogat finner du offert ${nr}${opts.senderName ? ` från ${opts.senderName}` : ""}.`,
      opts.validUntil ? `Giltig till: ${opts.validUntil}.` : "",
      opts.message || "",
      "",
      "Med vänliga hälsningar",
      opts.senderName || "",
    ]
      .filter((line, i, arr) => line !== "" || (arr[i - 1] !== "" && i !== 0))
      .join("\n");
    const html = `
      <p>Hej,</p>
      <p>Bifogat finner du <strong>offert ${this.escapeHtml(nr)}</strong>${opts.senderName ? ` från <strong>${this.escapeHtml(opts.senderName)}</strong>` : ""}.</p>
      ${opts.validUntil ? `<p>Giltig till: ${this.escapeHtml(opts.validUntil)}.</p>` : ""}
      ${opts.message ? `<p>${this.escapeHtml(opts.message)}</p>` : ""}
      <p>Med vänliga hälsningar<br>${this.escapeHtml(opts.senderName || "")}</p>
    `;

    if (!this.transporter) {
      this.logger.log(
        `Offer email for ${to} (offert ${nr}) — SMTP not configured, skipped`,
      );
      return { sent: false, to };
    }

    const info = await this.transporter.sendMail({
      from: this.getFromAddress(),
      ...(opts.replyTo ? { replyTo: opts.replyTo } : {}),
      to,
      subject,
      text,
      html,
      attachments: [
        {
          filename: `offert-${nr}.pdf`,
          content: opts.pdf,
          contentType: "application/pdf",
        },
      ],
    });
    return { sent: true, to, messageId: info?.messageId };
  }

  // Route control on a «Resa» order (owner 05.12): the driver left the planned
  // route's corridor, or came back. Same words as the push. Log-only when
  // SMTP is unconfigured.
  async sendTripRouteAlertEmail(
    to: string | string[],
    opts: {
      subject: string;
      line: string;
      latitude?: number | null;
      longitude?: number | null;
    },
  ): Promise<void> {
    const recipients = (Array.isArray(to) ? to : [to])
      .map((address) => String(address || "").trim())
      .filter(Boolean);
    if (!recipients.length) return;
    const hasPoint =
      Number.isFinite(Number(opts.latitude)) &&
      Number.isFinite(Number(opts.longitude));
    const mapUrl = hasPoint
      ? `https://www.google.com/maps?q=${Number(opts.latitude)},${Number(opts.longitude)}`
      : "";
    const text = mapUrl ? `${opts.line}\n\nKarta: ${mapUrl}` : opts.line;
    const html =
      `<p>${this.escapeHtml(opts.line)}</p>` +
      (mapUrl
        ? `<p><a href="${this.escapeHtml(mapUrl)}">Visa på kartan</a></p>`
        : "");

    if (!this.transporter) {
      this.logger.log(
        `Trip route alert (SMTP off) → ${recipients.join(", ")}: ${opts.line}`,
      );
      return;
    }

    await this.transporter.sendMail({
      from: this.getFromAddress(),
      to: recipients,
      subject: opts.subject,
      text,
      html,
    });
  }

  // Expiry reminder for an employee certificate. Mirrors the push copy sent by
  // CertificateRemindersService so the two channels read the same. Recipients are
  // the company admin(s) and (optionally) the certificate holder. Log-only when
  // SMTP is unconfigured, so the cron is safe to call before SMTP is wired up.
  async sendCertificateReminderEmail(
    to: string | string[],
    opts: {
      holderName: string;
      certName: string;
      daysLeft: number;
      expiresAt?: Date | string | null;
    },
  ): Promise<void> {
    const recipients = (Array.isArray(to) ? to : [to])
      .map((address) => String(address || "").trim())
      .filter(Boolean);
    if (!recipients.length) return;

    const certName = opts.certName || "Certifikat";
    const holder = opts.holderName || "Anställd";
    const when =
      opts.daysLeft < 0
        ? `gick ut för ${Math.abs(opts.daysLeft)} dagar sedan`
        : opts.daysLeft === 0
          ? "går ut idag"
          : `går ut om ${opts.daysLeft} dagar`;
    const dateStr = opts.expiresAt
      ? new Date(opts.expiresAt).toISOString().slice(0, 10)
      : "";
    const subject =
      opts.daysLeft < 0 ? "Certifikat utgånget" : "Certifikat går snart ut";
    const line = `${holder} — certifikatet ${certName} ${when}${dateStr ? ` (${dateStr})` : ""}.`;
    const text = line;
    const html = `<p>${this.escapeHtml(holder)} — certifikatet <strong>${this.escapeHtml(certName)}</strong> ${this.escapeHtml(when)}${dateStr ? ` (${this.escapeHtml(dateStr)})` : ""}.</p>`;

    if (!this.transporter) {
      this.logger.log(
        `Certificate reminder (SMTP off) → ${recipients.join(", ")}: ${line}`,
      );
      return;
    }

    await this.transporter.sendMail({
      from: this.getFromAddress(),
      to: recipients,
      subject,
      text,
      html,
    });
  }

  async sendDemoRequestEmail(payload: DemoRequestPayload): Promise<void> {
    const recipients = await this.getDemoRequestRecipients();
    const source = payload.source?.trim() || "byggexp.se";
    const message = payload.message?.trim();
    const channel = payload.channel?.trim();
    const subject = `New demo request from ${source}`;
    const text = [
      `New demo request submitted from ${source}`,
      "",
      `Name: ${payload.name}`,
      `Email: ${payload.email}`,
      `Phone: ${payload.phone}`,
      ...(channel ? [`Came from: ${channel}`] : []),
      ...(message ? ["", `Message: ${message}`] : []),
    ].join("\n");
    const html = `
      <p>New demo request submitted from <strong>${this.escapeHtml(source)}</strong>.</p>
      <p><strong>Name:</strong> ${this.escapeHtml(payload.name)}</p>
      <p><strong>Email:</strong> ${this.escapeHtml(payload.email)}</p>
      <p><strong>Phone:</strong> ${this.escapeHtml(payload.phone)}</p>
      ${channel ? `<p><strong>Came from:</strong> ${this.escapeHtml(channel)}</p>` : ""}
      ${message ? `<p><strong>Message:</strong> ${this.escapeHtml(message)}</p>` : ""}
    `;

    if (!this.transporter || recipients.length === 0) {
      const reason = !this.transporter
        ? "SMTP is not configured"
        : "DEMO_REQUEST_RECIPIENTS is not configured";
      this.logger.warn(`${reason}. Demo request email will be logged only.`);
      this.logger.log(
        `Demo request: ${payload.name} <${payload.email}> | phone: ${payload.phone}`,
      );
      return;
    }

    await this.transporter.sendMail({
      from: this.getFromAddress(),
      to: recipients,
      replyTo: payload.email,
      subject,
      text,
      html,
    });
  }
}
