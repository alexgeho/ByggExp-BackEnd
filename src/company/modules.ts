// Module visibility (feature flags) for the admin panel.
//
// The effective set of modules a company sees is: the preset for its plan tier,
// adjusted by any per-company superadmin overrides. Core modules are always on
// and cannot be hidden. This is the single source of truth — the admin app asks
// the API for the resolved list rather than duplicating the matrix.

// Always available, never toggleable.
export const CORE_MODULES = [
  "dashboard",
  "approvals",
  "my-tasks",
  "profile",
  "billing",
  "modules", // the "customize menu" page itself
];

// Everything a superadmin can switch on/off. Keys match the sidebar item keys.
export const TOGGLEABLE_MODULES = [
  "projects",
  "map",
  "tasks",
  "dagbok",
  "kma",
  "avvik",
  "shifts",
  "schedule",
  "bemanning",
  "leave",
  "users",
  "offers",
  "invoices",
  "planning",
  "budget",
  "supplier-invoices",
  "expenses",
  "payroll",
  "profitability",
  "projektkalkyl",
  "clients",
  "articles",
  "tools",
  "audit",
];

// What each plan tier includes by default. Tiers match billing/plans.ts.

// "Faktura": the economy package — offers, invoices, payroll, project economy,
// receipts/expenses. "projects" is included because budget, projektkalkyl and
// profitability are per project.
const FAKTURA = [
  "projects",
  "offers",
  "invoices",
  "clients",
  "articles",
  "supplier-invoices",
  "expenses",
  "payroll",
  "planning",
  "budget",
  "profitability",
  "projektkalkyl",
  "users",
];

// "Projekt": project and crew management — projects, hours, tasks, photos,
// diary, self-inspections, deviations (avvik), planning, staffing, tools. No
// invoicing/economy.
const PROJEKT = [
  "projects",
  "map",
  "tasks",
  "dagbok",
  "kma",
  "avvik",
  "shifts",
  "schedule",
  "bemanning",
  "leave",
  "users",
  "clients",
  "tools",
];

// "Egenkontroll": solo tier — projects + AI egenkontroll only.
const EGENKONTROLL = ["projects", "kma"];

// "Dagbok": only the site diary (+ projects it hangs on). The app opens
// straight on the diary (owner 08.12).
const DAGBOK = ["projects", "dagbok"];

// "Komplett": everything, incl. offers, invoices, expenses, payroll, profitability.
const KOMPLETT = [...TOGGLEABLE_MODULES];

// Legacy presets (plans sold before 2026-09-25), kept so companies that still
// carry one see exactly what they had.
const START = [
  "projects",
  "map",
  "tasks",
  "shifts",
  "schedule",
  "bemanning",
  "users",
  "clients",
  "tools",
];

const TILLVAXT = [
  ...START,
  "leave",
  "dagbok",
  "offers",
  "invoices",
  "planning",
  "budget",
  "articles",
  "expenses",
  "projektkalkyl",
];

const PROFESSIONELL = [...TOGGLEABLE_MODULES];

export const PLAN_MODULES: Record<string, string[]> = {
  faktura: FAKTURA,
  projekt: PROJEKT,
  komplett: KOMPLETT,
  egenkontroll: EGENKONTROLL,
  dagbok: DAGBOK,
  start: START,
  tillvaxt: TILLVAXT,
  professionell: PROFESSIONELL,
};

// Companies with no assigned plan (trials, legacy) get everything by default —
// hiding is opt-in via overrides, so nothing breaks for existing tenants.
const planBaseline = (plan?: string | null): string[] =>
  plan && PLAN_MODULES[plan] ? PLAN_MODULES[plan] : TOGGLEABLE_MODULES;

// What a solo Egenkontroll company keeps (+ avvik, if the plan brings it).
const SOLO_KEYS = ["projects", "kma", "avvik"];

export interface ModuleResolution {
  plan: string | null;
  planModules: string[];
  overrides: Record<string, boolean>;
  enabled: string[];
  maxUsers: number | null;
}

export function resolveModules(company: {
  plan?: string | null;
  moduleOverrides?: Record<string, boolean> | null;
  maxUsers?: number | null;
}): ModuleResolution {
  const base = planBaseline(company.plan);
  const overrides = company.moduleOverrides || {};
  let enabledToggleable = TOGGLEABLE_MODULES.filter((key) =>
    key in overrides ? Boolean(overrides[key]) : base.includes(key),
  );
  // A company trimmed down to egenkontroll (only kma/projects left on) stays
  // that way when a new module (avvik) is added to its plan — otherwise the
  // app would drop it out of solo Egenkontroll mode. An explicit override wins.
  if (
    !("avvik" in overrides) &&
    enabledToggleable.includes("avvik") &&
    enabledToggleable.every((k) => SOLO_KEYS.includes(k))
  ) {
    enabledToggleable = enabledToggleable.filter((k) => k !== "avvik");
  }
  return {
    plan: company.plan ?? null,
    planModules: base,
    overrides,
    enabled: [...CORE_MODULES, ...enabledToggleable],
    maxUsers: company.maxUsers ?? null,
  };
}

// Keep only recognised, non-core keys so callers can't smuggle junk into the
// stored overrides map.
export function sanitizeOverrides(
  input: Record<string, unknown> | null | undefined,
): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  if (!input || typeof input !== "object") return out;
  for (const key of TOGGLEABLE_MODULES) {
    if (key in input && input[key] !== null && input[key] !== undefined) {
      out[key] = Boolean(input[key]);
    }
  }
  return out;
}
