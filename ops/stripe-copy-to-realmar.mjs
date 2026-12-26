// Copies the ByggExp prices (and their products) from the old Stripe account
// (RealMar s.r.o.) to the new one (RealMar AB, 2026-12-26).
//
//   OLD_KEY=... NEW_KEY=... STRIPE_PRICE_*=<old ids> node ops/stripe-copy-to-realmar.mjs [check|run]
//
// Run from GitHub Actions (workflow "Stripe: copy prices to RealMar AB"), so the
// keys stay in GitHub secrets and are never printed. For every non-empty
// STRIPE_PRICE_* it reads the old price (amounts, tiers, extra currencies,
// interval, tax behaviour, lookup key, nickname) and creates the same price in
// the new account under a copy of its product. Safe to re-run: a price whose
// lookup key already exists in the new account is reused. Prints NAME=new_id
// (price IDs are not secret).
const MODE = process.argv[2] || "check";
const OLD = process.env.OLD_KEY;
const NEW = process.env.NEW_KEY;
if (!OLD || !NEW) throw new Error("OLD_KEY and NEW_KEY must be set");
if (OLD === NEW) throw new Error("OLD_KEY and NEW_KEY are the same account");

const API = "https://api.stripe.com/v1";

function form(obj, prefix = "", out = new URLSearchParams()) {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === "object") form(v, key, out);
    else out.append(key, String(v));
  }
  return out;
}

async function call(key, method, path, params) {
  const url = new URL(API + path);
  const init = { method, headers: { Authorization: `Bearer ${key}` } };
  if (params && method === "GET") url.search = params.toString();
  if (params && method !== "GET") {
    init.body = params;
    init.headers["Content-Type"] = "application/x-www-form-urlencoded";
  }
  const res = await fetch(url, init);
  const body = await res.json();
  if (!res.ok) {
    const e = body.error || {};
    throw new Error(`Stripe ${res.status} ${path}: ${e.message} (param ${e.param})`);
  }
  return body;
}

const amountFields = (src) => {
  const o = {};
  if (src.unit_amount_decimal != null) o.unit_amount_decimal = src.unit_amount_decimal;
  else if (src.unit_amount != null) o.unit_amount = src.unit_amount;
  return o;
};
const tiersOf = (tiers) =>
  (tiers || []).map((t) => {
    const o = { up_to: t.up_to == null ? "inf" : t.up_to };
    if (t.flat_amount_decimal != null) o.flat_amount_decimal = t.flat_amount_decimal;
    else if (t.flat_amount != null) o.flat_amount = t.flat_amount;
    if (t.unit_amount_decimal != null) o.unit_amount_decimal = t.unit_amount_decimal;
    else if (t.unit_amount != null) o.unit_amount = t.unit_amount;
    return o;
  });

const productMap = new Map(); // old product id -> new product id
const me = await call(NEW, "GET", "/account");
const oldMe = await call(OLD, "GET", "/account");
console.log(`# old account ${oldMe.id} (${oldMe.settings?.dashboard?.display_name}) -> new ${me.id} (${me.settings?.dashboard?.display_name}), mode=${MODE}`);

async function newProductFor(oldProductId) {
  if (productMap.has(oldProductId)) return productMap.get(oldProductId);
  const p = await call(OLD, "GET", `/products/${oldProductId}`);
  const found = await call(NEW, "GET", "/products/search", new URLSearchParams({ query: `metadata['copied_from']:'${p.id}'` }));
  let id = found.data[0]?.id;
  if (!id && MODE === "run") {
    const created = await call(NEW, "POST", "/products", form({
      name: p.name, description: p.description || undefined,
      metadata: { ...p.metadata, copied_from: p.id },
      tax_code: typeof p.tax_code === "string" ? p.tax_code : p.tax_code?.id,
    }));
    id = created.id;
  }
  productMap.set(oldProductId, id || `(new copy of ${p.name})`);
  return productMap.get(oldProductId);
}

const names = Object.keys(process.env).filter((k) => k.startsWith("STRIPE_PRICE_") && process.env[k]).sort();
for (const name of names) {
  const oldId = process.env[name];
  const q = new URLSearchParams();
  q.append("expand[]", "tiers");
  q.append("expand[]", "currency_options");
  let p = await call(OLD, "GET", `/prices/${oldId}`, q);
  const curs = Object.keys(p.currency_options || {}).filter((c) => c !== p.currency);
  if (p.billing_scheme === "tiered" && curs.length) {
    const q2 = new URLSearchParams();
    q2.append("expand[]", "tiers");
    for (const c of curs) q2.append("expand[]", `currency_options.${c}.tiers`);
    p = await call(OLD, "GET", `/prices/${oldId}`, q2);
  }
  const lookup = p.lookup_key || `copied_${p.id}`;
  const existing = await call(NEW, "GET", "/prices", new URLSearchParams({ "lookup_keys[]": lookup }));
  if (existing.data[0]) {
    console.log(`${name}=${existing.data[0].id}`);
    continue;
  }
  const product = await newProductFor(p.product);
  const params = {
    product, currency: p.currency, nickname: p.nickname || undefined,
    lookup_key: lookup, tax_behavior: p.tax_behavior !== "unspecified" ? p.tax_behavior : undefined,
    metadata: { ...p.metadata, copied_from: p.id },
    recurring: p.recurring ? {
      interval: p.recurring.interval, interval_count: p.recurring.interval_count,
      usage_type: p.recurring.usage_type,
    } : undefined,
    billing_scheme: p.billing_scheme,
  };
  if (p.billing_scheme === "tiered") {
    params.tiers_mode = p.tiers_mode;
    params.tiers = tiersOf(p.tiers);
  } else Object.assign(params, amountFields(p));
  if (curs.length) {
    params.currency_options = {};
    for (const c of curs) {
      const co = p.currency_options[c];
      const o = { tax_behavior: co.tax_behavior !== "unspecified" ? co.tax_behavior : undefined };
      if (p.billing_scheme === "tiered") o.tiers = tiersOf(co.tiers);
      else Object.assign(o, amountFields(co));
      params.currency_options[c] = o;
    }
  }
  const summary = p.billing_scheme === "tiered"
    ? `tiered ${JSON.stringify(params.tiers)}` : `${params.unit_amount ?? params.unit_amount_decimal}`;
  if (MODE !== "run") {
    console.log(`# would create ${name}: ${p.currency} ${p.recurring?.interval} ${summary} +[${curs.join(",")}] "${p.nickname}"`);
    continue;
  }
  const created = await call(NEW, "POST", "/prices", form(params));
  console.log(`${name}=${created.id}`);
}
