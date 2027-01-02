// «Endast automatisk stämpling (GPS)» — company setting (owner 02.01.2027).
// When on, a worker's shift is started / paused / resumed / ended only by the
// app's geofence, never by a tap, and the worker cannot type in their own
// hours. Admins and arbetsledare still correct shifts.

export const GPS_ONLY_STAMP_MESSAGE =
  "Ditt företag använder endast automatisk stämpling (GPS). Arbetspasset startas och stoppas automatiskt på arbetsplatsen.";

export const GPS_ONLY_HOURS_MESSAGE =
  "Ditt företag använder endast automatisk stämpling (GPS). Timmarna kan bara ändras av arbetsledaren.";

// Completions the app makes on its own: leaving the area and switching order.
export const AUTOMATIC_COMPLETE_REASONS = [
  "outside_project_area",
  "project_switched",
];
