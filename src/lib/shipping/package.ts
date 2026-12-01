import { env } from "../../config/env.js";

/**
 * Package and SKU rules for shipments.
 *
 * Kept free of database and network access so the rules can be unit-tested
 * and reasoned about on their own.
 *
 * No value here is ever guessed. The parcel's weight comes from each
 * product's own weight (products.weight_g) plus the configured weight of the
 * box it is packed in, and its dimensions are the configured outer size of
 * that box (SHIPPING_PACKAGES). Anything missing stops the booking with an
 * error that names exactly what is missing — a courier is never sent an
 * invented weight or size.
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

/** One packed parcel CONROY ships in (configured, never inferred). */
export interface PackagingOption {
  code: string;
  /** Largest number of garments (units) this box holds. */
  maxUnits: number;
  lengthCm: number;
  breadthCm: number;
  heightCm: number;
  /** Weight of the empty box plus packing material, in grams. */
  boxWeightG: number;
}

export interface ShipmentPackage {
  /** Total parcel weight in grams: products + box. */
  weightG: number;
  /** Product weight alone, grams. */
  productWeightG: number;
  dimensionsCm: PackageDimensionsCm;
  /** Which configured box was used. */
  boxCode: string;
  units: number;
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
 * Parses SHIPPING_PACKAGES. Returns the valid boxes plus a description of
 * every invalid entry, so a misconfiguration is reported instead of skipped.
 */
export function parsePackagingConfig(raw: string = env.SHIPPING_PACKAGES): { boxes: PackagingOption[]; errors: string[] } {
  if (!raw.trim()) return { boxes: [], errors: [] };
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { boxes: [], errors: ["SHIPPING_PACKAGES is not valid JSON."] };
  }
  if (!Array.isArray(value)) return { boxes: [], errors: ["SHIPPING_PACKAGES must be a JSON array of boxes."] };

  const boxes: PackagingOption[] = [];
  const errors: string[] = [];
  value.forEach((entry, i) => {
    const e = entry as Record<string, unknown>;
    const label = typeof e?.code === "string" && e.code ? `box "${e.code}"` : `box #${i + 1}`;
    const num = (k: string) => (typeof e?.[k] === "number" ? (e[k] as number) : NaN);
    const problems: string[] = [];
    if (typeof e?.code !== "string" || !e.code.trim()) problems.push("code");
    if (!Number.isInteger(num("maxUnits")) || num("maxUnits") < 1) problems.push("maxUnits (whole number ≥ 1)");
    for (const k of ["lengthCm", "breadthCm", "heightCm"]) if (!(num(k) > MIN_SIDE_CM)) problems.push(`${k} (> ${MIN_SIDE_CM})`);
    if (!(num("boxWeightG") >= 0)) problems.push("boxWeightG (≥ 0)");
    if (problems.length) {
      errors.push(`SHIPPING_PACKAGES ${label}: invalid or missing ${problems.join(", ")}.`);
      return;
    }
    boxes.push({
      code: String(e.code).trim(),
      maxUnits: num("maxUnits"),
      lengthCm: num("lengthCm"),
      breadthCm: num("breadthCm"),
      heightCm: num("heightCm"),
      boxWeightG: num("boxWeightG"),
    });
  });
  return { boxes, errors };
}

/**
 * One parcel for the whole order.
 *
 * Weight: the sum of every unit's own product weight, plus the chosen box.
 * Dimensions: the chosen box's outer size — the final packed parcel.
 * Box: the smallest configured box (by capacity) that holds every unit.
 *
 * Returns every problem at once — missing product weights, no packaging
 * configured, no box big enough — so an operator can fix them in one go.
 */
export function buildPackage(lines: PackageLine[], config: { boxes: PackagingOption[]; errors: string[] } = parsePackagingConfig()): PackageResult {
  const errors: string[] = [...config.errors];

  if (!lines.length) errors.push("The order has no items to pack.");
  const badQty = lines.filter((l) => !Number.isInteger(l.quantity) || l.quantity < 1);
  if (badQty.length) errors.push(`Invalid quantity for: ${badQty.map((l) => l.title).join(", ")}.`);

  const unweighed = lines.filter((l) => !(typeof l.weightG === "number" && l.weightG > 0));
  if (unweighed.length) {
    errors.push(`Product weight (products.weight_g) is not set for: ${[...new Set(unweighed.map((l) => l.title))].join(", ")}.`);
  }

  const units = lines.reduce((n, l) => n + (Number.isInteger(l.quantity) && l.quantity > 0 ? l.quantity : 0), 0);
  let box: PackagingOption | undefined;
  if (!config.boxes.length) {
    if (!config.errors.length) errors.push("No packaging is configured (SHIPPING_PACKAGES) — the parcel's dimensions and box weight are unknown.");
  } else {
    box = [...config.boxes].sort((a, b) => a.maxUnits - b.maxUnits).find((b) => b.maxUnits >= units);
    if (!box) {
      const largest = Math.max(...config.boxes.map((b) => b.maxUnits));
      errors.push(
        `No configured box holds ${units} units (largest holds ${largest}). Shiprocket bookings here are one parcel per order — ` +
          "split shipments aren't supported, so pack and book this order manually.",
      );
    }
  }

  if (errors.length || !box) return { ok: false, errors };

  const productWeightG = lines.reduce((g, l) => g + (l.weightG as number) * l.quantity, 0);
  const weightG = Math.round(productWeightG + box.boxWeightG);
  return {
    ok: true,
    pkg: {
      weightG,
      productWeightG: Math.round(productWeightG),
      dimensionsCm: { length: box.lengthCm, breadth: box.breadthCm, height: box.heightCm },
      boxCode: box.code,
      units,
    },
  };
}

/** Grams → Shiprocket's kilograms (3 decimals, never 0). */
export function gramsToKg(weightG: number): number {
  return Math.max(0.001, Math.round(weightG) / 1000);
}
