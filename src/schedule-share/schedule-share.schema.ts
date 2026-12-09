import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import { HydratedDocument } from "mongoose";

// Read-only link to an order's schedule (its sub-orders on a timeline). One
// link per order (owner 09.12: «одна ссылка, и в ней указываем, что
// показывать»); whoever has it sees the schedule — no account — and only what
// the switches allow. «crew» stays readable for links made before.
export type ScheduleShareDocument = HydratedDocument<ScheduleShare>;

export const SHARE_AUDIENCES = ["client", "crew"] as const;
export type ShareAudience = (typeof SHARE_AUDIENCES)[number];

export type ShareShow = {
  people: boolean; // how many on each stage
  names: boolean; // who works on each stage
  budget: boolean; // the stage's budget
  invoices: boolean; // the stage's invoices (amount + status)
};

// A new link shows stages and dates only; the rest is switched on per order.
export const DEFAULT_SHOW: Record<ShareAudience, ShareShow> = {
  client: { people: false, names: false, budget: false, invoices: false },
  crew: { people: true, names: true, budget: false, invoices: false },
};

// The audience of the one link an order has.
export const LINK_AUDIENCE: ShareAudience = "client";

@Schema({ timestamps: true, collection: "schedule_shares" })
export class ScheduleShare {
  @Prop({ type: String, ref: "Company", required: true, index: true })
  companyId: string;

  @Prop({ type: String, ref: "Project", required: true, index: true })
  projectId: string;

  @Prop({ type: String, enum: SHARE_AUDIENCES, required: true })
  audience: ShareAudience;

  @Prop({ required: true, unique: true })
  token: string;

  @Prop({ default: true })
  active: boolean;

  @Prop({ type: Object, default: {} })
  show: Partial<ShareShow>;

  @Prop({ type: String, ref: "User", default: null })
  createdByUserId?: string | null;

  // Pencil marks guests draw on the link (owner 09.12). x in days from the
  // plan's first day (zoom-proof), y in px from the top of the stage rows.
  @Prop({ type: Array, default: [] })
  strokes: ShareStroke[];
}

export type ShareStroke = {
  id?: string;
  color: string;
  points: [number, number][];
  at: Date;
};

export const ScheduleShareSchema = SchemaFactory.createForClass(ScheduleShare);
ScheduleShareSchema.index({ projectId: 1, audience: 1 }, { unique: true });
