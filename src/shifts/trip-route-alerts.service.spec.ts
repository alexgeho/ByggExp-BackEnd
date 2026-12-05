jest.mock("expo-server-sdk", () => ({ Expo: class {} }));
import { ForbiddenException } from "@nestjs/common";
import { TripRouteAlertsService } from "./trip-route-alerts.service";

const chain = (value: unknown) => ({
  select: () => ({ lean: () => ({ exec: async () => value }) }),
});

const project = {
  _id: "p1",
  name: "Resa",
  companyId: "c1",
  ownerId: "boss",
  projectManagerId: "pm",
  projectAdmins: [],
  location: "Industrivägen 4, Solna",
  tripRoute: { toLocation: "Storgatan 12, Uppsala" },
};

const build = (users: Array<{ _id: string; email: string }>) => {
  const projectModel = { findById: jest.fn(() => chain(project)) };
  const userModel = {
    findById: jest.fn(() => chain({ name: "Erik Larsson" })),
    find: jest.fn(() => chain(users)),
  };
  const notifications = { sendToUsers: jest.fn().mockResolvedValue({}) };
  const mail = {
    sendTripRouteAlertEmail: jest.fn().mockResolvedValue(undefined),
  };
  const service = new TripRouteAlertsService(
    projectModel as any,
    userModel as any,
    notifications as any,
    mail as any,
  );
  return { service, notifications, mail, userModel };
};

describe("TripRouteAlertsService", () => {
  it("«left»: push and e-mail to the boss, never to the driver", async () => {
    const { service, notifications, mail } = build([
      { _id: "boss", email: "boss@firma.se" },
      { _id: "driver", email: "erik@firma.se" },
    ]);
    const res = await service.report({ userId: "driver", companyId: "c1" }, {
      projectId: "p1",
      type: "left",
      distanceKm: 3.4,
      latitude: 59.5,
      longitude: 17.9,
    } as any);
    expect(res).toEqual({ notified: 1 });
    const [ids, payload] = notifications.sendToUsers.mock.calls[0];
    expect(ids).toEqual(["boss"]);
    expect(payload.title).toBe("Erik L. har lämnat rutten");
    expect(payload.body).toContain(
      "Industrivägen 4, Solna → Storgatan 12, Uppsala",
    );
    expect(payload.body).toContain("3,4 km från rutten");
    expect(mail.sendTripRouteAlertEmail).toHaveBeenCalledWith(
      ["boss@firma.se"],
      expect.objectContaining({ latitude: 59.5, longitude: 17.9 }),
    );
  });

  it("«returned» says how long and how far", async () => {
    const { service, notifications } = build([{ _id: "boss", email: "" }]);
    await service.report({ userId: "driver", companyId: "c1" }, {
      projectId: "p1",
      type: "returned",
      deviationKm: 7.2,
      deviationMinutes: 19,
    } as any);
    const [, payload] = notifications.sendToUsers.mock.calls[0];
    expect(payload.title).toBe("Erik L. är tillbaka på rutten");
    expect(payload.body).toContain("avvikelse 19 min, +7,2 km");
  });

  it("another company's order is refused", async () => {
    const { service } = build([]);
    await expect(
      service.report({ userId: "x", companyId: "other" }, {
        projectId: "p1",
        type: "left",
      } as any),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
});
