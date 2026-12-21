import { randomBytes } from "crypto";

// Employees created without an e-post (owner 2026-12-21: «без электронной
// почты создавался сотрудник») get a unique placeholder login on this domain.
// .invalid is reserved (RFC 2606), so it can never be a real mailbox, and the
// mail service skips every recipient on it.
export const NO_EMAIL_DOMAIN = "ingen-epost.invalid";

export function placeholderEmail(): string {
  return `utan-epost-${randomBytes(6).toString("hex")}@${NO_EMAIL_DOMAIN}`;
}

export function isPlaceholderEmail(email?: string | null): boolean {
  // Also «Name <x@ingen-epost.invalid>» as nodemailer accepts it.
  return /@ingen-epost\.invalid>?$/i.test(String(email || "").trim());
}
