import { Transform } from "class-transformer";
import {
  IsDateString,
  IsIn,
  IsMongoId,
  IsNumber,
  IsOptional,
  Max,
  Min,
} from "class-validator";

const num = ({ value }: { value: unknown }) =>
  typeof value === "string" && value.trim() !== "" ? Number(value) : value;

// The app on a «Resa» order with a planned route: the driver left the
// corridor, or came back (owner 05.12).
export class TripRouteEventDto {
  @IsMongoId()
  projectId: string;

  @IsIn(["left", "returned"])
  type: "left" | "returned";

  @IsDateString()
  @IsOptional()
  at?: string;

  @Transform(num)
  @IsNumber()
  @Min(-90)
  @Max(90)
  @IsOptional()
  latitude?: number;

  @Transform(num)
  @IsNumber()
  @Min(-180)
  @Max(180)
  @IsOptional()
  longitude?: number;

  // «left»: how far from the route.
  @Transform(num)
  @IsNumber()
  @Min(0)
  @Max(2000)
  @IsOptional()
  distanceKm?: number;

  // «returned»: km and minutes outside so far.
  @Transform(num)
  @IsNumber()
  @Min(0)
  @Max(2000)
  @IsOptional()
  deviationKm?: number;

  @Transform(num)
  @IsNumber()
  @Min(0)
  @Max(1440)
  @IsOptional()
  deviationMinutes?: number;
}
