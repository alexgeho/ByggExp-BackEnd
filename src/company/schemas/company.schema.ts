import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import { Document } from "mongoose";

export type CompanyDocument = Company & Document;

// Shift-anchored "log your hours" rule (fired by the hours-reminders cron).
// The reminder is tied to each project's scheduled shift end — not a fixed
// company-wide time — and repeats/escalates like a task reminder.
@Schema({ _id: false })
export class HoursReminderRule {
  @Prop({ type: Boolean, default: false })
  enabled: boolean;

  // Start reminding this many minutes after the scheduled shift end.
  @Prop({ type: Number, default: 15 })
  startDelayMinutes: number;

  // Repeat every N minutes until the worker reports hours (15/30/60…).
  @Prop({ type: Number, default: 15 })
  intervalMinutes: number;

  // Stop after N reminders. 0 = keep reminding until reported.
  @Prop({ type: Number, default: 0 })
  maxReminders: number;

  // Also notify the boss (project manager + owner) after N reminders.
  // 0 = never escalate.
  @Prop({ type: Number, default: 3 })
  escalateAfterReminders: number;

  // ISO weekdays that count as shift days (1=Mon…7=Sun). Default Mon–Fri.
  @Prop({ type: [Number], default: [1, 2, 3, 4, 5] })
  workingWeekdays: number[];
}

export const HoursReminderRuleSchema =
  SchemaFactory.createForClass(HoursReminderRule);

// Server-persisted onboarding checklist state, shared across the company's
// admins so setup progress follows the account (not one browser). The step
// completion itself is derived live from real data (has a project, an invoice,
// …); this only stores the two UI choices that were previously localStorage:
// which focus track was picked and whether the checklist is open/collapsed/hidden.
@Schema({ _id: false })
export class OnboardingState {
  // 'fieldwork' | 'billing' | 'skip' | null (routing question not answered yet).
  @Prop({ type: String, default: null })
  focus?: string | null;

  // 'open' | 'collapsed' | 'hidden'.
  @Prop({ type: String, default: "open" })
  view: string;
}

export const OnboardingStateSchema =
  SchemaFactory.createForClass(OnboardingState);

@Schema({ timestamps: true })
export class Company {
  @Prop({ default: "" })
  name: string;

  @Prop({ default: "" })
  address: string;

  @Prop({ required: true, unique: true })
  email: string;

  // Optional e-mail printed on invoices/offers and used as Reply-To when they
  // are mailed to the customer, instead of the login e-mail. Empty = use the
  // company e-mail as before (owner 02.01.2027).
  @Prop({ default: "" })
  invoiceEmail: string;

  @Prop({ default: "" })
  city: string;

  @Prop({ default: "" })
  phone: string;

  @Prop({ default: "" })
  website: string;

  @Prop({ default: "" })
  orgNumber: string;

  // Who last saved the company details form. The app's Kom igang checklist ticks
  // "Fyll i företagsuppgifter" only for that person — details someone else
  // filled in are not this user's step.
  @Prop({ type: String, ref: "User", default: null })
  detailsUpdatedByUserId?: string | null;

  @Prop({ default: "" })
  vatNumber: string;

  @Prop({ default: "" })
  vatStatus: string;

  // Bankgiro number (e.g. "256-7030") used as the payment account on invoices
  // and encoded into the invoice payment QR code. Empty = no Bankgiro.
  @Prop({ default: "" })
  bankgiro: string;

  // Plusgiro number (alternative to Bankgiro). Only one is normally used.
  @Prop({ default: "" })
  plusgiro: string;

  // Bank account number (clearing + account, e.g. "8327-9 123 456 789-0").
  @Prop({ default: "" })
  bankAccount: string;

  // ISO country code of the company's home market (e.g. "SE", "NO"). Drives
  // market-specific behaviour in the admin: VAT rate options, ROT availability
  // (Sweden only) and the default currency. Defaults to Sweden for back-compat.
  @Prop({ default: "SE" })
  country: string;

  // ISO 4217 currency the company invoices in (e.g. "SEK", "NOK"). Used to
  // format amounts across the admin. Defaults to SEK for back-compat.
  @Prop({ default: "SEK" })
  currency: string;

  // ---- Norway (country = "NO") payment + legal identity on invoices ----
  // 11-digit bank account (kontonummer, MOD11-checked). Replaces Bankgiro.
  @Prop({ default: "" })
  kontonummer: string;

  // KID on invoices: "none" | "mod10" | "mod11" (invoice number + check digit).
  // Unset = MOD10 (see DEFAULT_KID_MODE); MOD11 can yield "-" (Nets-valid).
  @Prop({ default: "mod10" })
  kidMode: string;

  // Registered in Merverdiavgiftsregisteret → org.nr is printed with «MVA».
  @Prop({ type: Boolean, default: false })
  mvaRegistered: boolean;

  // Registered in Foretaksregisteret (AS/ASA/NUF) → the word is printed.
  @Prop({ type: Boolean, default: false })
  foretaksregisteret: boolean;

  // Relative URL under /uploads (e.g. /uploads/company-logos/xyz.png); shown on
  // invoice/offer PDFs as the sender logo.
  @Prop({ default: "" })
  logoUrl: string;

  // Scanned signature of the person who signs for the company (19.11), under
  // /uploads/company-signatures; printed on the employment contract.
  @Prop({ default: "" })
  signatureUrl: string;

  @Prop({ type: [String], ref: "User", default: [] })
  companyAdmins: string[];

  @Prop({ type: [String], ref: "Project", default: [] })
  projects: string[];

  // ---- Billing / subscription (Stripe) ----
  @Prop({ type: String, default: null, index: true })
  stripeCustomerId?: string | null;

  @Prop({ type: String, default: null })
  stripeSubscriptionId?: string | null;

  // "start" | "tillvaxt" | "professionell" | null — the tier the active
  // subscription (or a manual superadmin assignment) maps to. See billing/plans.ts.
  @Prop({ type: String, default: null })
  plan?: string | null;

  // Stripe subscription status: trialing | active | past_due | canceled |
  // incomplete | unpaid | null (never subscribed).
  @Prop({ type: String, default: null, index: true })
  subscriptionStatus?: string | null;

  @Prop({ type: Date, default: null })
  trialEndsAt?: Date | null;

  // Seat limit for the current plan/trial (e.g. 10 on the minimum package).
  // null = unlimited. Enforced when an admin adds users.
  @Prop({ type: Number, default: null })
  maxUsers?: number | null;

  @Prop({ type: Date, default: null })
  currentPeriodEnd?: Date | null;

  @Prop({ type: Boolean, default: false })
  cancelAtPeriodEnd: boolean;

  // ---- Module visibility (feature flags) ----
  // Superadmin overrides on top of the plan preset: { moduleKey: true|false }.
  // Absent key → inherit the plan default. See company/modules.ts.
  @Prop({ type: Object, default: {} })
  moduleOverrides?: Record<string, boolean>;

  // ---- Private address for e-mailed supplier invoices (see inbound-address) ----
  // Hidden from normal reads; only the inbound-address endpoints expose it.
  @Prop({ type: String, select: false })
  inboundCode?: string;

  // ---- Fair use: customer e-mails sent today (see mail/outgoing-mail-quota) ----
  @Prop({ type: Object, default: null })
  outgoingMail?: { day: string; count: number } | null;

  // ---- Hours reminder (daily "log your hours" nudge to workers) ----
  @Prop({ type: HoursReminderRuleSchema, default: () => ({}) })
  hoursReminderRule?: HoursReminderRule;

  // ---- Worker day report: fields the employer switched off in the app ----
  // Keys: overtime, ob, travel, mileage, perDiem, absence, photos, receipts.
  // Hours are always shown. Empty = every field visible.
  @Prop({ type: [String], default: [] })
  hiddenReportFields: string[];

  // ---- «Endast automatisk stämpling (GPS)» (owner 02.01.2027) ----
  // On: workers' shifts start/stop only by the app's geofence; no manual
  // start/stop and no hours typed in by the worker. Admins still correct.
  @Prop({ type: Boolean, default: false })
  gpsOnlyStamping: boolean;

  // ---- Superadmin label: our own / test / real customer (null = unset) ----
  @Prop({
    type: String,
    enum: ["own", "test", "customer", null],
    default: null,
  })
  label?: "own" | "test" | "customer" | null;

  // ---- Where the self-serve sign-up came from (see auth/signup-source.ts) ----
  @Prop({ type: Object, default: null })
  signupSource?: Record<string, unknown> | null;

  // ---- Onboarding checklist state (server-persisted, per-company) ----
  @Prop({ type: OnboardingStateSchema, default: () => ({}) })
  onboarding?: OnboardingState;
}

export const CompanySchema = SchemaFactory.createForClass(Company);

CompanySchema.index(
  { inboundCode: 1 },
  {
    unique: true,
    partialFilterExpression: { inboundCode: { $type: "string" } },
  },
);
