import { Type } from "class-transformer";
import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsArray,
  IsISO8601,
  IsMongoId,
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from "class-validator";
import { MANUAL_ITEM_TYPES } from "../payroll-math";

export class PayrollLineInputDto {
  @IsString()
  userId: string;

  @IsString()
  @IsOptional()
  name?: string;

  @IsNumber()
  hours: number;

  // Optional client-provided rate; the server prefers the worker's stored
  // hourlyRate and only falls back to this.
  @IsNumber()
  @IsOptional()
  rate?: number;

  // OB-tillägg / overtime multiplier (1 = normal).
  @IsNumber()
  @IsOptional()
  multiplier?: number;

  @IsString()
  @IsOptional()
  hourType?: string;
}

export class CreatePayrollRunDto {
  @IsString()
  periodFrom: string;

  @IsString()
  periodTo: string;

  // The hours grid's measure (planned / GPS / manual hours).
  @IsIn(["planned", "actual", "manual"])
  @IsOptional()
  basis?: string;

  @IsString()
  @IsOptional()
  projectId?: string;

  // Preliminär skatt % applied to gross (simplified). Defaults to 30.
  @IsNumber()
  @IsOptional()
  taxRate?: number;

  @IsArray()
  @ArrayNotEmpty()
  @ValidateNested({ each: true })
  @Type(() => PayrollLineInputDto)
  lines: PayrollLineInputDto[];
}

// ---- Manual run (no shifts module) ----------------------------------------

export class ManualPayrollItemDto {
  // Old row type (normal/overtime/ob/monthly/other) — or `code` below.
  @IsIn(MANUAL_ITEM_TYPES)
  @IsOptional()
  type?: string;

  // Löneart number (Lön block 1); wins over `type`.
  @IsString()
  @MaxLength(10)
  @IsOptional()
  code?: string;

  @IsNumber()
  @Min(-100000)
  @Max(100000)
  @IsOptional()
  quantity?: number;

  @IsNumber()
  @Min(-1000000)
  @Max(1000000)
  @IsOptional()
  price?: number;

  @IsString()
  @MaxLength(120)
  @IsOptional()
  note?: string;

  // Från / Till datum and Projekt (owner 14.12, like Fortnox).
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  @IsOptional()
  fromDate?: string;

  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  @IsOptional()
  toDate?: string;

  @IsMongoId()
  @IsOptional()
  projectId?: string;

  @IsString()
  @MaxLength(80)
  @IsOptional()
  label?: string;

  // normal / overtime / ob: hours × rate (rate defaults to the worker's timlön).
  @IsNumber()
  @Min(0)
  @Max(744)
  @IsOptional()
  hours?: number;

  @IsNumber()
  @Min(0)
  @Max(100000)
  @IsOptional()
  rate?: number;

  // monthly / other: fixed amount (other may be negative = löneavdrag).
  @IsNumber()
  @Min(-10000000)
  @Max(10000000)
  @IsOptional()
  amount?: number;
}

export class ManualPayrollEmployeeDto {
  @IsMongoId()
  userId: string;

  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => ManualPayrollItemDto)
  items: ManualPayrollItemDto[];
}

export class ManualPayrollRunDto {
  // Strict calendar dates (2026-02-30 fails), same month (checked in service).
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  @IsISO8601({ strict: true })
  periodFrom: string;

  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  @IsISO8601({ strict: true })
  periodTo: string;

  // Utbetalningsdag (owner 14.12, «Skapa lönebesked»).
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  @IsISO8601({ strict: true })
  @IsOptional()
  payDate?: string;

  @IsNumber()
  @Min(0)
  @Max(100)
  @IsOptional()
  taxRate?: number;

  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(500)
  @ValidateNested({ each: true })
  @Type(() => ManualPayrollEmployeeDto)
  employees: ManualPayrollEmployeeDto[];
}

// ---- Lönebesked (one worker's rows in a run) -------------------------------

export class LonebeskedDto {
  @IsArray()
  @ArrayMaxSize(80)
  @ValidateNested({ each: true })
  @Type(() => ManualPayrollItemDto)
  items: ManualPayrollItemDto[];

  // Kommentar (only here) and Personligt meddelande (on the lönespec).
  @IsString()
  @MaxLength(200)
  @IsOptional()
  comment?: string;

  @IsString()
  @MaxLength(200)
  @IsOptional()
  message?: string;
}

export class LonebeskedPreviewDto extends LonebeskedDto {
  @IsMongoId()
  userId: string;

  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  periodTo: string;
}
