import { Transform } from "class-transformer";
import {
  IsBoolean,
  IsDateString,
  IsObject,
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from "class-validator";

// "12,5" from a Swedish keyboard → 12.5; anything else is left to the
// validators.
const decimal = ({ value }: { value: unknown }) =>
  typeof value === "string" && value.trim() !== ""
    ? Number(value.replace(",", ".").replace(/\s/g, ""))
    : value;

// One business trip in the körjournal. Odometer readings are optional — when
// both are given and km is 0, km is taken from them.
export class TripDto {
  @IsString()
  @MaxLength(200)
  @IsOptional()
  from?: string;

  @IsString()
  @MaxLength(200)
  @IsOptional()
  to?: string;

  @IsString()
  @MaxLength(200)
  @IsOptional()
  purpose?: string;

  @Transform(decimal)
  @IsNumber()
  @Min(0)
  @Max(2000)
  @IsOptional()
  km?: number;

  @Transform(decimal)
  @IsNumber()
  @Min(0)
  @Max(9_999_999)
  @IsOptional()
  odometerStart?: number | null;

  @Transform(decimal)
  @IsNumber()
  @Min(0)
  @Max(9_999_999)
  @IsOptional()
  odometerEnd?: number | null;

  // Privat resa (owner 02.01.2027): kept in the körjournal, marked «Privat»,
  // never in the tjänst km or Bilersättning. Missing = tjänsteresa.
  @IsBoolean()
  @IsOptional()
  private?: boolean;

  @IsIn(["manual", "gps"])
  @IsOptional()
  source?: "manual" | "gps";

  @Transform(decimal)
  @IsNumber()
  @Min(0)
  @Max(2000)
  @IsOptional()
  gpsKm?: number | null;

  @IsDateString()
  @IsOptional()
  startedAt?: string | null;

  @IsDateString()
  @IsOptional()
  endedAt?: string | null;

  // Route control: the part outside the corridor (cleaned by
  // korjournal.sanitizeDeviation).
  @IsObject()
  @IsOptional()
  deviation?: Record<string, unknown> | null;
}
