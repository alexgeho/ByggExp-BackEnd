jest.mock("expo-server-sdk", () => ({ Expo: class {} }));
jest.mock("../invoices/puppeteer-launch", () => ({
  launchForInvoicePdf: jest.fn(),
}));
import { ForbiddenException } from "@nestjs/common";
import { UserRole } from "../users/schemas/user.schema";
import { ShiftsService } from "./shifts.service";
import {
  GPS_ONLY_HOURS_MESSAGE,
  GPS_ONLY_STAMP_MESSAGE,
} from "./gps-only-stamping";

const PAST_GUARD = "past-guard";

const build = (
  gpsOnlyStamping: boolean | undefined,
  existing: unknown = null,
) => {
  const companyFindById = jest.fn(() => ({
    select: () => ({
      lean: () => ({ exec: () => Promise.resolve({ gpsOnlyStamping }) }),
    }),
  }));
  const shiftModel = {
    findOne: jest.fn(() => ({
      sort: () => ({ exec: () => Promise.resolve(existing) }),
    })),
  };
  const userModel = {
    findById: jest.fn(() => ({
      select: () => ({ exec: () => Promise.resolve({ companyId: "c1" }) }),
    })),
  };
  const none = {} as never;
  const service = new ShiftsService(
    shiftModel as never,
    none,
    none,
    userModel as never,
    { findById: companyFindById } as never,
    none,
    none,
    none,
    none,
    none,
  );
  // Anything after the guard stops here, so a test only sees the guard.
  const past = () => Promise.reject(new Error(PAST_GUARD));
  const s = service as unknown as Record<string, jest.Mock>;
  jest.spyOn(s, "finalizeStaleShifts" as never).mockImplementation(past);
  jest.spyOn(s, "findOwnedShift" as never).mockResolvedValue({
    status: "completed",
    manualDurationMs: 3600000,
  } as never);
  jest
    .spyOn(s, "ensureProjectAccess" as never)
    .mockResolvedValue({ name: "P" } as never);
  jest.spyOn(s, "applyOvertime" as never).mockImplementation(() => {
    throw new Error(PAST_GUARD);
  });
  return { service, companyFindById };
};

const worker = { userId: "w1", role: UserRole.Worker, companyId: "c1" };
const boss = { userId: "b1", role: UserRole.CompanyAdmin, companyId: "c1" };

const refused = (p: Promise<unknown>, message = GPS_ONLY_STAMP_MESSAGE) =>
  expect(p).rejects.toEqual(new ForbiddenException(message));
const passed = (p: Promise<unknown>) => expect(p).rejects.toThrow(PAST_GUARD);

describe("Endast automatisk stämpling (GPS)", () => {
  it("refuses a worker's manual start, pause, resume and stop", async () => {
    const { service } = build(true);
    await refused(service.start(worker, { projectId: "p1" }));
    await refused(service.pause(worker, "s1", {}));
    await refused(service.resume(worker, "s1", {}));
    await refused(service.complete(worker, "s1", {}));
  });

  it("lets the geofence stamp on its own", async () => {
    const { service } = build(true);
    await passed(service.start(worker, { projectId: "p1", source: "gps" }));
    await passed(
      service.pause(worker, "s1", {
        reason: "outside_project_area",
        source: "gps",
      }),
    );
    await passed(service.resume(worker, "s1", { source: "gps" }));
    await passed(
      service.complete(worker, "s1", { reason: "project_switched" }),
    );
  });

  it("changes nothing when the setting is off", async () => {
    const { service } = build(false);
    await passed(service.start(worker, { projectId: "p1" }));
    await passed(service.pause(worker, "s1", {}));
    await passed(service.complete(worker, "s1", {}));
  });

  it("never blocks an admin, and does not even read the company", async () => {
    const { service, companyFindById } = build(true);
    await passed(service.start(boss, { projectId: "p1" }));
    await passed(service.complete(boss, "s1", {}));
    expect(companyFindById).not.toHaveBeenCalled();
  });

  it("refuses hours a worker types in, but keeps saving the same value", async () => {
    const { service } = build(true, { manualDurationMs: 3600000 });
    const base = { workerId: "w1", projectId: "p1", date: "2027-01-02" };
    await refused(
      service.addManualHours(worker, { ...base, durationMs: 7200000 }),
      GPS_ONLY_HOURS_MESSAGE,
    );
    await passed(
      service.addManualHours(worker, { ...base, durationMs: 3600000 }),
    );
    await refused(
      service.setManualHours(worker, "s1", { durationMs: 60000 }),
      GPS_ONLY_HOURS_MESSAGE,
    );
  });

  it("a worker with no saved shift may still save a note (0 hours)", async () => {
    const { service } = build(true, null);
    const base = { workerId: "w1", projectId: "p1", date: "2027-01-02" };
    await expect(
      service.addManualHours(worker, { ...base, durationMs: 0 }),
    ).rejects.not.toBeInstanceOf(ForbiddenException);
  });
});
