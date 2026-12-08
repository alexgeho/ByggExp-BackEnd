// "2026-12-08 16:05" in Swedish time.
export function stockholmStamp(d: Date): string {
  return d
    .toLocaleString("sv-SE", {
      timeZone: "Europe/Stockholm",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    })
    .slice(0, 16);
}

// "Anna Berg 8 h, Ali K 7,5 h" from the day's shifts (one line per worker).
export function crewFromShifts(
  shifts: {
    workerId: string;
    durationMs?: number;
    manualDurationMs?: number | null;
  }[],
  names: Map<string, string>,
): { crewCount: number; personnel: string } {
  const ms = new Map<string, number>();
  for (const s of shifts) {
    const id = String(s.workerId);
    const dur =
      typeof s.manualDurationMs === "number"
        ? s.manualDurationMs
        : s.durationMs || 0;
    ms.set(id, (ms.get(id) || 0) + dur);
  }
  const parts = [...ms.entries()].map(([id, total]) => {
    const h = Math.round((total / 36e5) * 2) / 2;
    const hours = h > 0 ? ` ${h.toLocaleString("sv-SE")} h` : "";
    return `${names.get(id) || "Okänd"}${hours}`;
  });
  return { crewCount: ms.size, personnel: parts.join(", ") };
}
