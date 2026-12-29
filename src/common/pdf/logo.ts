import { existsSync } from "fs";
import { readFile } from "fs/promises";
import path from "path";
import sharp from "sharp";

// Longest side of the logo embedded in a PDF. The logo box is at most 165×90
// css px, so 600 px stays sharp in print and keeps the PDF small.
const LOGO_MAX_SIDE = 600;

/**
 * The company logo (a local upload path such as /uploads/logo.png) as a data
 * URL for the invoice/offer PDF. Transparent or white margins around the
 * picture are cut off (owner 2026-12-29: the Agry logo had ~30 % empty border
 * and came out tiny), so the logo itself fills the logo box. Falls back to the
 * original file when the image cannot be processed.
 */
export async function logoDataUrlFor(logoUrl?: string | null): Promise<string> {
  if (
    !logoUrl ||
    logoUrl.startsWith("http://") ||
    logoUrl.startsWith("https://")
  ) {
    return "";
  }

  const relativePath = logoUrl.startsWith("/") ? logoUrl.slice(1) : logoUrl;
  const candidates = [
    path.join(process.cwd(), relativePath),
    path.join(process.cwd(), "public", relativePath),
  ];

  for (const filePath of candidates) {
    if (!existsSync(filePath)) {
      continue;
    }
    const buffer = await readFile(filePath);
    const ext = path.extname(filePath).slice(1).toLowerCase() || "png";
    if (ext === "svg") {
      return `data:image/svg+xml;base64,${buffer.toString("base64")}`;
    }
    try {
      const png = await trimLogo(buffer);
      return `data:image/png;base64,${png.toString("base64")}`;
    } catch {
      return `data:image/${ext};base64,${buffer.toString("base64")}`;
    }
  }

  return "";
}

/** Cut the empty border (transparent or near-white) and cap the size. */
export async function trimLogo(buffer: Buffer): Promise<Buffer> {
  const trimmed = await sharp(buffer)
    .rotate()
    .trim({ threshold: 10 })
    .toBuffer();
  return sharp(trimmed)
    .resize({
      width: LOGO_MAX_SIDE,
      height: LOGO_MAX_SIDE,
      fit: "inside",
      withoutEnlargement: true,
    })
    .png()
    .toBuffer();
}
