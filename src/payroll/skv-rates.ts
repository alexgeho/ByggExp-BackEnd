// Skatteverket's amounts per income year for traktamente and milersättning
// (skattefritt). Updated once a year. Sources: skatteverket.se «Belopp och
// procentsatser för inkomståret 2026» and SKV 354. Måltidsreduktion inrikes
// is a share of the heldag amount: frukost 20 %, lunch eller middag 35 %.

export type SkvRates = {
  year: number;
  fullDay: number; // heldag inrikes
  halfDay: number;
  night: number; // nattraktamente (no logi paid)
  fullDay70: number; // after 3 months
  fullDay50: number; // after 2 years
  mealBreakfast: number;
  mealLunch: number; // lunch eller middag
  carPrivate: number; // kr/mil, own car
  carCompanyFossil: number; // kr/mil, förmånsbil bensin/diesel
  carCompanyEl: number; // kr/mil, förmånsbil el
};

const meal = (fullDay: number, pct: number) =>
  Math.round((fullDay * pct) / 100);

function year(
  y: number,
  fullDay: number,
  car: [number, number, number],
): SkvRates {
  return {
    year: y,
    fullDay,
    halfDay: fullDay / 2,
    night: fullDay / 2,
    fullDay70: Math.round(fullDay * 0.7),
    fullDay50: fullDay / 2,
    mealBreakfast: meal(fullDay, 20),
    mealLunch: meal(fullDay, 35),
    carPrivate: car[0],
    carCompanyFossil: car[1],
    carCompanyEl: car[2],
  };
}

export const SKV_RATES: SkvRates[] = [
  year(2025, 290, [25, 12, 9.5]),
  year(2026, 300, [25, 12, 9.5]),
];

// The year's amounts; a year not in the table uses the latest one before it
// (or the first) so a run is never left without a price.
export function skvRatesFor(y: number): SkvRates {
  const sorted = [...SKV_RATES].sort((a, b) => a.year - b.year);
  let pick = sorted[0];
  for (const r of sorted) if (r.year <= y) pick = r;
  return pick;
}

export function skvAmount(y: number, key?: string | null): number | null {
  if (!key) return null;
  const v = (skvRatesFor(y) as Record<string, number>)[key];
  return typeof v === "number" ? v : null;
}
