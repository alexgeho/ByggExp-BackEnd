import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import { HydratedDocument } from "mongoose";

// A site photo taken while no shift is running (owner 15.12): it stays on its
// own — not filed into some older shift — until the worker moves it into a
// shift (POST /shifts/photos/loose/:id/assign).
export type LoosePhotoDocument = HydratedDocument<LoosePhoto>;

@Schema({ timestamps: true })
export class LoosePhoto {
  @Prop({ required: true, ref: "User", index: true })
  workerId: string;

  @Prop({ required: true })
  name: string;

  @Prop({ required: true })
  url: string;

  @Prop()
  mimeType?: string;

  @Prop()
  size?: number;

  @Prop({ type: Date, default: () => new Date() })
  uploadedAt: Date;

  @Prop({ default: "" })
  comment?: string;
}

export const LoosePhotoSchema = SchemaFactory.createForClass(LoosePhoto);
