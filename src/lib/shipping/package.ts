import { env } from "../../config/env.js";

/**
 * Package and SKU rules shared by every courier.
 *
 * Kept free of database and network access so the rules can be unit-tested
 * and reasoned about on their own.
 */

/**
 * The SKU a courier sees for one order line. Couriers such as Shiprocket
 * require one per item; CONROY's products often have none, so a stable
 * fallback is derived from what identifies the physical item: the product
 * handle plus the size. Snapshotted onto order_items at checkout, so a later
 * catalogue edit can't change what an existing order ships as.
 */
export function deriveSku(productSku: string | null | undefined, handle: string, size: string): string {
  const own = productSku?.trim();
  if (own) return own.slice(0, 50);
  const safe = `${handle}-${size}`.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/-+/g, "-");
  return safe.slice(0, 50);
}

export interface PackageDimensionsCm {
  length: number;
  width: number;
  height: number;
}

export interface ShipmentPackage {
  weightG: number;
  dimensionsCm: PackageDimensionsCm;
  /** True when at least one unit used the fallback weight. */
  usedFallbackWeight: boolean;
  /** True when the default box was used instead of product dimensions. */
  usedDefaultBox: boolean;
}

export interface PackageLine {
  quantity: number;
  weightG?: number | null;
  lengthCm?: number | null;
  widthCm?: number | null;
  heightCm?: number | null;
}

/** Parses "LxWxH" (cm). Invalid → null. */
export function parseDimensions(spec: string): PackageDimensionsCm | null {
  const m = spec.trim().match(/^(\d+(?:\.\d+)?)\s*[x×*]\s*(\d+(?:\.\d+)?)\s*[x×*]\s*(\d+(?:\.\d+)?)$/i);
  if (!m) return null;
  const [length, width, height] = m.slice(1).map(Number);
  if (![length, width, height].every((n) => Number.isFinite(n) && n > 0)) return null;
  return { length, width, height };
}

const HARD_DEFAULT_BOX: PackageDimensionsCm = { length: 32, width: 26, height: 6 };

/** The configured default box (SHIPPING_DEFAULT_PACKAGE_CM), validated. */
export function defaultBox(): PackageDimensionsCm {
  return parseDimensions(env.SHIPPING_DEFAULT_PACKAGE_CM) ?? HARD_DEFAULT_BOX;
}

/** Couriers reject anything at or below 0.5 cm per side (Shiprocket docs). */
const MIN_SIDE_CM = 1;

/**
 * One parcel for the whole order.
 *
 * Weight: the sum of each unit's weight, using the configured fallback for
 * units without one (the existing Delhivery behaviour, 650 g by default).
 *
 * Dimensions: if every line has all three dimensions, the parcel is as long
 * and wide as the largest item and as tall as the units stacked; otherwise
 * the default box. Folded garments stack, so this is a reasonable model for
 * the catalogue; anything unusual should get real dimensions on the product.
 */
export function buildPackage(lines: PackageLine[]): ShipmentPackage {
  let weightG = 0;
  let usedFallbackWeight = false;
  for (const line of lines) {
    const w = line.weightG && line.weightG > 0 ? line.weightG : undefined;
    if (!w) usedFallbackWeight = true;
    weightG += (w ?? env.SHIPPING_FALLBACK_ITEM_WEIGHT_G) * line.quantity;
  }

  const allDimensioned =
    lines.length > 0 &&
    lines.every((l) => [l.lengthCm, l.widthCm, l.heightCm].every((d) => typeof d === "number" && d > 0));

  let dimensionsCm: PackageDimensionsCm;
  if (allDimensioned) {
    dimensionsCm = {
      length: Math.max(...lines.map((l) => l.lengthCm as number)),
      width: Math.max(...lines.map((l) => l.widthCm as number)),
      height: lines.reduce((h, l) => h + (l.heightCm as number) * l.quantity, 0),
    };
  } else {
    dimensionsCm = defaultBox();
  }
  dimensionsCm = {
    length: Math.max(MIN_SIDE_CM, Math.round(dimensionsCm.length * 10) / 10),
    width: Math.max(MIN_SIDE_CM, Math.round(dimensionsCm.width * 10) / 10),
    height: Math.max(MIN_SIDE_CM, Math.round(dimensionsCm.height * 10) / 10),
  };

  return { weightG: Math.max(1, Math.round(weightG)), dimensionsCm, usedFallbackWeight, usedDefaultBox: !allDimensioned };
}
