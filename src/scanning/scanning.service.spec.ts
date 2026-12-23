import sharp from "sharp";
import { PDFDocument } from "pdf-lib";
import { MAX_SCAN_PDF_PAGES, ScanningService } from "./scanning.service";

async function pdfWithPages(n: number): Promise<Buffer> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < n; i++) doc.addPage();
  return Buffer.from(await doc.save());
}

async function pageCount(buffer: Buffer): Promise<number> {
  return (await PDFDocument.load(buffer)).getPageCount();
}

describe("ScanningService.firstPdfPages", () => {
  const service = new ScanningService();

  it("sends only the first pages of a long PDF", async () => {
    const out = await service.firstPdfPages(await pdfWithPages(15));
    expect(await pageCount(out)).toBe(MAX_SCAN_PDF_PAGES);
  });

  it("leaves a short PDF untouched", async () => {
    const input = await pdfWithPages(3);
    expect(await service.firstPdfPages(input)).toBe(input);
  });

  it("returns an unreadable file as-is", async () => {
    const junk = Buffer.from("not a pdf");
    expect(await service.firstPdfPages(junk)).toBe(junk);
  });
});

describe("ScanningService.normalizeImage", () => {
  const service = new ScanningService() as unknown as {
    normalizeImage(
      b: Buffer,
      m: string,
    ): Promise<{ buffer: Buffer; mimetype: string }>;
  };

  it("shrinks a >10 MB photo below the API's 10 MB image limit", async () => {
    const w = 6000;
    const h = 4500;
    const raw = Buffer.alloc(w * h * 3);
    for (let i = 0; i < raw.length; i++) raw[i] = (Math.random() * 255) | 0;
    const big = await sharp(raw, { raw: { width: w, height: h, channels: 3 } })
      .png()
      .toBuffer();
    expect(big.length).toBeGreaterThan(10 * 1024 * 1024);
    const out = await service.normalizeImage(big, "image/png");
    expect(out.mimetype).toBe("image/jpeg");
    expect(out.buffer.toString("base64").length).toBeLessThan(5 * 1024 * 1024);
  }, 30000);

  it("leaves a PDF untouched", async () => {
    const pdf = await pdfWithPages(1);
    expect((await service.normalizeImage(pdf, "application/pdf")).buffer).toBe(
      pdf,
    );
  });
});
