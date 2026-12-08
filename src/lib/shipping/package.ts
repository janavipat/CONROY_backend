import { env } from "../../config/env.js";

/**
 * Package and SKU rules for shipments — CONROY ships in PLASTIC (poly) BAGS.
 *
 * Kept free of database and network access so the rules can be unit-tested
 * and reasoned about on their own. No value here is ever guessed:
 *
 *   product weight   = Σ (each product's own unit weight, products.weight_g × quantity)
 *   bags             = 1 per item (1 item = 1 bag, 2 items = 2 bags, …)
 *   packaging weight = bag weight (SHIPPING_PACKAGING.bagWeightG) × bags
 *   parcel weight    = product weight + packaging weight
 *   dimensions       = the MEASURED outer size of the packed parcel for that
 *                      number of bags (SHIPPING_PACKAGING.parcels["<bags>"]) —
 *                      never one bag's size multiplied up
 *
 * One Shiprocket order = one parcel (one length × breadth × height × weight).
 * Several separate pieces under one AWB (Shiprocket "MPS") must be enabled on
 * the account by Shiprocket first, so an order's bags travel together as ONE
 * parcel whose measured size is configured per bag count.
 *
 * Anything missing — a product's weight, the bag weight, the measured size
 * for this many bags — stops the booking with an error naming exactly what to
 * set. A courier is never sent an invented weight or size.
 *
 * One explicit, operator-chosen exception: SHIPPING_PACKAGING.fallbackItemWeightG.
 * When it is configured, an item whose product has no weight_g is declared at
 * that weight per unit (the same 650 g rule production already applies to
 * Delhivery in createShipment.ts), and the package lists those products in
 * fallbackWeightTitles so every use is visible. Unset, nothing is defaulted.
 */

/**
 * The SKU a courier sees for one order line. Shiprocket requires one per
 * item; CONROY's products often have none, so a stable SKU is derived from
 * what identifies the physical item: the product handle plus the size.
 * Snapshotted onto order_items at checkout, so a later catalogue edit can't
 * change what an existing order ships as. This is an identifier, not a
 * product fact — it is never shown to the customer as anything else.
 */
export function deriveSku(productSku: string | null | undefined, handle: string, size: string): string {
  const own = productSku?.trim();
  if (own) return own.slice(0, 50);
  const safe = `${handle}-${size}`.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/-+/g, "-");
  return safe.slice(0, 50);
}

export interface PackageDimensionsCm {
  length: number;
  breadth: number;
  height: number;
}

/** CONROY's packaging (SHIPPING_PACKAGING), measured — never inferred. */
export interface PackagingConfig {
  /** Weight of ONE empty plastic bag, grams (0 = already included in the item weight). */
  bagWeightG: number | null;
  /** Per-unit weight declared for a product with no weight_g; null = refuse instead. */
  fallbackItemWeightG: number | null;
  /** Measured outer size of the packed parcel, by number of bags in it. */
  parcels: Record<number, PackageDimensionsCm>;
  errors: string[];
}

export interface PackageLineBreakdown {
  title: string;
  quantity: number;
  unitWeightG: number;
  productWeightG: number;
  bags: number;
  packagingWeightG: number;
}

export interface ShipmentPackage {
  /** Total parcel weight in grams: products + bags. */
  weightG: number;
  /** Product weight alone, grams. */
  productWeightG: number;
  /** Plastic bags alone, grams. */
  packagingWeightG: number;
  /** Number of plastic bags (= items). */
  bags: number;
  dimensionsCm: PackageDimensionsCm;
  /** Label for the packaging used, e.g. "poly-bag×2". */
  boxCode: string;
  units: number;
  lines: PackageLineBreakdown[];
  /** Products declared at fallbackItemWeightG because they have no weight_g. */
  fallbackWeightTitles: string[];
}

export interface PackageLine {
  title: string;
  quantity: number;
  weightG?: number | null;
}

export type PackageResult = { ok: true; pkg: ShipmentPackage } | { ok: false; errors: string[] };

/** Shiprocket: every side "must be more than 0.5" cm; weight "more than 0" kg. */
const MIN_SIDE_CM = 0.5;

/**
 * Parses SHIPPING_PACKAGING:
 *   {"bagWeightG": <g per empty bag>,
 *    "parcels": {"1": {"lengthCm":…,"breadthCm":…,"heightCm":…}, "2": {…}, …}}
 * Every invalid part is reported, not skipped.
 */
export function parsePackagingConfig(raw: string = env.SHIPPING_PACKAGING): PackagingConfig {
  const empty: PackagingConfig = { bagWeightG: null, fallbackItemWeightG: null, parcels: {}, errors: [] };
  if (!raw.trim()) return empty;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { ...empty, errors: ["SHIPPING_PACKAGING is not valid JSON."] };
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ...empty, errors: ['SHIPPING_PACKAGING must be an object: {"bagWeightG": …, "parcels": {"1": {…}}}.'] };
  }
  const v = value as { bagWeightG?: unknown; fallbackItemWeightG?: unknown; parcels?: unknown };
  const errors: string[] = [];

  let bagWeightG: number | null = null;
  if (v.bagWeightG !== undefined && v.bagWeightG !== null) {
    if (typeof v.bagWeightG === "number" && v.bagWeightG >= 0) bagWeightG = v.bagWeightG;
    else errors.push("SHIPPING_PACKAGING.bagWeightG must be a number of grams, 0 or more.");
  }

  let fallbackItemWeightG: number | null = null;
  if (v.fallbackItemWeightG !== undefined && v.fallbackItemWeightG !== null) {
    if (typeof v.fallbackItemWeightG === "number" && v.fallbackItemWeightG > 0) fallbackItemWeightG = v.fallbackItemWeightG;
    else errors.push("SHIPPING_PACKAGING.fallbackItemWeightG must be a number of grams above 0.");
  }

  const parcels: Record<number, PackageDimensionsCm> = {};
  if (v.parcels !== undefined) {
    if (!v.parcels || typeof v.parcels !== "object" || Array.isArray(v.parcels)) {
      errors.push("SHIPPING_PACKAGING.parcels must be an object keyed by number of bags.");
    } else {
      for (const [k, d] of Object.entries(v.parcels as Record<string, unknown>)) {
        const bags = Number(k);
        const e = d as Record<string, unknown>;
        const num = (x: string) => (typeof e?.[x] === "number" ? (e[x] as number) : NaN);
        const bad = ["lengthCm", "breadthCm", "heightCm"].filter((x) => !(num(x) > MIN_SIDE_CM));
        if (!Number.isInteger(bags) || bags < 1) {
          errors.push(`SHIPPING_PACKAGING.parcels key "${k}" must be a bag count (1, 2, 3 …).`);
        } else if (bad.length) {
          errors.push(`SHIPPING_PACKAGING.parcels["${k}"]: invalid or missing ${bad.join(", ")} (each > ${MIN_SIDE_CM} cm).`);
        } else {
          parcels[bags] = { length: num("lengthCm"), breadth: num("breadthCm"), height: num("heightCm") };
        }
      }
    }
  }
  return { bagWeightG, fallbackItemWeightG, parcels, errors };
}

/** One bag per item — the client's packaging rule. */
export function bagsFor(quantity: number): number {
  return quantity;
}

/**
 * The parcel for a whole order: weight per product and quantity, plastic bags
 * per item, measured dimensions for that many bags. Returns every problem at
 * once so an operator can fix them in one go.
 */
export function buildPackage(lines: PackageLine[], config: PackagingConfig = parsePackagingConfig()): PackageResult {
  const errors: string[] = [...config.errors];

  if (!lines.length) errors.push("The order has no items to pack.");
  const badQty = lines.filter((l) => !Number.isInteger(l.quantity) || l.quantity < 1);
  if (badQty.length) errors.push(`Invalid quantity for: ${badQty.map((l) => l.title).join(", ")}.`);

  const weighed = (l: PackageLine) => typeof l.weightG === "number" && l.weightG > 0;
  const unweighed = lines.filter((l) => !weighed(l));
  const fallbackG = config.fallbackItemWeightG;
  if (unweighed.length && fallbackG === null) {
    errors.push(`Product weight (products.weight_g) is not set for: ${[...new Set(unweighed.map((l) => l.title))].join(", ")}.`);
  }
  if (config.bagWeightG === null && !config.errors.length) {
    errors.push("Plastic bag weight is not configured (SHIPPING_PACKAGING.bagWeightG) — weigh one empty bag.");
  }

  const units = lines.reduce((n, l) => n + (Number.isInteger(l.quantity) && l.quantity > 0 ? l.quantity : 0), 0);
  const bags = bagsFor(units);
  const dims = config.parcels[bags];
  if (units > 0 && !dims && !config.errors.length) {
    const known = Object.keys(config.parcels).sort((a, b) => Number(a) - Number(b));
    errors.push(
      `Parcel dimensions for ${bags} bag${bags === 1 ? "" : "s"} are not configured (SHIPPING_PACKAGING.parcels["${bags}"]) — ` +
        `measure the packed parcel${known.length ? ` (configured: ${known.join(", ")} bag(s))` : ""}.`,
    );
  }

  if (errors.length || !dims || config.bagWeightG === null) return { ok: false, errors };

  const bagG = config.bagWeightG;
  const unitWeight = (l: PackageLine) => (weighed(l) ? (l.weightG as number) : (fallbackG as number));
  const breakdown: PackageLineBreakdown[] = lines.map((l) => {
    const lineBags = bagsFor(l.quantity);
    return {
      title: l.title,
      quantity: l.quantity,
      unitWeightG: unitWeight(l),
      productWeightG: unitWeight(l) * l.quantity,
      bags: lineBags,
      packagingWeightG: bagG * lineBags,
    };
  });
  const productWeightG = breakdown.reduce((g, b) => g + b.productWeightG, 0);
  const packagingWeightG = breakdown.reduce((g, b) => g + b.packagingWeightG, 0);
  return {
    ok: true,
    pkg: {
      weightG: Math.round(productWeightG + packagingWeightG),
      productWeightG: Math.round(productWeightG),
      packagingWeightG: Math.round(packagingWeightG),
      bags,
      dimensionsCm: dims,
      boxCode: `poly-bag×${bags}`,
      units,
      lines: breakdown,
      fallbackWeightTitles: [...new Set(unweighed.map((l) => l.title))],
    },
  };
}

/** Grams → Shiprocket's kilograms (3 decimals, never 0). */
export function gramsToKg(weightG: number): number {
  return Math.max(0.001, Math.round(weightG) / 1000);
}
