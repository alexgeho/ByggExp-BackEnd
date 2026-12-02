import {
  Controller,
  Post,
  Body,
  Get,
  Query,
  Res,
  Req,
  BadRequestException,
} from "@nestjs/common";
import type { Request, Response } from "express";
import { AuthService, WEB_ADMIN_ROLES } from "./auth.service";
import { CreateUserDto } from "../users/dto/create-user.dto";
import { RegisterCompanyPublicDto } from "./dto/register-company-public.dto";
import { Public } from "../common/decorators/public.decorator";
import {
  invitePageCopy,
  authPageCopy,
  resolveMailLang,
  type MailLang,
} from "../mail/email-copy";

// Best-effort page language for pages without a stored user language (company
// sign-up confirm, app-store fallback): the browser's Accept-Language header,
// resolved to one of our supported languages (defaults to sv).
export function langFromReq(req?: {
  headers?: Record<string, unknown>;
}): MailLang {
  const raw = String(req?.headers?.["accept-language"] || "");
  const first = raw.split(",")[0]?.trim().split("-")[0] || "";
  return resolveMailLang(first);
}

const apiBase = () =>
  (process.env.API_PUBLIC_URL || "https://api.byggexp.se").replace(/\/+$/, "");

// A page that deep-links into the app to finish sign-in with a magic code.
// Shared by verify-email (worker invites) and register-company/confirm.
// The button is a Universal Link (iOS) / App Link (Android): tapping
// https://<api>/app/magic?code=… opens the app natively when installed; when
// it's not, the browser loads that URL and GET /app/magic serves the install
// fallback. The JS below is a best-effort custom-scheme open for the case where
// the user is already sitting on this page right after confirming.
function magicRedirectHtml(magicLoginCode: string, lang: MailLang): string {
  const c = authPageCopy[lang]();
  const encodedCode = encodeURIComponent(magicLoginCode);
  const magicUrl = `byggexp://auth/magic?code=${encodedCode}`;
  const androidIntentUrl = `intent://auth/magic?code=${encodedCode}#Intent;scheme=byggexp;package=se.byggexp.app;end`;
  const universalUrl = `${apiBase()}/app/magic?code=${encodedCode}`;
  return `<!DOCTYPE html>
<html lang="${lang}">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${c.confirmedTitle}</title>
    <style>
      body { font-family: Arial, sans-serif; background: #f5f7fa; color: #052d50; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 24px; }
      .card { background: #fff; border-radius: 16px; padding: 32px; max-width: 420px; box-shadow: 0 8px 24px rgba(5, 45, 80, 0.08); text-align: center; }
      h1 { font-size: 24px; margin: 0 0 12px; }
      p { margin: 0 0 20px; line-height: 1.5; color: #5a6b7d; }
      a.button { display: block; background: #0785f4; color: #fff; text-decoration: none; padding: 18px 20px; border-radius: 999px; font-weight: 700; font-size: 18px; margin: 0 0 12px; }
      .hint { font-size: 14px; margin-top: 4px; }
    </style>
  </head>
  <body>
    <div class="card">
      <h1>${c.confirmedTitle} ✅</h1>
      <p>${c.confirmedMessage}</p>
      <a class="button" href="${universalUrl}">${c.confirmedOpenApp}</a>
      <p class="hint">${c.confirmedHint}</p>
    </div>
    <script>
      (function () {
        var magicUrl = ${JSON.stringify(magicUrl)};
        var androidIntentUrl = ${JSON.stringify(androidIntentUrl)};
        var isAndroid = /Android/i.test(navigator.userAgent || '');
        // Best-effort auto-open via the custom scheme after the page renders,
        // for the case where the user is already on this page and the app is
        // installed. The button (Universal/App Link) is the reliable path.
        window.setTimeout(function () {
          try {
            window.location.href = isAndroid ? androidIntentUrl : magicUrl;
          } catch (e) {}
        }, 400);
      })();
    </script>
  </body>
</html>`;
}

// After a company sign-up is confirmed, let the new owner pick where to go:
// the mobile app (Universal Link → app, or install fallback) or the web admin
// (auto sign-in via /auth/web-magic). The magic code is single-use, so whichever
// button is tapped signs them in there.
function chooseDestinationHtml(magicLoginCode: string, lang: MailLang): string {
  const c = authPageCopy[lang]();
  const encodedCode = encodeURIComponent(magicLoginCode);
  const appUrl = `${apiBase()}/app/magic?code=${encodedCode}`;
  const adminUrl = `${apiBase()}/auth/web-magic?code=${encodedCode}`;
  return `<!DOCTYPE html>
<html lang="${lang}">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${c.destTitle}</title>
    <style>
      body { font-family: Arial, sans-serif; background: #f5f7fa; color: #052d50; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 24px; }
      .card { background: #fff; border-radius: 16px; padding: 32px; max-width: 420px; box-shadow: 0 8px 24px rgba(5, 45, 80, 0.08); text-align: center; }
      h1 { font-size: 24px; margin: 0 0 12px; }
      p { margin: 0 0 20px; line-height: 1.5; color: #5a6b7d; }
      a.button { display: block; background: #0785f4; color: #fff; text-decoration: none; padding: 18px 20px; border-radius: 999px; font-weight: 700; font-size: 18px; margin: 0 0 12px; }
      a.secondary { background: #eef4fb; color: #0785f4; }
    </style>
  </head>
  <body>
    <div class="card">
      <h1>${c.destTitle} ✅</h1>
      <p>${c.destQuestion}</p>
      <a class="button" id="app" href="${appUrl}">${c.destOpenApp}</a>
      <a class="button secondary" id="web" href="${adminUrl}">${c.destOpenWebAdmin}</a>
    </div>
    <script>
      (function () {
        // On a computer the mobile app can't open: lead with the web app.
        var ua = navigator.userAgent || '';
        var mobile = /Android|iPhone|iPad|iPod|Mobile/i.test(ua)
          || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
        if (mobile) { return; }
        var app = document.getElementById('app');
        var web = document.getElementById('web');
        web.className = 'button';
        app.className = 'button secondary';
        app.parentNode.insertBefore(web, app);
        // On a computer there is nothing to choose: straight into the web
        // admin (owner 18.11). The buttons stay as a fallback.
        window.location.replace(web.href);
      })();
    </script>
  </body>
</html>`;
}

// Fallback served at GET /app/magic when the browser actually loads the URL.
// This happens when the app is NOT installed, but ALSO when it IS installed and
// the Universal/App Link simply didn't fire (iOS does not trigger Universal
// Links when the URL is typed/pasted/reloaded in Safari, only when tapped from
// another app). So we lead with an "Open the app" deep link (custom scheme +
// Android intent) that works when the app is installed, and fall back to the
// store links below it.
export function appMagicFallbackHtml(lang: MailLang = "sv", code = ""): string {
  const c = authPageCopy[lang]();
  const appStore = "https://apps.apple.com/app/id6748280779";
  const playStore =
    "https://play.google.com/store/apps/details?id=se.byggexp.app";
  const encodedCode = encodeURIComponent(code || "");
  const deepLink = `byggexp://auth/magic?code=${encodedCode}`;
  const androidIntent = `intent://auth/magic?code=${encodedCode}#Intent;scheme=byggexp;package=se.byggexp.app;end`;
  const openAppButton = code
    ? `<a class="button primary" id="openApp" href="${deepLink}">${c.confirmedOpenApp}</a>`
    : "";
  return `<!DOCTYPE html>
<html lang="${lang}">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${c.fallbackTitle}</title>
    <style>
      body { font-family: Arial, sans-serif; background: #f5f7fa; color: #052d50; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 24px; }
      .card { background: #fff; border-radius: 16px; padding: 32px; max-width: 420px; box-shadow: 0 8px 24px rgba(5, 45, 80, 0.08); text-align: center; }
      h1 { font-size: 24px; margin: 0 0 12px; }
      p { margin: 0 0 20px; line-height: 1.5; color: #5a6b7d; }
      a.button { display: block; background: #eef4fb; color: #0785f4; text-decoration: none; padding: 16px 20px; border-radius: 16px; font-weight: 500; font-size: 17px; margin: 0 0 10px; }
      a.primary { background: #0785f4; color: #fff; font-weight: 700; }
      .divider { margin: 4px 0 14px; color: #9aa8b6; font-size: 13px; }
    </style>
  </head>
  <body>
    <div class="card">
      <h1>${c.fallbackTitle}</h1>
      ${openAppButton}
      <p>${c.fallbackBody}</p>
      <a class="button" href="${appStore}">${c.fallbackIos}</a>
      <a class="button" href="${playStore}">${c.fallbackAndroid}</a>
    </div>
    <script>
      (function () {
        var code = ${JSON.stringify(code || "")};
        if (!code) { return; }
        var isAndroid = /Android/i.test(navigator.userAgent || '');
        var appLink = isAndroid
          ? ${JSON.stringify(androidIntent)}
          : ${JSON.stringify(deepLink)};
        var store = isAndroid
          ? ${JSON.stringify(playStore)}
          : ${JSON.stringify(appStore)};
        // Point the visible "Open the app" button at the right link.
        var b = document.getElementById('openApp');
        if (b) { b.setAttribute('href', appLink); }
        // Auto: try to open the installed app immediately. If nothing happens
        // (the page stays visible ~2s), the app isn't installed → go to the
        // store. Backgrounding the page (app opened) throttles the timer, which
        // the elapsed-time check below detects, so we don't redirect then.
        var start = Date.now();
        var timer = setTimeout(function () {
          if (Date.now() - start < 2500) { window.location = store; }
        }, 2000);
        document.addEventListener('visibilitychange', function () {
          if (document.hidden) { clearTimeout(timer); }
        });
        window.location = appLink;
      })();
    </script>
  </body>
</html>`;
}

export function errorHtml(title: string, message: string): string {
  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${title}</title>
    <style>
      body { font-family: Arial, sans-serif; background: #f5f7fa; color: #052d50; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; }
      .card { background: #fff; border-radius: 16px; padding: 32px; max-width: 420px; box-shadow: 0 8px 24px rgba(5, 45, 80, 0.08); text-align: center; }
      h1 { font-size: 24px; margin: 0 0 12px; }
      p { margin: 0; line-height: 1.5; color: #5a6b7d; }
    </style>
  </head>
  <body>
    <div class="card"><h1>${title}</h1><p>${message}</p></div>
  </body>
</html>`;
}

// Step-2 page: after clicking the confirmation link, the user chooses a
// password here. Posts back to /auth/register-company/set-password.
function passwordFormHtml(
  token: string,
  lang: MailLang,
  error?: string,
): string {
  const safeToken = token.replace(/"/g, "&quot;");
  const c = authPageCopy[lang]();
  const f = invitePageCopy[lang]();
  return `<!DOCTYPE html>
<html lang="${lang}">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${c.confirmTitle}</title>
    <style>
      body { font-family: Arial, sans-serif; background: #eef4fb; color: #052d50; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 24px; }
      .card { background: #fff; border-radius: 16px; padding: 28px; max-width: 380px; width: 100%; box-shadow: 0 8px 24px rgba(5,45,80,.08); }
      h1 { font-size: 22px; margin: 0 0 6px; }
      p { margin: 0 0 18px; color: #5a6b7d; font-size: 14px; line-height: 1.4; }
      label { display: block; font-size: 12px; color: #052d50; margin: 12px 0 6px; }
      input { width: 100%; box-sizing: border-box; height: 46px; padding: 0 14px; border: 1px solid #e0e7ee; border-radius: 12px; font-size: 15px; }
      button { width: 100%; height: 48px; margin-top: 20px; border: 0; border-radius: 24px; background: #3183ff; color: #fff; font-size: 16px; font-weight: 600; cursor: pointer; }
      .err { color: #c62828; font-size: 13px; margin-bottom: 12px; }
    </style>
  </head>
  <body>
    <div class="card">
      <h1>${c.confirmTitle}</h1>
      <p>${c.confirmIntro}</p>
      ${error ? `<div class="err">${error}</div>` : ""}
      <form method="POST" action="/auth/register-company/set-password" onsubmit="return checkForm()">
        <input type="hidden" name="token" value="${safeToken}" />
        <input type="hidden" name="lang" value="${lang}" />
        <label for="password">${f.passwordLabel}</label>
        <input id="password" name="password" type="password" minlength="6" required placeholder="${f.passwordPlaceholder}" />
        <label for="confirm">${f.confirmLabel}</label>
        <input id="confirm" name="confirm" type="password" minlength="6" required placeholder="${f.confirmPlaceholder}" />
        <button type="submit">${c.confirmSubmit}</button>
      </form>
    </div>
    <script>
      var ERR_SHORT = ${JSON.stringify(f.errShort)};
      var ERR_MISMATCH = ${JSON.stringify(f.errMismatch)};
      function checkForm() {
        var p = document.getElementById('password').value;
        var c = document.getElementById('confirm').value;
        if (p.length < 6) { alert(ERR_SHORT); return false; }
        if (p !== c) { alert(ERR_MISMATCH); return false; }
        // One submit only: a second click arrives after the first already
        // created the account and used up the link → "link expired".
        if (window.__sent) return false;
        window.__sent = true;
        var b = document.querySelector('button[type=submit]');
        if (b) { b.disabled = true; b.style.opacity = '0.6'; }
        return true;
      }
    </script>
  </body>
</html>`;
}

// Invite activation page: the invited user clicks the emailed link and chooses
// a password here. Posts back to /auth/verify-email/set-password. From then on
// they sign in with their email + this password on BOTH the app and web admin —
// no more "forgot password" detour. The GET that renders this page changes no
// state, so email preview/Safe-Links prefetch is harmless.
function invitePasswordFormHtml(
  token: string,
  lang: MailLang,
  error?: string,
): string {
  const safeToken = token.replace(/"/g, "&quot;");
  const c = invitePageCopy[lang]();
  return `<!DOCTYPE html>
<html lang="${lang}">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${c.title}</title>
    <style>
      body { font-family: Arial, sans-serif; background: #eef4fb; color: #052d50; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 24px; }
      .card { background: #fff; border-radius: 16px; padding: 28px; max-width: 380px; width: 100%; box-shadow: 0 8px 24px rgba(5,45,80,.08); }
      h1 { font-size: 22px; margin: 0 0 6px; }
      p { margin: 0 0 18px; color: #5a6b7d; font-size: 14px; line-height: 1.4; }
      label { display: block; font-size: 12px; color: #052d50; margin: 12px 0 6px; }
      input { width: 100%; box-sizing: border-box; height: 46px; padding: 0 14px; border: 1px solid #e0e7ee; border-radius: 12px; font-size: 15px; }
      button { width: 100%; height: 48px; margin-top: 20px; border: 0; border-radius: 24px; background: #3183ff; color: #fff; font-size: 16px; font-weight: 600; cursor: pointer; }
      .err { color: #c62828; font-size: 13px; margin-bottom: 12px; }
    </style>
  </head>
  <body>
    <div class="card">
      <h1>${c.title}</h1>
      <p>${c.intro}</p>
      ${error ? `<div class="err">${error}</div>` : ""}
      <form method="POST" action="/auth/verify-email/set-password" onsubmit="return checkForm()">
        <input type="hidden" name="token" value="${safeToken}" />
        <label for="password">${c.passwordLabel}</label>
        <input id="password" name="password" type="password" minlength="6" required placeholder="${c.passwordPlaceholder}" />
        <label for="confirm">${c.confirmLabel}</label>
        <input id="confirm" name="confirm" type="password" minlength="6" required placeholder="${c.confirmPlaceholder}" />
        <button type="submit">${c.submit}</button>
      </form>
    </div>
    <script>
      var ERR_SHORT = ${JSON.stringify(c.errShort)};
      var ERR_MISMATCH = ${JSON.stringify(c.errMismatch)};
      function checkForm() {
        var p = document.getElementById('password').value;
        var c = document.getElementById('confirm').value;
        if (p.length < 6) { alert(ERR_SHORT); return false; }
        if (p !== c) { alert(ERR_MISMATCH); return false; }
        return true;
      }
    </script>
  </body>
</html>`;
}

// "Forgot password" page: the user picks a new password here after clicking the
// reset link. Posts back to /auth/reset-password/set.
function resetPasswordFormHtml(
  token: string,
  lang: MailLang,
  error?: string,
): string {
  const safeToken = token.replace(/"/g, "&quot;");
  const c = authPageCopy[lang]();
  const f = invitePageCopy[lang]();
  return `<!DOCTYPE html>
<html lang="${lang}">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${c.resetTitle}</title>
    <style>
      body { font-family: Arial, sans-serif; background: #eef4fb; color: #052d50; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 24px; }
      .card { background: #fff; border-radius: 16px; padding: 28px; max-width: 380px; width: 100%; box-shadow: 0 8px 24px rgba(5,45,80,.08); }
      h1 { font-size: 22px; margin: 0 0 6px; }
      p { margin: 0 0 18px; color: #5a6b7d; font-size: 14px; line-height: 1.4; }
      label { display: block; font-size: 12px; color: #052d50; margin: 12px 0 6px; }
      input { width: 100%; box-sizing: border-box; height: 46px; padding: 0 14px; border: 1px solid #e0e7ee; border-radius: 12px; font-size: 15px; }
      button { width: 100%; height: 48px; margin-top: 20px; border: 0; border-radius: 24px; background: #3183ff; color: #fff; font-size: 16px; font-weight: 600; cursor: pointer; }
      .err { color: #c62828; font-size: 13px; margin-bottom: 12px; }
    </style>
  </head>
  <body>
    <div class="card">
      <h1>${c.resetTitle}</h1>
      <p>${c.resetIntro}</p>
      ${error ? `<div class="err">${error}</div>` : ""}
      <form method="POST" action="/auth/reset-password/set" onsubmit="return checkForm()">
        <input type="hidden" name="token" value="${safeToken}" />
        <label for="password">${f.passwordLabel}</label>
        <input id="password" name="password" type="password" minlength="6" required placeholder="${f.passwordPlaceholder}" />
        <label for="confirm">${f.confirmLabel}</label>
        <input id="confirm" name="confirm" type="password" minlength="6" required placeholder="${f.confirmPlaceholder}" />
        <button type="submit">${c.resetSubmit}</button>
      </form>
    </div>
    <script>
      var ERR_SHORT = ${JSON.stringify(f.errShort)};
      var ERR_MISMATCH = ${JSON.stringify(f.errMismatch)};
      function checkForm() {
        var p = document.getElementById('password').value;
        var c = document.getElementById('confirm').value;
        if (p.length < 6) { alert(ERR_SHORT); return false; }
        if (p !== c) { alert(ERR_MISMATCH); return false; }
        return true;
      }
    </script>
  </body>
</html>`;
}

// Shown after a successful password reset. The web-admin link is admin-only —
// workers have no admin-panel access, so they never see it (they use the app).
// Phones get "Open the app"; a computer can't open the mobile app, so it gets
// a plain "Sign in" to the web app instead.
const MOBILE_UA = /Android|iPhone|iPad|iPod|Mobile/i;
export function isMobileUserAgent(ua: string | undefined): boolean {
  return MOBILE_UA.test(ua || "");
}

export function resetSuccessHtml(
  role: string | null,
  lang: MailLang,
  mobile = true,
): string {
  const c = authPageCopy[lang]();
  const appUrl = "byggexp://";
  const androidIntentUrl =
    "intent://#Intent;scheme=byggexp;package=se.byggexp.app;end";
  const loginUrl = "https://admin.byggexp.se/login";
  const isAdmin =
    role === "superadmin" || role === "companyAdmin" || role === "projectAdmin";
  const webAdminLink = isAdmin
    ? `<p><a class="secondary" href="${loginUrl}">${c.okWebAdmin}</a></p>`
    : "";
  return `<!DOCTYPE html>
<html lang="${lang}">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${c.okTitle}</title>
    <style>
      body { font-family: Arial, sans-serif; background: #f5f7fa; color: #052d50; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 24px; }
      .card { background: #fff; border-radius: 16px; padding: 32px; max-width: 420px; box-shadow: 0 8px 24px rgba(5, 45, 80, 0.08); text-align: center; }
      h1 { font-size: 24px; margin: 0 0 12px; }
      p { margin: 0 0 16px; line-height: 1.5; color: #5a6b7d; }
      a.button { display: inline-block; background: #0785f4; color: #fff; text-decoration: none; padding: 14px 20px; border-radius: 999px; font-weight: 600; }
      a.secondary { display: inline-block; margin-top: 16px; font-size: 13px; color: #5a6b7d; }
    </style>
  </head>
  <body>
    <div class="card">
      <h1>${c.okTitle}</h1>
      <div id="mobile"${mobile ? "" : ' style="display:none;"'}>
        <p>${c.okBody}</p>
        <a class="button" id="openIos" href="${appUrl}">${c.okOpenApp}</a>
        <a class="button" id="openAndroid" href="${androidIntentUrl}" style="display:none;">${c.okOpenApp}</a>
        ${webAdminLink}
      </div>
      <div id="desktop"${mobile ? ' style="display:none;"' : ""}>
        <p>${c.okBodyDesktop}</p>
        <a class="button" href="${loginUrl}">${c.okSignIn}</a>
      </div>
    </div>
    <script>
      (function () {
        var ua = navigator.userAgent || '';
        // iPadOS Safari reports itself as a Mac — spot it by touch support.
        var mobile = ${MOBILE_UA.toString()}.test(ua)
          || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
        document.getElementById('mobile').style.display = mobile ? '' : 'none';
        document.getElementById('desktop').style.display = mobile ? 'none' : '';
        if (/Android/i.test(ua)) {
          document.getElementById('openIos').style.display = 'none';
          document.getElementById('openAndroid').style.display = 'inline-block';
        }
      })();
    </script>
  </body>
</html>`;
}

@Public()
@Controller("auth")
export class AuthController {
  constructor(private authService: AuthService) {}

  @Post("register")
  register(@Body() createUserDto: CreateUserDto) {
    return this.authService.register(createUserDto);
  }

  // Step 1: validate + email a confirmation link (no company created yet).
  @Post("register-company")
  registerCompany(@Body() dto: RegisterCompanyPublicDto, @Req() req: Request) {
    return this.authService.registerCompany(
      dto,
      String(req.headers["user-agent"] || ""),
    );
  }

  // Step 2a: the user clicks the emailed link. Show the "choose a password"
  // page (the account is created when they submit it).
  @Get("register-company/confirm")
  async confirmRegistration(
    @Query("token") token: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    if (!token?.trim()) {
      throw new BadRequestException("Confirmation token is required");
    }
    // Company sign-up stores no per-user language yet → use the browser's.
    const lang = langFromReq(req);
    try {
      await this.authService.getPendingByToken(token.trim());
      res.status(200).type("html").send(passwordFormHtml(token.trim(), lang));
    } catch (error) {
      const message =
        error instanceof BadRequestException
          ? error.message
          : "This confirmation link is invalid or has expired. Please sign up again.";
      res
        .status(400)
        .type("html")
        .send(errorHtml("Confirmation failed", message));
    }
  }

  // Step 2b: the password form posts here. Create the account, then deep-link
  // into the app to sign them in automatically.
  @Post("register-company/set-password")
  async setRegistrationPassword(
    @Body() body: { token?: string; password?: string; lang?: string },
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const token = (body?.token || "").trim();
    const password = body?.password || "";
    const lang = langFromReq(req);
    if (!token) {
      res
        .status(400)
        .type("html")
        .send(errorHtml("Something went wrong", "Missing confirmation token."));
      return;
    }
    try {
      const { magicLoginCode } = await this.authService.completeRegistration(
        token,
        password,
      );
      res
        .status(200)
        .type("html")
        .send(chooseDestinationHtml(magicLoginCode, lang));
    } catch (error) {
      const message =
        error instanceof BadRequestException
          ? error.message
          : "Unable to create your account. Please try again.";
      // Re-show the form with the error so they can retry.
      res
        .status(400)
        .type("html")
        .send(passwordFormHtml(token, lang, message));
    }
  }

  // Re-send the confirmation link for a pending sign-up. Always 200.
  @Post("register-company/resend")
  async resendRegistration(@Body("email") email: string) {
    if (!email?.trim()) {
      throw new BadRequestException("Email is required");
    }
    await this.authService.resendRegistrationLink(email.trim());
    return { success: true };
  }

  // "Forgot password" step 1: email a reset link. Always 200 so we never reveal
  // whether the email is registered.
  @Post("forgot-password")
  async forgotPassword(
    @Body("email") email: string,
    @Body("lang") lang?: string,
  ) {
    if (!email?.trim()) {
      throw new BadRequestException("Email is required");
    }
    await this.authService.requestPasswordReset(email.trim(), lang);
    return { success: true };
  }

  // Step 2a: the user clicks the reset link. Show the "choose a new password"
  // page (or an error if the link is invalid/expired).
  @Get("reset-password")
  async resetPasswordPage(
    @Query("token") token: string,
    @Query("lang") langHint: string | undefined,
    @Res() res: Response,
  ) {
    if (!token?.trim()) {
      throw new BadRequestException("Reset token is required");
    }
    try {
      await this.authService.assertPasswordResetTokenValid(token.trim());
      // Same language as the email (its link carries ?lang=); profile otherwise.
      const lang = langHint
        ? resolveMailLang(langHint)
        : await this.authService.getResetMailLang(token.trim());
      res
        .status(200)
        .type("html")
        .send(resetPasswordFormHtml(token.trim(), lang));
    } catch (error) {
      const message =
        error instanceof BadRequestException
          ? error.message
          : "This password reset link is invalid or has expired. Please request a new one.";
      res.status(400).type("html").send(errorHtml("Reset failed", message));
    }
  }

  // Step 2b: the reset form posts here. Set the new password, then show success.
  @Post("reset-password/set")
  async setNewPassword(
    @Body() body: { token?: string; password?: string; lang?: string },
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const token = (body?.token || "").trim();
    const password = body?.password || "";
    if (!token) {
      res
        .status(400)
        .type("html")
        .send(errorHtml("Something went wrong", "Missing reset token."));
      return;
    }
    // Resolve the language before consuming the token so a re-shown form (on
    // error) stays in the user's language.
    const lang = body?.lang
      ? resolveMailLang(body.lang)
      : await this.authService.getResetMailLang(token);
    try {
      const { role } = await this.authService.resetPassword(token, password);
      res
        .status(200)
        .type("html")
        .send(
          resetSuccessHtml(
            role,
            lang,
            isMobileUserAgent(req.headers["user-agent"]),
          ),
        );
    } catch (error) {
      const message =
        error instanceof BadRequestException
          ? error.message
          : "Unable to reset your password. Please try again.";
      // Re-show the form with the error so they can retry.
      res
        .status(400)
        .type("html")
        .send(resetPasswordFormHtml(token, lang, message));
    }
  }

  @Post("register-superadmin")
  registerSuperAdmin(@Body() createUserDto: CreateUserDto) {
    return this.authService.registerSuperAdmin(createUserDto);
  }

  @Post("login")
  async login(@Body() loginDto: { email: string; password: string }) {
    return this.authService.login(loginDto.email, loginDto.password);
  }

  @Post("refresh")
  refresh(@Body("refresh_token") refreshToken: string) {
    return this.authService.refresh(refreshToken);
  }

  @Post("magic-login")
  async magicLogin(@Body("code") code: string) {
    if (!code?.trim()) {
      throw new BadRequestException("Sign-in code is required");
    }

    return this.authService.magicLogin(code.trim());
  }

  // Email a fresh 6-digit sign-in code to an existing account (app re-login).
  // Always 200 so we don't reveal whether the email is registered.
  @Post("request-code")
  async requestCode(@Body("email") email: string) {
    if (!email?.trim()) {
      throw new BadRequestException("Email is required");
    }
    await this.authService.requestLoginCode(email.trim());
    return { success: true };
  }

  // Exchange the emailed 6-digit code for a session (mobile app sign-in).
  @Post("code-login")
  async codeLogin(@Body() body: { email: string; code: string }) {
    if (!body?.email?.trim() || !body?.code?.trim()) {
      throw new BadRequestException("Email and code are required");
    }
    return this.authService.codeLogin(body.email.trim(), body.code.trim());
  }

  // One-click admin-panel sign-in from the welcome email: consume the magic
  // code, mint tokens, and redirect into the web admin's /auth/callback.
  // Universal/App Link target. Reached in the browser only when the app is NOT
  // installed (an installed app intercepts the tap). Serves the install/open
  // fallback.
  // NOTE: GET /app/magic lives in AppController (top-level, no "/auth" prefix)
  // so the URL matches the emails + the Apple/Android universal-link config
  // ("/app/magic*"). Do not re-add it here — under @Controller("auth") it would
  // resolve to /auth/app/magic and 404 the real links.

  @Get("web-magic")
  async webMagic(@Query("code") code: string, @Res() res: Response) {
    if (!code?.trim()) {
      throw new BadRequestException("Sign-in code is required");
    }
    try {
      const url = await this.authService.webMagicRedirectUrl(code.trim());
      res.redirect(302, url);
    } catch (error) {
      const message =
        error instanceof BadRequestException
          ? error.message
          : "This sign-in link is invalid or expired.";
      res.status(400).type("html").send(`<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8" /><title>Sign-in failed</title>
<style>body{font-family:Arial,sans-serif;background:#f5f7fa;color:#052d50;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}.card{background:#fff;border-radius:16px;padding:32px;max-width:420px;text-align:center;box-shadow:0 8px 24px rgba(5,45,80,.08)}</style>
</head><body><div class="card"><h1>Sign-in failed</h1><p>${message}</p></div></body></html>`);
    }
  }

  // Step 2a: the invited user clicks the emailed link. Show the "create your
  // password" page (or an error if the link is invalid/expired). This GET
  // changes no state, so email preview/Safe-Links prefetch is harmless — the
  // account is only activated when the form below is submitted.
  @Get("verify-email")
  async verifyEmail(@Query("token") token: string, @Res() res: Response) {
    if (!token?.trim()) {
      throw new BadRequestException("Verification token is required");
    }

    try {
      const lang = await this.authService.getInviteMailLangOrThrow(
        token.trim(),
      );
      res
        .status(200)
        .type("html")
        .send(invitePasswordFormHtml(token.trim(), lang));
    } catch (error) {
      const message =
        error instanceof BadRequestException
          ? error.message
          : "This invitation link is invalid or has expired. Please ask your admin to re-send it.";
      res
        .status(400)
        .type("html")
        .send(errorHtml("Verification failed", message));
    }
  }

  // Step 2b: the invite password form posts here. Set the chosen password,
  // activate the account, then hand off a magic sign-in. Admins pick app vs web
  // admin; workers go straight to the app. From now on they sign in everywhere
  // with their email + this password.
  @Post("verify-email/set-password")
  async setInvitePassword(
    @Body() body: { token?: string; password?: string; lang?: string },
    @Res() res: Response,
  ) {
    const token = (body?.token || "").trim();
    const password = body?.password || "";
    if (!token) {
      res
        .status(400)
        .type("html")
        .send(errorHtml("Something went wrong", "Missing invitation token."));
      return;
    }
    // Resolve the language up front so a re-shown form (on error) stays in the
    // invited user's language. Cheap, non-throwing (falls back to sv).
    const lang = await this.authService.getInviteMailLang(token);
    try {
      const { magicLoginCode, user } =
        await this.authService.activateInviteWithPassword(token, password);
      // Admins (company/project) can also use the web admin, so let them pick
      // where to continue. Workers only have the app → straight to it.
      const canUseAdmin = WEB_ADMIN_ROLES.includes(user?.role);
      res
        .status(200)
        .type("html")
        .send(
          canUseAdmin
            ? chooseDestinationHtml(magicLoginCode, lang)
            : magicRedirectHtml(magicLoginCode, lang),
        );
    } catch (error) {
      const message =
        error instanceof BadRequestException
          ? error.message
          : "Unable to set your password. Please try again.";
      // Re-show the form with the error so they can retry.
      res
        .status(400)
        .type("html")
        .send(invitePasswordFormHtml(token, lang, message));
    }
  }
}
