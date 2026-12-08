import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import { Document } from "mongoose";

export type NotifyRecipientsDocument = NotifyRecipients & Document;

// Who gets the owner's notices (new trial, demo request, unanswered leads).
// One doc, key "main"; edited by the superadmin in Profile. No doc yet → the
// DEMO_REQUEST_RECIPIENTS env list is used.
@Schema({ timestamps: true, collection: "notify_recipients" })
export class NotifyRecipients {
  @Prop({ required: true, unique: true, default: "main" })
  key: string;

  @Prop({ type: [String], default: [] })
  emails: string[];
}

export const NotifyRecipientsSchema =
  SchemaFactory.createForClass(NotifyRecipients);
