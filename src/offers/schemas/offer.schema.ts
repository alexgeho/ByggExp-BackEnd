import type { EmailDelivery } from "../../mail/email-delivery";
import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import { Document } from "mongoose";

export type OfferDocument = Offer & Document;

export enum OfferStatus {
  Draft = "draft",
  Sent = "sent",
  Accepted = "accepted",
  Rejected = "rejected",
}

@Schema({ _id: false })
export class OfferContactPerson {
  @Prop({ default: "" })
  role?: string;

  @Prop({ default: "" })
  name?: string;
}

const OfferContactPersonSchema =
  SchemaFactory.createForClass(OfferContactPerson);

@Schema({ _id: false })
export class OfferItem {
  @Prop({ default: '' })
  articleNumber?: string;

  @Prop({ default: '' })
  description?: string;

  @Prop({ type: Number, default: 1 })
  quantity?: number;

  @Prop({ default: 'st' })
  unit?: string;

  @Prop({ type: Number, default: 0 })
  price?: number;

  @Prop({ type: Number, default: 0 })
  discount?: number;

  @Prop({ type: Number, default: 25 })
  vatRate?: number;

  // Text-only row (heading/note), same as on the invoice: no amount.
  @Prop({ type: Boolean, default: false })
  isText?: boolean;
}

const OfferItemSchema = SchemaFactory.createForClass(OfferItem);

@Schema({ timestamps: true, strict: false })
export class Offer {
  @Prop({ ref: "Company", required: true, index: true })
  companyId: string;

  @Prop({ ref: "User", required: true })
  createdByUserId: string;

  @Prop({ type: Number, required: true })
  offerNumber: number;

  @Prop({ default: "" })
  companyName: string;

  @Prop({ default: "" })
  email: string;

  // "company" or "private" — decides which customer fields the offer shows
  // (org no. + contact person vs. personal number).
  @Prop({ default: "company" })
  clientType: string;

  // Optional customer details printed on the offer (all free text).
  @Prop({ default: "" })
  contactPerson: string;

  @Prop({ default: "" })
  address: string;

  @Prop({ default: "" })
  postalCode: string;

  @Prop({ default: "" })
  city: string;

  @Prop({ default: "" })
  orgNumber: string;

  @Prop({ default: "" })
  phone: string;

  @Prop({ default: "" })
  date: string;

  @Prop({ default: "" })
  validUntil: string;

  // Seller country + currency snapshotted at creation. No defaults: older
  // offers fall back to the company at render time.
  @Prop({ type: String })
  country?: string;

  @Prop({ type: String })
  currency?: string;

  @Prop({ default: "" })
  subtitle: string;

  @Prop({ default: "" })
  priceText: string;

  @Prop({ default: "" })
  description: string;

  @Prop({ default: "" })
  clarifications: string;

  @Prop({ type: [OfferContactPersonSchema], default: [] })
  contactPersons: OfferContactPerson[];

  @Prop({ type: String, default: null })
  logoUrl?: string | null;

  @Prop({ type: [OfferItemSchema], default: [] })
  items: OfferItem[];

  @Prop({ type: Number, default: 0 })
  subtotal: number;

  @Prop({ type: Number, default: 0 })
  vat: number;

  @Prop({ type: Number, default: 0 })
  total: number;

  @Prop({ type: String, enum: OfferStatus, default: OfferStatus.Draft })
  status: OfferStatus;

  // Last e-mail of this document to the customer and whether it arrived
  // (src/mail/email-delivery.ts, owner 12.12).
  @Prop({ type: Object, default: null })
  emailDelivery?: EmailDelivery | null;
}

export const OfferSchema = SchemaFactory.createForClass(Offer);

OfferSchema.index({ companyId: 1, offerNumber: 1 }, { unique: true });
