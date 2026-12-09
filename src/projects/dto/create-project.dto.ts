import {
  IsString,
  IsNotEmpty,
  IsEnum,
  IsOptional,
  IsArray,
  IsDateString,
  IsMongoId,
  IsNumber,
  MaxLength,
  ValidateNested,
} from "class-validator";
import { Transform, Expose, Type } from "class-transformer";
import { ShiftScheduleDto } from "./shift-schedule.dto";

export class ProjectOrderRowDto {
  @IsOptional()
  @IsString()
  articleId?: string;

  @IsOptional()
  @IsString()
  articleNumber?: string;

  @IsOptional()
  @IsString()
  name?: string;

  @IsOptional()
  @IsString()
  unit?: string;

  @IsOptional()
  @IsNumber()
  quantity?: number;

  @IsOptional()
  @IsNumber()
  price?: number;
}

const parseArrayField = (value: unknown) => {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }

  if (Array.isArray(value)) {
    return value;
  }

  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [parsed];
    } catch {
      return [value];
    }
  }

  return value;
};

const parseOptionalNumberField = (value: unknown) => {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }

  const parsedValue = Number(value);
  return Number.isNaN(parsedValue) ? value : parsedValue;
};

const parseObjectField = (value: unknown) => {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }

  if (typeof value === "object") {
    return value;
  }

  if (typeof value === "string") {
    try {
      return JSON.parse(value);
    } catch {
      return undefined;
    }
  }

  return value;
};

export class CreateProjectDto {
  @Expose()
  @Transform(({ value, obj }) => {
    const result = value || obj?.clientCompanyId;
    return result;
  })
  @IsOptional()
  @IsString()
  companyId?: string;

  @Expose()
  @IsOptional()
  @IsString()
  clientCompanyId?: string;

  // Optional customer the project is for. Must belong to the
  // project's own company; validated server-side. Empty string clears it.
  @Expose()
  @Transform(({ value }) => (value === "" ? null : value))
  @IsOptional()
  @IsString()
  clientId?: string | null;

  @Expose()
  @IsOptional()
  @IsString()
  ownerId?: string;

  @Expose()
  @IsOptional()
  @IsString()
  projectManagerId?: string;

  @Transform(({ value }) => parseArrayField(value))
  @IsArray()
  @IsString({ each: true })
  @IsOptional()
  projectAdmins?: string[];

  @IsString()
  @IsNotEmpty()
  name: string;

  @IsEnum(["planning", "in_progress", "completed", "on_hold"])
  @IsOptional()
  status?: string = "planning";

  @IsString()
  @IsOptional()
  location?: string;

  @Transform(({ value }) => parseOptionalNumberField(value))
  @IsNumber()
  @IsOptional()
  locationLatitude?: number;

  @Transform(({ value }) => parseOptionalNumberField(value))
  @IsNumber()
  @IsOptional()
  locationLongitude?: number;

  @Transform(({ value }) => parseOptionalNumberField(value))
  @IsNumber()
  @IsOptional()
  locationRadiusMeters?: number;

  @Transform(({ value }) => parseObjectField(value))
  @ValidateNested()
  @Type(() => ShiftScheduleDto)
  @IsOptional()
  shiftSchedule?: ShiftScheduleDto;

  @IsString()
  @IsOptional()
  contractNumber?: string;

  @IsString()
  @IsOptional()
  littera?: string;

  @IsOptional()
  @IsEnum(["project", "service", "installation", "jour", "garanti", "trip"])
  orderType?: string;

  // Route control on a «Resa» order (owner 05.12): «Till» and the allowed
  // deviation; Från is the order's location. The server computes the road.
  @IsString()
  @IsOptional()
  @MaxLength(300)
  tripToLocation?: string;

  @Transform(({ value }) => parseOptionalNumberField(value))
  @IsNumber()
  @IsOptional()
  tripToLatitude?: number;

  @Transform(({ value }) => parseOptionalNumberField(value))
  @IsNumber()
  @IsOptional()
  tripToLongitude?: number;

  @Transform(({ value }) => parseOptionalNumberField(value))
  @IsNumber()
  @IsOptional()
  tripCorridorKm?: number;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  workType?: string;

  @IsOptional()
  @IsMongoId()
  parentProjectId?: string;

  @IsDateString()
  @IsOptional()
  beginningDate?: Date;

  @IsDateString()
  @IsOptional()
  endDate?: Date;

  @IsDateString()
  @IsOptional()
  plannedEndDate?: Date;

  @Transform(({ value }) => parseOptionalNumberField(value))
  @IsNumber()
  @IsOptional()
  budget?: number;

  @Transform(({ value }) => parseOptionalNumberField(value))
  @IsNumber()
  @IsOptional()
  plannedHours?: number;

  @Transform(({ value }) => parseOptionalNumberField(value))
  @IsNumber()
  @IsOptional()
  plannedMaterialsCost?: number;

  @Transform(({ value }) => parseOptionalNumberField(value))
  @IsNumber()
  @IsOptional()
  spentMaterialsCost?: number;

  @Transform(({ value }) => parseOptionalNumberField(value))
  @IsNumber()
  @IsOptional()
  costRatePerHour?: number;

  @Transform(({ value }) => parseOptionalNumberField(value))
  @IsNumber()
  @IsOptional()
  billRatePerHour?: number;

  @Transform(({ value }) => parseArrayField(value))
  @IsArray()
  @IsOptional()
  documents?: Array<string | { name: string; url: string; mimeType?: string }>;

  @Transform(({ value }) => parseArrayField(value))
  @IsArray()
  @IsString({ each: true })
  @IsOptional()
  tasks?: string[];

  @Transform(({ value }) => parseArrayField(value))
  @IsArray()
  @IsString({ each: true })
  @IsOptional()
  workers?: string[];

  @IsString()
  @IsOptional()
  description?: string;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ProjectOrderRowDto)
  orderRows?: ProjectOrderRowDto[];
}
