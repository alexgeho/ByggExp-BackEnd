import * as bcrypt from "bcrypt";

import { AuthService } from "./auth.service";
import { UsersService } from "../users/users.service";

// Owner 30.12: a person who moved to another company (same e-mail) has only the
// newest company's account active. The old one can't sign in, its sessions end.
describe("moved account (only the newest company is active)", () => {
  const makeUser = async (
    id: string,
    companyId: string,
    plainPassword: string,
    movedAt: Date | null = null,
  ) => {
    const password = await bcrypt.hash(plainPassword, 10);
    const base = {
      _id: { toString: () => id },
      id,
      email: "worker@example.com",
      name: id,
      role: "worker",
      companyId,
      accountStatus: movedAt ? "waiting_for_approval" : "active",
      movedAt,
      password,
    };
    return { ...base, toObject: () => ({ ...base }) };
  };

  const makeAuth = (usersService: Record<string, unknown>) =>
    new AuthService(
      { logActivity: async () => undefined, ...usersService } as any,
      {} as any,
      { sign: () => "token" } as any,
      {} as any,
      { get: () => undefined } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );

  it("signs into the new company even with the same password at both", async () => {
    const oldAcc = await makeUser("old", "agry", "same", new Date());
    const newAcc = await makeUser("new", "geal", "same");
    const auth = makeAuth({ findAllByEmail: async () => [oldAcc, newAcc] });

    const res: any = await auth.login("worker@example.com", "same");

    expect(res.user.id).toBe("new");
  });

  it("refuses the old account's own password once it moved", async () => {
    const oldAcc = await makeUser("old", "agry", "oldPass", new Date());
    const newAcc = await makeUser("new", "geal", "newPass");
    const auth = makeAuth({ findAllByEmail: async () => [oldAcc, newAcc] });

    await expect(auth.login("worker@example.com", "oldPass")).rejects.toThrow();
  });

  it("ends the moved account's open sessions", async () => {
    const oldAcc = await makeUser("old", "agry", "x", new Date());
    const auth = makeAuth({ findOne: async () => oldAcc });

    expect(await auth.validateUser("old")).toBeNull();
  });

  it("retires the same e-mail at other companies only", async () => {
    let filter: any = null;
    let update: any = null;
    const service = Object.create(UsersService.prototype);
    service.userModel = {
      updateMany: (f: unknown, u: unknown) => {
        filter = f;
        update = u;
        return { exec: async () => ({ modifiedCount: 1 }) };
      },
    };

    const n = await service.retireOtherCompanyAccounts({
      _id: "new",
      email: "Worker@Example.com",
      companyId: "geal",
    });

    expect(n).toBe(1);
    expect(filter._id).toEqual({ $ne: "new" });
    expect(filter.companyId).toEqual({ $type: "string", $ne: "geal" });
    expect(new RegExp(filter.email.$regex, "i").test("worker@example.com")).toBe(true);
    expect(update.accountStatus).toBe("waiting_for_approval");
    expect(update.movedAt).toBeInstanceOf(Date);
  });
});
