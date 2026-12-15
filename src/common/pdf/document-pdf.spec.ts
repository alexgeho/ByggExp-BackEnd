import { embedPdfFonts, pdfFontFaceCss } from "./document-pdf";

// The PDF servers (Linux) have no Helvetica/Arial: Liberation Sans is embedded
// from assets/fonts so the invoice looks the same everywhere.
describe("embedded PDF font", () => {
  it("embeds Liberation Sans regular and bold as data URLs", () => {
    const css = pdfFontFaceCss();
    expect(css).toContain('font-family: "Liberation Sans"');
    expect(css).toContain("font-weight: 400");
    expect(css).toContain("font-weight: 700");
    expect(css.match(/url\(data:font\/ttf;base64,AAEAAA/g)).toHaveLength(2);
  });

  it("puts the @font-face rules into the first <style> of the document", () => {
    const html = embedPdfFonts(
      "<html><head><style>body{}</style></head><body></body></html>",
    );
    expect(html.indexOf("@font-face")).toBeGreaterThan(html.indexOf("<style>"));
    expect(html.indexOf("@font-face")).toBeLessThan(html.indexOf("body{}"));
  });
});
