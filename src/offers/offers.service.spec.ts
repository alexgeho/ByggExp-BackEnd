import { UserRole } from "../users/schemas/user.schema";
import { OffersService } from "./offers.service";
import { UpdateOfferDto } from "./dto/update-offer.dto";

jest.mock("../invoices/puppeteer-launch", () => ({
  launchForInvoicePdf: jest.fn(),
}));

describe("OffersService.update", () => {
  function setup(stored: Record<string, unknown>) {
    const offer: Record<string, unknown> = {
      ...stored,
      save: jest.fn(async () => undefined),
    };
    const offerModel = {
      findById: () => ({ exec: async () => offer }),
    };
    const service = new OffersService(
      offerModel as never,
      {} as never,
      {} as never,
    );
    return { service, offer };
  }

  const user = { role: UserRole.CompanyAdmin, companyId: "c1" } as never;

  it("keeps stored fields that the request left out (undefined)", async () => {
    const { service, offer } = setup({
      companyId: "c1",
      country: "SE",
      companyName: "Kund AB",
      description: "Stored text",
      items: [{ quantity: 2, price: 100, vatRate: 25 }],
    });
    const dto = Object.assign(new UpdateOfferDto(), {
      companyName: undefined,
      description: "New text",
    });

    await service.update("o1", dto, user);

    expect(offer.companyName).toBe("Kund AB");
    expect(offer.description).toBe("New text");
    expect(offer.total).toBe(250);
    expect(offer.save).toHaveBeenCalled();
  });
});
