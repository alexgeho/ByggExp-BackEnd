import { buildInvoiceQrDataUrl } from "./invoice-qr";

describe("buildInvoiceQrDataUrl – plain bank account", () => {
  it("builds a QR from a bank account when there is no Bankgiro/Plusgiro", async () => {
    const url = await buildInvoiceQrDataUrl({
      companyName: "RealMar AB",
      orgNumber: "559474-9383",
      ocr: "18",
      invoiceDate: "2026-12-15",
      dueDate: "2027-01-14",
      amount: 1238,
      bankAccount: "9719 0020014",
    } as never);
    expect(url.startsWith("data:image/png;base64,")).toBe(true);
  });
  it("no account at all → no QR", async () => {
    expect(await buildInvoiceQrDataUrl({ amount: 1 } as never)).toBe("");
  });
});
