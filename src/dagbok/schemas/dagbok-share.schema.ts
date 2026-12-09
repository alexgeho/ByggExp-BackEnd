import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import { HydratedDocument } from "mongoose";

// Read-only link for the client (beställare): whoever has the link sees the
// project's diary and can download the PDF — no account, no login.
export type DagbokShareDocument = HydratedDocument<DagbokShare>;

@Schema({ timestamps: true, collection: "dagbok_shares" })
export class DagbokShare {
  @Prop({ type: String, ref: "Company", required: true, index: true })
  companyId: string;

  @Prop({ type: String, ref: "Project", required: true, unique: true })
  projectId: string;

  @Prop({ required: true, unique: true })
  token: string;

  @Prop({ type: String, ref: "User", default: null })
  createdByUserId?: string | null;
}

export const DagbokShareSchema = SchemaFactory.createForClass(DagbokShare);
