import { IsNotEmpty, IsOptional, IsString } from "class-validator";

export class StartShiftDto {
  @IsString()
  @IsNotEmpty()
  projectId: string;

  // "gps" marks a geofence auto-start (logged as CheckedIn / Gps); absent or
  // anything else is a manual start.
  @IsString()
  @IsOptional()
  source?: string;
}
