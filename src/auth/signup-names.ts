import { domainOf, isCompanyDomain } from "../mailer/mailer-funnel-parse";

// Company and person name are optional at sign-up (owner 04.12: only the
// e-mail is required). Missing names are made from the e-mail so the account
// still gets readable names; the admin can rename the company later.
//   anna.svensson@byggab.se → company "Byggab", person "Anna Svensson"
//   kalle@gmail.com         → company "Kalle",  person "Kalle"
const cap = (s: string) =>
  s
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");

export function signupNames(input: {
  email: string;
  companyName?: string | null;
  userName?: string | null;
}): { companyName: string; userName: string } {
  const email = String(input.email || "").trim();
  const local = cap(email.split("@")[0].replace(/[._+-]+/g, " ").trim());
  const domain = domainOf(email);
  const fromDomain = isCompanyDomain(domain) ? cap(domain.split(".")[0]) : "";

  const company = String(input.companyName ?? "").trim();
  const person = String(input.userName ?? "").trim();
  const companyName = company || fromDomain || local || email;
  const userName = person || local || companyName;
  return { companyName, userName };
}
