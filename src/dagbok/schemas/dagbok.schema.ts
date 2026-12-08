import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import { HydratedDocument } from "mongoose";

// Dagbok — the construction site diary. One or more entries per project per
// day: weather, crew on site, work performed, deviations and photos. Expected
// on larger contracts (AB04/ABT06) and a useful record in disputes.
export type DagbokDocument = HydratedDocument<DagbokEntry>;

@Schema({ timestamps: true })
export class DagbokEntry {
  @Prop({ type: String, ref: "Company", required: true, index: true })
  companyId: string;

  @Prop({ type: String, ref: "Project", required: true, index: true })
  projectId: string;

  @Prop({ default: "" })
  date: string;

  @Prop({ default: "" })
  weather: string;

  @Prop({ default: "" })
  temperature: string;

  // How many workers were on site.
  @Prop({ type: Number, default: 0 })
  crewCount: number;

  // Who was on site (free text or names).
  @Prop({ default: "" })
  personnel: string;

  // Utfört arbete.
  @Prop({ default: "" })
  workPerformed: string;

  // ÄTA — ändrings- och tilläggsarbeten (AB 04 kap. 2).
  @Prop({ default: "" })
  deviations: string;

  // Hinder — what stopped or delayed the work (AB 04 kap. 4:3).
  @Prop({ default: "" })
  hinder: string;

  // Leveranser / material.
  @Prop({ default: "" })
  materials: string;

  @Prop({ default: "" })
  notes: string;

  @Prop({ type: [String], default: [] })
  photoUrls: string[];

  @Prop({ type: String, ref: "User", default: null })
  createdByUserId?: string | null;

  // Foreman's signature (owner 08.12): who signed the day and when. Editing a
  // signed entry clears it — the day must be signed again.
  @Prop({ type: String, ref: "User", default: null })
  signedByUserId?: string | null;

  @Prop({ default: "" })
  signedByName: string;

  @Prop({ type: Date, default: null })
  signedAt?: Date | null;
}

export const DagbokSchema = SchemaFactory.createForClass(DagbokEntry);

DagbokSchema.index({ projectId: 1, date: -1 });
