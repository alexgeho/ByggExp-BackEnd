import type { EmailDelivery } from "../../mail/email-delivery";
import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import { Document } from "mongoose";

export type UserDocument = User & Document;

// Employee certificate / behörighet with an expiry the admin gets reminded about.
@Schema({ timestamps: true })
export class Certificate {
  @Prop({ required: true })
  name: string;

  @Prop({ default: "" })
  number?: string;

  @Prop({ default: "" })
  issuer?: string;

  @Prop({ type: Date, default: null })
  issuedAt?: Date | null;

  @Prop({ type: Date, default: null })
  expiresAt?: Date | null;

  @Prop({ default: "" })
  fileUrl?: string;

  @Prop({ default: "" })
  notes?: string;

  // Last reminder milestone sent (30/14/7/1/0 days, or -1 = expired). Prevents
  // sending the same reminder twice; reset to null when the cert is far out again.
  @Prop({ type: Number, default: null })
  lastReminderBucket?: number | null;
}

export const CertificateSchema = SchemaFactory.createForClass(Certificate);

export enum UserRole {
  SuperAdmin = "superadmin",
  CompanyAdmin = "companyAdmin",
  ProjectAdmin = "projectAdmin",
  Worker = "worker",
  // Contact person of a subcontractor firm (underentreprenör): signs in to the
  // admin and sees only the firm's own workers and their hours.
  Subcontractor = "subcontractor",
}

export enum UserWorkStatus {
  OffDuty = "off_duty",
  Working = "working",
  OutsideProjectArea = "outside_project_area",
}

export enum UserAccountStatus {
  WaitingForApproval = "waiting_for_approval",
  Active = "active",
}

export type UserNotificationPreferences = {
  flowMode: boolean;
  messages: boolean;
  tasks: boolean;
  productAndMarketingAlerts: boolean;
  // Bills to pay: the unpaid / due supplier-invoice reminders.
  invoices: boolean;
  // Material orders: a worker's new draft (to admins), "sent" (to the worker).
  materialOrders: boolean;
  // Deviations (avvik): assigned to me, new report on my project, due/overdue.
  deviations: boolean;
};

export const DEFAULT_USER_NOTIFICATION_PREFERENCES: UserNotificationPreferences =
  {
    flowMode: true,
    messages: true,
    tasks: true,
    productAndMarketingAlerts: true,
    invoices: true,
    materialOrders: true,
    deviations: true,
  };

export const normalizeUserNotificationPreferences = (
  value?: Partial<UserNotificationPreferences> | null,
): UserNotificationPreferences => ({
  flowMode:
    typeof value?.flowMode === "boolean"
      ? value.flowMode
      : DEFAULT_USER_NOTIFICATION_PREFERENCES.flowMode,
  messages:
    typeof value?.messages === "boolean"
      ? value.messages
      : DEFAULT_USER_NOTIFICATION_PREFERENCES.messages,
  tasks:
    typeof value?.tasks === "boolean"
      ? value.tasks
      : DEFAULT_USER_NOTIFICATION_PREFERENCES.tasks,
  productAndMarketingAlerts:
    typeof value?.productAndMarketingAlerts === "boolean"
      ? value.productAndMarketingAlerts
      : DEFAULT_USER_NOTIFICATION_PREFERENCES.productAndMarketingAlerts,
  invoices:
    typeof value?.invoices === "boolean"
      ? value.invoices
      : DEFAULT_USER_NOTIFICATION_PREFERENCES.invoices,
  materialOrders:
    typeof value?.materialOrders === "boolean"
      ? value.materialOrders
      : DEFAULT_USER_NOTIFICATION_PREFERENCES.materialOrders,
  deviations:
    typeof value?.deviations === "boolean"
      ? value.deviations
      : DEFAULT_USER_NOTIFICATION_PREFERENCES.deviations,
});

// Manager "what needs attention" summary reminder: a periodic digest of overdue
// tasks, unpaid/overdue invoices, purchase invoices due and expenses to approve,
// on a cadence the manager chooses. Sent as a push + in-app notification.
export type ManagerReminderSettings = {
  mode: "off" | "hours" | "daily" | "weekly";
  intervalHours: number; // for mode 'hours' (every N hours)
  timeOfDay: string; // 'HH:MM' for daily / weekly
  weekday: number; // 1 = Mon … 7 = Sun, for weekly
  overdueTasks: boolean;
  unpaidInvoices: boolean;
  purchaseInvoicesDue: boolean;
  expensesToApprove: boolean;
  lastSentAt: Date | null;
};

export const DEFAULT_MANAGER_REMINDER_SETTINGS: ManagerReminderSettings = {
  mode: "off",
  intervalHours: 5,
  timeOfDay: "08:00",
  weekday: 1,
  overdueTasks: true,
  unpaidInvoices: true,
  purchaseInvoicesDue: true,
  expensesToApprove: true,
  lastSentAt: null,
};

export const normalizeManagerReminderSettings = (
  value?: Partial<ManagerReminderSettings> | null,
): ManagerReminderSettings => {
  const d = DEFAULT_MANAGER_REMINDER_SETTINGS;
  const bool = (v: unknown, fb: boolean) => (typeof v === "boolean" ? v : fb);
  const mode = ["off", "hours", "daily", "weekly"].includes(String(value?.mode))
    ? (value!.mode as ManagerReminderSettings["mode"])
    : d.mode;
  const intervalHours = Number.isFinite(Number(value?.intervalHours))
    ? Math.min(24, Math.max(1, Math.round(Number(value!.intervalHours))))
    : d.intervalHours;
  const timeOfDay = /^\d{2}:\d{2}$/.test(String(value?.timeOfDay))
    ? String(value!.timeOfDay)
    : d.timeOfDay;
  const weekday = Number.isFinite(Number(value?.weekday))
    ? Math.min(7, Math.max(1, Math.round(Number(value!.weekday))))
    : d.weekday;
  const lastSentAt = value?.lastSentAt ? new Date(value.lastSentAt) : null;
  return {
    mode,
    intervalHours,
    timeOfDay,
    weekday,
    overdueTasks: bool(value?.overdueTasks, d.overdueTasks),
    unpaidInvoices: bool(value?.unpaidInvoices, d.unpaidInvoices),
    purchaseInvoicesDue: bool(
      value?.purchaseInvoicesDue,
      d.purchaseInvoicesDue,
    ),
    expensesToApprove: bool(value?.expensesToApprove, d.expensesToApprove),
    lastSentAt:
      lastSentAt && !Number.isNaN(lastSentAt.getTime()) ? lastSentAt : null,
  };
};

@Schema({ timestamps: true })
export class User {
  // Email is the login identifier, but it is unique PER COMPANY, not globally
  // (see the compound index below). Do not add `unique: true` here.
  @Prop({ required: true })
  email: string;

  @Prop({ required: true, select: false })
  password: string;

  @Prop({ type: Number, default: null })
  phoneAreaCode?: number | null;

  @Prop({ type: Number, default: null })
  phoneNumber?: number | null;

  @Prop({ default: "" })
  name: string;

  @Prop({ default: "" })
  profession: string;

  // Hourly wage in SEK, used by the payroll module to turn worked hours into a
  // salary amount. Null until an admin sets it.
  @Prop({ type: Number, default: null })
  hourlyRate?: number | null;

  // Skatteverket tax table (tabellnr, e.g. 31) and column (1–6) for preliminary
  // tax in payroll. Null → payroll falls back to a flat percentage.
  @Prop({ type: Number, default: null })
  taxTable?: number | null;

  @Prop({ type: Number, default: null })
  taxColumn?: number | null;

  // Engångsskatt % for bonus / semesterersättning vid slutlön (Lön block 1).
  // Null → 30 %, Skatteverket's rate when the årsinkomst is unknown.
  @Prop({ type: Number, default: null })
  oneTimeTaxPercent?: number | null;

  // Byggavtalet wage category (yrkesarbetare | ny_i_branschen | larling |
  // other) — decides which minimum wage the lönerunderlag checks against.
  @Prop({ type: String, default: null })
  wageCategory?: string | null;

  // Anställningsnummer in the company's payroll system (Fortnox, Visma …);
  // the lönerunderlag export keys every transaction on it.
  @Prop({ default: "" })
  payrollEmployeeId?: string;

  // Legacy name of payrollEmployeeId (Fortnox-only first release); read as a
  // fallback, never written.
  @Prop({ default: "" })
  fortnoxEmployeeId?: string;

  // Swedish personnummer / samordningsnummer. Sensitive PII, stored only to
  // build the legally required electronic personalliggare (attendance log).
  @Prop({ default: "" })
  personalNumber?: string;

  // Home address for the lönespecifikation (owner 2026-12-21: the address
  // goes under the employee's name). Free text, lines split by «\n»:
  // «Domarebacken 16 lgh 1301\n145 57 Norsborg».
  @Prop({ default: "" })
  homeAddress?: string;

  // The worker's own car, for the körjournal (Skatteverket wants the
  // registration number on it) and the CO2 of business trips (g/km from the
  // registreringsbevis). Empty / null until the worker or an admin fills them.
  @Prop({ default: "" })
  carRegNumber?: string;

  @Prop({ type: Number, default: null })
  carCo2GPerKm?: number | null;

  // Anställningsavtal (19.11): the contract fields as last edited by the
  // admin (text values of the contract form), reused for download / e-mail.
  @Prop({ type: Object, default: null })
  employmentContract?: Record<string, unknown> | null;

  @Prop({ default: "" })
  avatarUrl: string;

  // Employee certificates / behörigheter (Heta arbeten, ID06, …) with expiry.
  @Prop({ type: [CertificateSchema], default: [] })
  certificates: Certificate[];

  // Set when the user's personal data has been erased on a GDPR request. The
  // record is kept (de-identified) so references from retained data stay valid.
  @Prop({ type: Date, default: null })
  erasedAt?: Date | null;

  @Prop({ type: Object, default: { en: "English" } })
  language: Record<string, any>;

  @Prop({ type: [String], default: [] })
  additionalDocuments: string[];

  @Prop({
    type: String,
    required: true,
    enum: UserRole,
    default: UserRole.Worker,
  })
  role: UserRole;

  // Capability overrides on top of the role's default permission set.
  // Effective = defaults(role) ∪ granted − revoked. Lets the owner delegate
  // e.g. `finance.manage` to an office user without making them companyAdmin.
  @Prop({
    type: {
      granted: { type: [String], default: [] },
      revoked: { type: [String], default: [] },
    },
    default: () => ({ granted: [], revoked: [] }),
  })
  permissions: { granted: string[]; revoked: string[] };

  @Prop({
    required: true,
    enum: UserAccountStatus,
    default: UserAccountStatus.Active,
    index: true,
  })
  accountStatus: UserAccountStatus;

  // Last invite e-mail to this user and whether it arrived — delivered or
  // failed only, never opens or clicks (src/mail/email-delivery.ts, owner 13.12).
  @Prop({ type: Object, default: null })
  emailDelivery?: EmailDelivery | null;

  @Prop({ type: String, default: null, select: false })
  emailVerificationToken?: string | null;

  @Prop({ type: Date, default: null, select: false })
  emailVerificationExpiresAt?: Date | null;

  // Set when the same person (same e-mail) started at another company and
  // activated that account (owner 30.12: only the newest company is active).
  // A moved account cannot sign in and its sessions end; it comes back only
  // when its own admin resends the invite and the person opens that link.
  @Prop({ type: Date, default: null })
  movedAt?: Date | null;

  @Prop({ type: String, default: null, select: false })
  magicLoginCode?: string | null;

  @Prop({ type: Date, default: null, select: false })
  magicLoginExpiresAt?: Date | null;

  // Short 6-digit "enter the code from your email" sign-in code (mobile app).
  @Prop({ type: String, default: null, select: false })
  shortLoginCode?: string | null;

  @Prop({ type: Date, default: null, select: false })
  shortLoginExpiresAt?: Date | null;

  // Password-reset link token (sha256 hash). Set when the user requests a reset
  // and cleared once they choose a new password. Short-lived (see auth.service).
  @Prop({ type: String, default: null, select: false })
  passwordResetToken?: string | null;

  @Prop({ type: Date, default: null, select: false })
  passwordResetExpiresAt?: Date | null;

  @Prop({ type: String, ref: "Company", default: null })
  companyId: string | null;

  // Subcontractor firm this person comes from (null = the company's own staff).
  @Prop({ type: String, ref: "Subcontractor", default: null, index: true })
  subcontractorId?: string | null;

  @Prop({ type: [String], ref: "Project", default: [] })
  projectIds: string[];

  // Who created this user (admin userId). Lets a project admin manage only the
  // users they created/invited — their staff list is scoped to this + project
  // co-members, so they never see the whole company roster.
  @Prop({ type: String, ref: "User", default: null, index: true })
  createdBy?: string | null;

  @Prop({
    required: true,
    enum: UserWorkStatus,
    default: UserWorkStatus.OffDuty,
    index: true,
  })
  workStatus: UserWorkStatus;

  @Prop({ type: String, ref: "Project", default: null })
  workStatusProjectId?: string | null;

  @Prop({ default: "" })
  workStatusProjectName?: string;

  @Prop({ type: String, ref: "Shift", default: null })
  workStatusShiftId?: string | null;

  @Prop({ default: "" })
  workStatusReason?: string;

  @Prop({ type: Date, default: null })
  workStatusUpdatedAt?: Date | null;

  // Last time the worker's device was seen (heartbeat from the mobile app while
  // a shift is active). Used to flag "offline / last seen Xm" and to auto-close
  // shifts left running after the phone went silent.
  @Prop({ type: Date, default: null })
  lastSeenAt?: Date | null;

  @Prop({
    type: Object,
    default: () => ({ ...DEFAULT_USER_NOTIFICATION_PREFERENCES }),
  })
  notificationPreferences: UserNotificationPreferences;

  @Prop({
    type: Object,
    default: () => ({ ...DEFAULT_MANAGER_REMINDER_SETTINGS }),
  })
  reminderSummary: ManagerReminderSettings;
}

export const UserSchema = SchemaFactory.createForClass(User);

// Credentials and one-time codes are `select: false`, but a freshly created or
// saved document still carries them in memory — and Nest serialises returned
// documents with toJSON. Strip them here so no endpoint can ever leak a
// password hash or token hash (e.g. POST /users returned the invite's hash).
const SECRET_USER_FIELDS = [
  "password",
  "emailVerificationToken",
  "emailVerificationExpiresAt",
  "magicLoginCode",
  "magicLoginExpiresAt",
  "shortLoginCode",
  "shortLoginExpiresAt",
  "passwordResetToken",
  "passwordResetExpiresAt",
] as const;
UserSchema.set("toJSON", {
  transform: (_doc, ret) => {
    const out = ret as unknown as Record<string, unknown>;
    for (const field of SECRET_USER_FIELDS) delete out[field];
    return out;
  },
});

// Email is unique PER COMPANY, not globally: the same person can hold separate
// accounts at different companies (e.g. after changing employer, where the
// companies don't know about each other). Login disambiguates by matching the
// password across the accounts that share an email (see findAllByEmail).
// The partial filter only enforces uniqueness for real companies (companyId is
// a string); company-less accounts (superadmin, pending signups) are not
// constrained here.
// NOTE: the legacy global `email_1` unique index must be dropped in the
// database for this to take effect — Mongoose does not drop it automatically.
UserSchema.index(
  { companyId: 1, email: 1 },
  { unique: true, partialFilterExpression: { companyId: { $type: "string" } } },
);
