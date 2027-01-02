import { companyDocumentEmail } from "./document-email";
import type { Model } from "mongoose";
import { companyReplyTo } from "../mail/company-reply-to";

describe("companyDocumentEmail", () => {
  it("uses the invoice e-mail when set", () => {
    expect(
      companyDocumentEmail({
        email: "login@a.se",
        invoiceEmail: " faktura@a.se ",
      }),
    ).toBe("faktura@a.se");
  });

  it("falls back to the company e-mail when empty or missing", () => {
    expect(
      companyDocumentEmail({ email: "login@a.se", invoiceEmail: "" }),
    ).toBe("login@a.se");
    expect(companyDocumentEmail({ email: "login@a.se" })).toBe("login@a.se");
    expect(companyDocumentEmail(null)).toBe("");
  });
});

describe("companyReplyTo", () => {
  function model(
    company: Record<string, unknown>,
    adminEmail = "admin@a.se",
  ): Model<any> {
    const chain = (value: unknown) => ({
      select: () => ({ lean: () => ({ exec: () => Promise.resolve(value) }) }),
      sort: () => ({
        select: () => ({
          lean: () => ({ exec: () => Promise.resolve(value) }),
        }),
      }),
    });
    return {
      findById: () => chain(company),
      db: { model: () => ({ findOne: () => chain({ email: adminEmail }) }) },
    } as unknown as Model<any>;
  }

  it("documents: the invoice e-mail wins when set", async () => {
    await expect(
      companyReplyTo(model({ invoiceEmail: "Faktura@A.se" }), "c1", {
        documents: true,
      }),
    ).resolves.toBe("faktura@a.se");
  });

  it("documents: without an invoice e-mail keeps the first admin's login", async () => {
    await expect(
      companyReplyTo(model({ invoiceEmail: "" }), "c1", { documents: true }),
    ).resolves.toBe("admin@a.se");
  });

  it("other mails ignore the invoice e-mail", async () => {
    await expect(
      companyReplyTo(model({ invoiceEmail: "faktura@a.se" }), "c1"),
    ).resolves.toBe("admin@a.se");
  });
});
