// Weather for a diary day from Open-Meteo (free, no key; only the project's
// coordinates are sent). The forecast API also serves the last ~90 days, older
// days come from the archive API.

// WMO weather code → short Swedish text.
export function weatherText(code: number | null | undefined): string {
  if (code === null || code === undefined) return "";
  if (code === 0) return "Klart";
  if (code <= 2) return "Halvklart";
  if (code === 3) return "Mulet";
  if (code === 45 || code === 48) return "Dimma";
  if (code >= 51 && code <= 57) return "Duggregn";
  if (code >= 61 && code <= 67) return "Regn";
  if (code >= 71 && code <= 77) return "Snö";
  if (code >= 80 && code <= 82) return "Regnskurar";
  if (code >= 85 && code <= 86) return "Snöbyar";
  if (code >= 95) return "Åska";
  return "";
}

const svNum = (n: number) =>
  n.toLocaleString("sv-SE", { maximumFractionDigits: 0 });

export type DayWeather = { weather: string; temperature: string };

// "Regn, 4 mm, vind 6 m/s" + "3–8 °C". Empty strings when unknown.
export function formatDayWeather(d: {
  code?: number | null;
  tMin?: number | null;
  tMax?: number | null;
  precipitation?: number | null;
  windMax?: number | null;
}): DayWeather {
  const parts = [weatherText(d.code)];
  if (typeof d.precipitation === "number" && d.precipitation >= 0.5)
    parts.push(`${svNum(d.precipitation)} mm`);
  if (typeof d.windMax === "number") parts.push(`vind ${svNum(d.windMax)} m/s`);
  const temperature =
    typeof d.tMin === "number" && typeof d.tMax === "number"
      ? `${svNum(d.tMin)}–${svNum(d.tMax)} °C`
      : "";
  return { weather: parts.filter(Boolean).join(", "), temperature };
}

export async function fetchDayWeather(
  lat: number,
  lng: number,
  date: string,
  fetchImpl: typeof fetch = fetch,
): Promise<DayWeather | null> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const ageDays =
    (Date.now() - new Date(`${date}T12:00:00Z`).getTime()) / 864e5;
  if (ageDays < -15) return null; // too far ahead for a forecast
  const host =
    ageDays > 85
      ? "https://archive-api.open-meteo.com/v1/archive"
      : "https://api.open-meteo.com/v1/forecast";
  const q = new URLSearchParams({
    latitude: String(lat),
    longitude: String(lng),
    daily:
      "weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,wind_speed_10m_max",
    wind_speed_unit: "ms",
    timezone: "Europe/Stockholm",
    start_date: date,
    end_date: date,
  });
  try {
    const res = await fetchImpl(`${host}?${q}`, {
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) return null;
    const j = (await res.json()) as {
      daily?: Record<string, (number | null)[]>;
    };
    const d = j.daily || {};
    const out = formatDayWeather({
      code: d.weather_code?.[0],
      tMin: d.temperature_2m_min?.[0],
      tMax: d.temperature_2m_max?.[0],
      precipitation: d.precipitation_sum?.[0],
      windMax: d.wind_speed_10m_max?.[0],
    });
    return out.weather || out.temperature ? out : null;
  } catch {
    return null;
  }
}
