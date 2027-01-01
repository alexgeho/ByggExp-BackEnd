jest.mock("expo-server-sdk", () => ({ Expo: class {} }));
jest.mock("../invoices/puppeteer-launch", () => ({
  launchForInvoicePdf: jest.fn(),
}));
import { ForbiddenException } from "@nestjs/common";
import { UserRole } from "../users/schemas/user.schema";
import { ShiftsService } from "./shifts.service";

const build = (workerCompanyId: string) => {
  const find = jest.fn(() => ({
    sort: () => ({ exec: async () => [] }),
  }));
  const userModel = {
    findById: jest.fn(() => ({
      select: () => ({ exec: async () => ({ companyId: workerCompanyId }) }),
    })),
  };
  const none = {} as never;
  const service = new ShiftsService(
    none,
    none,
    none,
    userModel as never,
    none,
    none,
    none,
    { find } as never,
    none,
    none,
  );
  return { service, find };
};

describe("ShiftsService.listLoosePhotos", () => {
  it("an admin sees an employee's loose photos in the same company", async () => {
    const { service, find } = build("c1");
    await service.listLoosePhotos(
      { userId: "boss", role: UserRole.CompanyAdmin, companyId: "c1" },
      "w1",
    );
    expect(find).toHaveBeenCalledWith({ workerId: "w1" });
  });

  it("an admin of another company is refused", async () => {
    const { service } = build("c2");
    await expect(
      service.listLoosePhotos(
        { userId: "boss", role: UserRole.CompanyAdmin, companyId: "c1" },
        "w1",
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it("a worker always gets only their own", async () => {
    const { service, find } = build("c1");
    await service.listLoosePhotos(
      { userId: "w2", role: UserRole.Worker, companyId: "c1" },
      "w1",
    );
    expect(find).toHaveBeenCalledWith({ workerId: "w2" });
  });
});
