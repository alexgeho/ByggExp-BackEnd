import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import { HydratedDocument } from "mongoose";

// Read-only link to an order's schedule (its sub-orders on a timeline), one
// for the client and one for the crew (owner 09.12). Whoever has the link sees
// the schedule — no account — and only what the switches allow.
export type ScheduleShareDocument = HydratedDocument<ScheduleShare>;

export const SHARE_AUDIENCES = ["client", "crew"] as const;
export type ShareAudience = (typeof SHARE_AUDIENCES)[number];

export type ShareShow = {
  people: boolean; // how many on each stage
  names: boolean; // who works on each stage
  budget: boolean; // the stage's budget
  invoices: boolean; // the stage's invoices (amount + status)
};

// Client: stages, dates and invoices. Crew: stages, dates and who works where.
export const DEFAULT_SHOW: Record<ShareAudience, ShareShow> = {
  client: { people: false, names: false, budget: false, invoices: true },
  crew: { people: true, names: true, budget: false, invoices: false },
};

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
}

export const ScheduleShareSchema = SchemaFactory.createForClass(ScheduleShare);
ScheduleShareSchema.index({ projectId: 1, audience: 1 }, { unique: true });
