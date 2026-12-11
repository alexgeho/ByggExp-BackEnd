import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import { HydratedDocument } from "mongoose";

// A company's change to a built-in löneart, or its own löneart (custom).
// Only the fields that were set override the default (see lonearter.ts).
export type PayrollLoneartDocument = HydratedDocument<PayrollLoneart>;

@Schema({ timestamps: true })
export class PayrollLoneart {
  @Prop({ type: String, ref: "Company", required: true, index: true })
  companyId: string;

  @Prop({ type: String, required: true })
  code: string;

  @Prop({ type: Boolean, default: false })
  custom: boolean;

  @Prop({ type: String }) name?: string;
  @Prop({ type: String }) group?: string;
  @Prop({ type: String }) kind?: string;
  @Prop({ type: String }) unit?: string;
  @Prop({ type: String }) priceSource?: string;
  @Prop({ type: Number }) priceValue?: number;
  @Prop({ type: String }) skvKey?: string | null;
  @Prop({ type: String }) tax?: string;
  @Prop({ type: Boolean }) employerFee?: boolean;
  @Prop({ type: Boolean }) vacationBasis?: boolean;
  @Prop({ type: String }) account?: string;
  @Prop({ type: String }) agi?: string | null;
  @Prop({ type: Boolean }) showOnPayslip?: boolean;
  @Prop({ type: Boolean }) active?: boolean;
  @Prop({ type: Boolean }) employeeCanRegister?: boolean;
}

export const PayrollLoneartSchema =
  SchemaFactory.createForClass(PayrollLoneart);
PayrollLoneartSchema.index({ companyId: 1, code: 1 }, { unique: true });
