import {
  IsBoolean,
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from "class-validator";
import {
  AGI_BOXES,
  LONEART_GROUPS,
  LONEART_KINDS,
  LONEART_TAX,
  PRICE_SOURCES,
} from "../lonearter";
import { SKV_RATES } from "../skv-rates";

const SKV_KEYS = Object.keys(SKV_RATES[0]).filter((k) => k !== "year");

// Create (code required) or change a löneart. Every field optional on change.
export class LoneartDto {
  @Matches(/^\d{1,6}$/)
  @IsOptional()
  code?: string;

  @IsString()
  @MaxLength(80)
  @IsOptional()
  name?: string;

  @IsIn(LONEART_GROUPS)
  @IsOptional()
  group?: string;

  @IsIn(LONEART_KINDS)
  @IsOptional()
  kind?: string;

  @IsString()
  @MaxLength(10)
  @IsOptional()
  unit?: string;

  @IsIn(PRICE_SOURCES)
  @IsOptional()
  priceSource?: string;

  @IsNumber()
  @Min(-100000)
  @Max(100000)
  @IsOptional()
  priceValue?: number;

  @IsIn([...SKV_KEYS, null])
  @IsOptional()
  skvKey?: string | null;

  @IsIn(LONEART_TAX)
  @IsOptional()
  tax?: string;

  @IsBoolean()
  @IsOptional()
  employerFee?: boolean;

  @IsBoolean()
  @IsOptional()
  vacationBasis?: boolean;

  @Matches(/^\d{0,4}$/)
  @IsOptional()
  account?: string;

  @IsIn([...AGI_BOXES, null])
  @IsOptional()
  agi?: string | null;

  @IsBoolean()
  @IsOptional()
  showOnPayslip?: boolean;

  @IsBoolean()
  @IsOptional()
  active?: boolean;

  @IsBoolean()
  @IsOptional()
  employeeCanRegister?: boolean;
}
