// Byggdagbok PDF — one section per day, Swedish, for the client (beställare).

export type DagbokPdfEntry = {
  date: string;
  weather?: string;
  temperature?: string;
  crewCount?: number;
  personnel?: string;
  workPerformed?: string;
  deviations?: string;
  hinder?: string;
  materials?: string;
  notes?: string;
  photoUrls?: string[];
  signedByName?: string;
  signedAt?: string; // "2026-12-08 16:05" (Stockholm)
};

export type DagbokPdfData = {
  companyName: string;
  logoUrl?: string; // absolute
  projectName: string;
  projectAddress?: string;
  from: string;
  to: string;
  generatedAt: string;
  entries: DagbokPdfEntry[];
};

export function esc(value?: string | number | null): string {
  if (value === null || value === undefined) return "";
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

const multiline = (v?: string) => esc(v).replaceAll("\n", "<br />");

// Only filled rows are printed — an empty field is left out, not shown as "—".
function row(label: string, value?: string | number | null) {
  if (value === null || value === undefined || value === "" || value === 0)
    return "";
  return `<tr><th>${esc(label)}</th><td>${typeof value === "number" ? value : multiline(value)}</td></tr>`;
}

export function buildDagbokHtml(d: DagbokPdfData): string {
  const period = d.from === d.to ? d.from : `${d.from} – ${d.to}`;
  const days = d.entries
    .map((e) => {
      const weather = [e.weather, e.temperature].filter(Boolean).join(" · ");
      const photos = (e.photoUrls || [])
        .slice(0, 6)
        .map((u) => `<img src="${esc(u)}" />`)
        .join("");
      const sign = e.signedByName
        ? `<p class="sign">Signerad av ${esc(e.signedByName)}${e.signedAt ? `, ${esc(e.signedAt)}` : ""}</p>`
        : "";
      return `
      <section class="day">
        <h2>${esc(e.date)}</h2>
        <table>
          ${row("Väder", weather)}
          ${row("Antal på plats", e.crewCount)}
          ${row("Personal och timmar", e.personnel)}
          ${row("Utfört arbete", e.workPerformed)}
          ${row("ÄTA", e.deviations)}
          ${row("Hinder", e.hinder)}
          ${row("Leveranser / material", e.materials)}
          ${row("Övrigt", e.notes)}
        </table>
        ${photos ? `<div class="photos">${photos}</div>` : ""}
        ${sign}
      </section>`;
    })
    .join("");

  return `<!DOCTYPE html><html lang="sv"><head><meta charset="utf-8" />
<style>
  @page { size: A4; margin: 16mm 14mm; }
  body { font-family: -apple-system, "Segoe UI", Helvetica, Arial, sans-serif; color: #0f172a; font-size: 11px; }
  header { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid #0f172a; padding-bottom: 10px; margin-bottom: 14px; }
  header h1 { font-size: 20px; margin: 0 0 4px; }
  header .meta { color: #475569; line-height: 1.5; }
  header img { max-height: 44px; max-width: 160px; }
  .day { page-break-inside: avoid; border: 1px solid #e2e8f0; border-radius: 8px; padding: 10px 12px; margin-bottom: 10px; }
  .day h2 { font-size: 13px; margin: 0 0 6px; }
  table { width: 100%; border-collapse: collapse; }
  th { text-align: left; width: 150px; color: #475569; font-weight: 600; vertical-align: top; padding: 3px 8px 3px 0; }
  td { padding: 3px 0; vertical-align: top; }
  .photos { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
  .photos img { width: 120px; height: 90px; object-fit: cover; border-radius: 4px; }
  .sign { margin: 8px 0 0; color: #166534; font-weight: 600; }
  .empty { color: #64748b; }
  footer { margin-top: 12px; color: #94a3b8; font-size: 9px; }
</style></head><body>
  <header>
    <div>
      <h1>Byggdagbok</h1>
      <div class="meta">
        <strong>${esc(d.projectName)}</strong>${d.projectAddress ? `<br />${esc(d.projectAddress)}` : ""}<br />
        ${esc(d.companyName)} · ${esc(period)}
      </div>
    </div>
    ${d.logoUrl ? `<img src="${esc(d.logoUrl)}" />` : ""}
  </header>
  ${days || '<p class="empty">Inga anteckningar för perioden.</p>'}
  <footer>Skapad ${esc(d.generatedAt)} · ByggExp</footer>
</body></html>`;
}
