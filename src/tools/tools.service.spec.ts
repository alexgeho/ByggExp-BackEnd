import { ToolsService } from "./tools.service";
import { ToolEventType } from "./schemas/tool-event.schema";
import { UserRole } from "../users/schemas/user.schema";

// Setting a tool to "available" releases it from its holder (owner 02.01.2027).
describe("ToolsService.update — status available", () => {
  const admin = {
    role: UserRole.CompanyAdmin,
    companyId: "c1",
    userId: "admin1",
  };

  const makeTool = (fields: Record<string, unknown>) => ({
    _id: "t1",
    companyId: "c1",
    status: "available",
    workerIds: [] as string[],
    currentHolderId: null as string | null,
    photoUrl: "",
    photoUrls: [] as string[],
    save: jest.fn().mockResolvedValue(undefined),
    ...fields,
  });

  const setup = (tool: ReturnType<typeof makeTool>) => {
    const toolModel = {
      findById: jest.fn(() => ({ exec: () => Promise.resolve(tool) })),
    };
    const eventModel = { create: jest.fn().mockResolvedValue(undefined) };
    const service = new ToolsService(
      toolModel as never,
      {} as never,
      eventModel as never,
    );
    return { service, eventModel };
  };

  it("clears the holder and logs a return", async () => {
    const tool = makeTool({
      status: "occupied",
      currentHolderId: "w1",
      workerIds: ["w1"],
    });
    const { service, eventModel } = setup(tool);

    await service.update("t1", { status: "available" }, admin);

    expect(tool.status).toBe("available");
    expect(tool.currentHolderId).toBeNull();
    expect(tool.workerIds).toEqual([]);
    expect(eventModel.create).toHaveBeenCalledWith(
      expect.objectContaining({
        toolId: "t1",
        type: ToolEventType.Returned,
        fromUserId: "w1",
        toUserId: null,
        byUserId: "admin1",
      }),
    );
  });

  it("releases a tool held only via workerIds", async () => {
    const tool = makeTool({ workerIds: ["w2"] });
    const { service, eventModel } = setup(tool);

    await service.update("t1", { status: "available" }, admin);

    expect(tool.workerIds).toEqual([]);
    expect(eventModel.create).toHaveBeenCalledWith(
      expect.objectContaining({
        type: ToolEventType.Returned,
        fromUserId: "w2",
      }),
    );
  });

  it("logs nothing when nobody holds the tool", async () => {
    const tool = makeTool({ status: "in_repair" });
    const { service, eventModel } = setup(tool);

    await service.update("t1", { status: "available" }, admin);

    expect(tool.status).toBe("available");
    expect(eventModel.create).not.toHaveBeenCalled();
  });

  it("keeps the holder for other statuses", async () => {
    const tool = makeTool({ currentHolderId: "w1", workerIds: ["w1"] });
    const { service, eventModel } = setup(tool);

    await service.update("t1", { status: "broken" }, admin);

    expect(tool.currentHolderId).toBe("w1");
    expect(tool.workerIds).toEqual(["w1"]);
    expect(eventModel.create).not.toHaveBeenCalled();
  });
});
