import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import { Document } from "mongoose";

export type ShiftDocument = Shift & Document;

export enum ShiftStatus {
  Active = "active",
  Paused = "paused",
  Completed = "completed",
}

export enum OvertimeStatus {
  Pending = "pending",
  Approved = "approved",
}

export class ShiftSegment {
  startedAt: Date;
  endedAt?: Date;
  durationMs: number;
}

export class ShiftPhotoFile {
  name: string;
  url: string;
  mimeType?: string;
  size?: number;
  uploadedAt?: Date;
  // What the photo shows, written when it is taken (owner 14.12).
  comment?: string;
}

@Schema({ timestamps: true })
export class Shift {
  @Prop({ required: true, ref: "User", index: true })
  workerId: string;

  @Prop({ required: true, ref: "Project", index: true })
  projectId: string;

  @Prop({ required: true })
  projectNameSnapshot: string;

  @Prop({ default: "" })
  locationSnapshot: string;

  @Prop({ required: true, index: true })
  shiftDate: string;

  @Prop({ type: Date, required: true })
  startedAt: Date;

  @Prop({ type: Date })
  endedAt?: Date;

  @Prop({ type: Date, default: null })
  lastResumedAt?: Date | null;

  @Prop({
    required: true,
    enum: ShiftStatus,
    default: ShiftStatus.Active,
    index: true,
  })
  status: ShiftStatus;

  // Why a shift was paused automatically ('offline' | 'outside_project_area').
  // Empty when the shift is active or the worker paused it manually. Used to
  // auto-resume the shift once the device is seen again, without resuming a
  // deliberate manual pause.
  @Prop({ default: "" })
  autoPausedReason?: string;

  @Prop({
    type: [
      {
        _id: false,
        startedAt: { type: Date, required: true },
        endedAt: { type: Date },
        durationMs: { type: Number, default: 0 },
      },
    ],
    default: [],
  })
  segments: ShiftSegment[];

  // GPS/measured duration — banked from the tracked segments.
  @Prop({ type: Number, default: 0 })
  durationMs: number;

  // Worker-entered hours on a completed shift (the "Manual" hours source),
  // in milliseconds. null = the worker has not entered anything, so Manual
  // stays unlit for this shift; 0 is a deliberate "no hours" entry.
  @Prop({ type: Number, default: null })
  manualDurationMs?: number | null;

  // --- Dagens rapport: what the worker adds to the day once the pass is done.
  // Kept on the shift itself, because that IS the day's work record — a
  // separate "time report" collection would just have to be joined back.

  // Which pay bucket the hours belong to. Payroll already multiplies by hour
  // type, so this closes the path from the worker's tap to the payslip.
  @Prop({ default: "normal" }) // normal | overtime | ob
  hourType?: string;

  // Övertid inside the day: how much of the day's hours (manual when entered,
  // otherwise GPS) is overtime, so "8 h normal + 2 h övertid" is one shift
  // instead of the whole day flipping to overtime. Only approved overtime is
  // paid as overtime; pending and denied hours count as normal.
  @Prop({ type: Number, default: 0 })
  overtimeMs?: number;

  @Prop({ type: String, default: null, index: true }) // null | pending | approved
  overtimeStatus?: OvertimeStatus | null;

  @Prop({ type: Date, default: null })
  overtimeDecidedAt?: Date | null;

  @Prop({ type: String, ref: "User", default: null })
  overtimeDecidedByUserId?: string | null;

  // OB (obekväm arbetstid) inside the day: the part of the hours worked in the
  // evening, at night or at the weekend, entered by the worker in the day card.
  // Same approval flow as övertid; only approved OB is paid as OB. Never more
  // than the day's hours minus its övertid.
  @Prop({ type: Number, default: 0 })
  obMs?: number;

  @Prop({ type: String, default: null, index: true }) // null | pending | approved
  obStatus?: OvertimeStatus | null;

  @Prop({ type: Date, default: null })
  obDecidedAt?: Date | null;

  @Prop({ type: String, ref: "User", default: null })
  obDecidedByUserId?: string | null;

  // Travel the worker is owed for: distance driven and time spent travelling,
  // plus the per-diem bracket for the day.
  @Prop({ type: Number, default: 0 })
  travelKm?: number;

  @Prop({ type: Number, default: 0 })
  travelMinutes?: number;

  // Körjournal: the day's business trips one by one, as Skatteverket wants
  // them (from, to, purpose, km, odometer). When there are trips, travelKm is
  // their sum, so payroll (Bilersättning) keeps reading travelKm only.
  @Prop({
    type: [
      {
        _id: false,
        from: { type: String, default: "" },
        to: { type: String, default: "" },
        purpose: { type: String, default: "" },
        km: { type: Number, default: 0 },
        odometerStart: { type: Number, default: null },
        odometerEnd: { type: Number, default: null },
        // GPS körjournal: the phone measured the trip (gpsKm) while the worker
        // drove; only the km and the start/end address leave the phone, never
        // the route. km may still be edited — the report shows the difference.
        // Privat resa (owner 02.01.2027): not in travelKm / Bilersättning.
        private: { type: Boolean, default: false },
        source: { type: String, default: "manual" }, // manual | gps
        gpsKm: { type: Number, default: null },
        startedAt: { type: Date, default: null },
        endedAt: { type: Date, default: null },
        // Route control (owner 05.12): only the part driven outside the
        // planned route's corridor is kept — never the rest of the route.
        deviation: {
          type: {
            _id: false,
            km: { type: Number, default: 0 },
            minutes: { type: Number, default: 0 },
            maxDistanceKm: { type: Number, default: 0 },
            points: { type: [[Number]], default: [] },
          },
          default: null,
        },
      },
    ],
    default: [],
  })
  trips?: ShiftTrip[];

  @Prop({ default: "none" }) // none | half | full
  perDiem?: string;

  // One line of diary for the day, written where the hours are reported rather
  // than on a separate screen.
  @Prop({ default: "" })
  dayNote?: string;

  // The ÄTA (variation order) the day's work belongs to, when it isn't plain
  // contract work — that is what makes extra work billable later.
  @Prop({ type: String, ref: "Ata", default: null })
  ataId?: string | null;

  @Prop({ type: Date, default: null })
  reportedAt?: Date | null;

  // Attest: a manager confirms the day's hours, which is what turns them into
  // something payroll and the project economy can trust.
  @Prop({ type: Date, default: null, index: true })
  approvedAt?: Date | null;

  @Prop({ type: String, ref: "User", default: null })
  approvedByUserId?: string | null;

  @Prop({ default: "" })
  completionReason?: string;

  @Prop({ default: "" })
  completionSource?: string;

  @Prop({ type: Date, default: null })
  completionNotifiedAt?: Date | null;

  @Prop({
    type: [
      {
        _id: false,
        name: { type: String, required: true },
        url: { type: String, required: true },
        mimeType: { type: String },
        size: { type: Number },
        uploadedAt: { type: Date },
        comment: { type: String },
      },
    ],
    default: [],
  })
  photos: ShiftPhotoFile[];
}

export type ShiftTrip = {
  from: string;
  to: string;
  purpose: string;
  km: number;
  odometerStart?: number | null;
  odometerEnd?: number | null;
  private?: boolean;
  source?: "manual" | "gps";
  gpsKm?: number | null;
  startedAt?: Date | null;
  endedAt?: Date | null;
  deviation?: {
    km: number;
    minutes: number;
    maxDistanceKm: number;
    points: number[][];
  } | null;
};

export const ShiftSchema = SchemaFactory.createForClass(Shift);

ShiftSchema.index({ workerId: 1, shiftDate: 1, status: 1 });

// Prevents two Active shift documents for the same worker when start() is
// called twice concurrently (double-tap, network retry) — the application-level
// findOne-then-create check in ShiftsService.start() is not race-safe on its own.
ShiftSchema.index(
  { workerId: 1 },
  { unique: true, partialFilterExpression: { status: ShiftStatus.Active } },
);
