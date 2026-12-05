import { env } from "../../../../config/env.js";
import type { CreateShipmentInput, ShipAddress } from "../../provider.js";
import { gramsToKg } from "../../package.js";

/**
 * Builds and validates the "Create Custom Order" body
 * (POST /v1/external/orders/create/adhoc).
 *
 * Field names, types and limits follow the official docs
 * (apidocs.shiprocket.in, "Create Custom Order"): order_id string ≤ 50 chars;
 * order_date "yyyy-mm-dd" with optional time; billing_city ≤ 30 chars;
 * pincodes and phone numbers integers; selling_price per unit in rupees,
 * GST-inclusive, integer; sub_total "after deductions", integer; length,
 * breadth and height in cm, each "more than 0.5"; weight in kg, "more than 0".
 *
 * Every problem is collected and returned together, so an invalid order never
 * reaches the API and an operator sees everything to fix in one message.
 *
 * Nothing is invented. Values CONROY doesn't store are left out rather than
 * filled with guesses: per-item discount and tax (CONROY discounts at order
 * level; no GST rate is stored), and HSN unless the order line carries one.
 * There is no fallback email — Shiprocket requires one, so an order without
 * it is stopped for an operator to complete.
 */

export interface ShiprocketOrderPayload {
  order_id: string;
  order_date: string;
  pickup_location: string;
  channel_id?: number;
  billing_customer_name: string;
  billing_last_name: string;
  billing_address: string;
  billing_address_2: string;
  billing_city: string;
  billing_pincode: number;
  billing_state: string;
  billing_country: string;
  billing_email: string;
  billing_phone: number;
  shipping_is_billing: boolean;
  shipping_customer_name?: string;
  shipping_last_name?: string;
  shipping_address?: string;
  shipping_address_2?: string;
  shipping_city?: string;
  shipping_pincode?: number;
  shipping_state?: string;
  shipping_country?: string;
  shipping_email?: string;
  shipping_phone?: number;
  order_items: { name: string; sku: string; units: number; selling_price: number; hsn?: number }[];
  payment_method: "COD" | "Prepaid";
  shipping_charges: number;
  giftwrap_charges: number;
  transaction_charges: number;
  total_discount: number;
  sub_total: number;
  length: number;
  breadth: number;
  height: number;
  weight: number;
}

export type PayloadResult = { ok: true; payload: ShiprocketOrderPayload } | { ok: false; errors: string[] };

/** "+91 98765-43210" → "9876543210"; null unless a valid 10-digit Indian mobile. */
export function shiprocketPhone(raw: string | undefined | null): string | null {
  let digits = String(raw ?? "").replace(/\D/g, "");
  if (digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2);
  else if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
  return /^[6-9]\d{9}$/.test(digits) ? digits : null;
}

/** ISO instant → "YYYY-MM-DD HH:mm" in India time (the docs' format). */
export function istDateTime(iso?: string): string {
  const d = iso ? new Date(iso) : new Date();
  const ist = new Date(d.getTime() + 5.5 * 3_600_000);
  return ist.toISOString().replace("T", " ").slice(0, 16);
}

function splitName(full: string): { first: string; last: string } {
  const [first = "", ...rest] = full.trim().split(/\s+/);
  return { first, last: rest.join(" ") };
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Validates one address; `who` prefixes each message ("Delivery", "Billing"). */
function checkAddress(a: ShipAddress | undefined, who: string, errors: string[]): void {
  if (!a) {
    errors.push(`${who} address is missing.`);
    return;
  }
  if (!a.name?.trim()) errors.push(`${who} name is missing.`);
  if (!a.line1?.trim()) errors.push(`${who} address line is missing.`);
  if (!a.city?.trim()) errors.push(`${who} city is missing.`);
  else if (a.city.trim().length > 30) errors.push(`${who} city is longer than 30 characters (Shiprocket's limit).`);
  if (!a.state?.trim()) errors.push(`${who} state is missing.`);
  if (!/^[1-9]\d{5}$/.test(a.pincode ?? "")) errors.push(`${who} PIN code "${a.pincode ?? ""}" is not a valid 6-digit Indian PIN code.`);
  if (!shiprocketPhone(a.phone)) errors.push(`${who} phone number is not a valid 10-digit Indian mobile number.`);
  if (a.country && !/^india$/i.test(a.country.trim())) errors.push(`${who} country is "${a.country}" — Shiprocket domestic orders ship within India only.`);
}

function sameAddress(a: ShipAddress, b: ShipAddress): boolean {
  const norm = (x: ShipAddress) =>
    [x.name, x.phone, x.line1, x.line2 ?? "", x.city, x.state, x.pincode].map((v) => String(v ?? "").trim().toLowerCase()).join("|");
  return norm(a) === norm(b);
}

export function buildShiprocketOrder(input: CreateShipmentInput): PayloadResult {
  const errors: string[] = [];

  // ── Order ──────────────────────────────────────────────────────────────
  if (!input.orderId || input.orderId.length > 50) errors.push("order_id must be 1–50 characters (the CONROY order id).");
  const pickup = env.SHIPROCKET_PICKUP_LOCATION;
  if (!pickup) errors.push("No pickup location is configured (SHIPROCKET_PICKUP_LOCATION — the nickname registered in the Shiprocket panel).");
  const channelId = env.SHIPROCKET_CHANNEL_ID ? Number(env.SHIPROCKET_CHANNEL_ID) : undefined;
  if (channelId !== undefined && !Number.isInteger(channelId)) errors.push("SHIPROCKET_CHANNEL_ID must be a whole number.");
  if ((input.currency ?? "INR") !== "INR") errors.push(`Shiprocket domestic orders must be in INR (this order is in ${input.currency}).`);
  if (input.paymentMode !== "cod" && input.paymentMode !== "prepaid") errors.push("Payment method must be COD or Prepaid.");

  // ── Customer ───────────────────────────────────────────────────────────
  checkAddress(input.shipTo, "Delivery", errors);
  const separateBilling = input.billTo && !sameAddress(input.billTo, input.shipTo) ? input.billTo : undefined;
  if (separateBilling) checkAddress(separateBilling, "Billing", errors);
  const email = input.email?.trim() ?? "";
  if (!email) errors.push("The customer's email is missing — Shiprocket requires a billing email. Add it to the order before booking.");
  else if (!EMAIL.test(email)) errors.push(`The customer's email "${email}" is not a valid address.`);

  // ── Items ──────────────────────────────────────────────────────────────
  if (!input.items.length) errors.push("The order has no items.");
  input.items.forEach((item, i) => {
    const label = item.title?.trim() || `item ${i + 1}`;
    if (!item.title?.trim()) errors.push(`Item ${i + 1} has no name.`);
    if (!item.sku?.trim()) errors.push(`${label}: SKU is missing.`);
    else if (item.sku.length > 50) errors.push(`${label}: SKU is longer than 50 characters.`);
    if (!Number.isInteger(item.quantity) || item.quantity < 1) errors.push(`${label}: quantity must be a whole number ≥ 1.`);
    if (!Number.isInteger(item.unitPrice) || item.unitPrice <= 0) errors.push(`${label}: selling price must be a whole number of rupees above 0.`);
    if (item.hsn != null && item.hsn !== "" && !/^\d{4,8}$/.test(String(item.hsn))) errors.push(`${label}: HSN "${item.hsn}" is not a 4–8 digit code.`);
  });

  // ── Totals ─────────────────────────────────────────────────────────────
  const linesTotal = input.items.reduce((s, i) => s + (i.unitPrice || 0) * (i.quantity || 0), 0);
  if (linesTotal !== input.itemsTotal) {
    errors.push(`Order subtotal ₹${input.itemsTotal} does not match its items (₹${linesTotal}).`);
  }
  for (const [name, v] of [["discount", input.discount], ["shipping charges", input.shippingCharges]] as const) {
    if (!Number.isInteger(v) || v < 0) errors.push(`Order ${name} must be a whole number of rupees ≥ 0.`);
  }
  if (input.discount > input.itemsTotal) errors.push("Order discount is larger than its subtotal.");
  const expectedPayable = input.itemsTotal - input.discount + input.shippingCharges;
  if (input.payable !== expectedPayable) errors.push(`Payable amount ₹${input.payable} does not equal subtotal − discount + shipping (₹${expectedPayable}).`);
  if (!(input.payable > 0)) errors.push("Payable amount must be above ₹0.");

  // ── Parcel ─────────────────────────────────────────────────────────────
  const d = input.dimensionsCm;
  for (const side of ["length", "breadth", "height"] as const) {
    if (!((d?.[side] ?? 0) > 0.5)) errors.push(`Package ${side} must be more than 0.5 cm.`);
  }
  if (!(input.weightG > 0)) errors.push("Package weight must be more than 0.");

  if (errors.length) return { ok: false, errors };

  const bill = separateBilling ?? input.shipTo;
  const billName = splitName(bill.name);
  const payload: ShiprocketOrderPayload = {
    order_id: input.orderId,
    order_date: istDateTime(input.orderDate),
    pickup_location: pickup,
    ...(channelId !== undefined ? { channel_id: channelId } : {}),
    billing_customer_name: billName.first,
    billing_last_name: billName.last,
    billing_address: bill.line1.trim(),
    billing_address_2: bill.line2?.trim() ?? "",
    billing_city: bill.city.trim(),
    billing_pincode: Number(bill.pincode),
    billing_state: bill.state.trim(),
    billing_country: "India",
    billing_email: email,
    billing_phone: Number(shiprocketPhone(bill.phone)),
    shipping_is_billing: !separateBilling,
    ...(separateBilling
      ? (() => {
          const s = input.shipTo;
          const n = splitName(s.name);
          return {
            shipping_customer_name: n.first,
            shipping_last_name: n.last,
            shipping_address: s.line1.trim(),
            shipping_address_2: s.line2?.trim() ?? "",
            shipping_city: s.city.trim(),
            shipping_pincode: Number(s.pincode),
            shipping_state: s.state.trim(),
            shipping_country: "India",
            shipping_email: email,
            shipping_phone: Number(shiprocketPhone(s.phone)),
          };
        })()
      : {}),
    order_items: input.items.map((i) => ({
      name: i.title.trim(),
      sku: i.sku.trim(),
      units: i.quantity,
      selling_price: i.unitPrice,
      ...(i.hsn ? { hsn: Number(i.hsn) } : {}),
    })),
    payment_method: input.paymentMode === "cod" ? "COD" : "Prepaid",
    shipping_charges: input.shippingCharges,
    // CONROY charges neither — these are its real values, not placeholders.
    giftwrap_charges: 0,
    transaction_charges: 0,
    total_discount: input.discount,
    // "Calculated sub total amount in Rupee after deductions" — the items
    // less the discount; shipping travels in its own field above.
    sub_total: input.itemsTotal - input.discount,
    // Present: validated above (every side > 0.5 cm) or the build stopped.
    length: d!.length,
    breadth: d!.breadth,
    height: d!.height,
    weight: gramsToKg(input.weightG),
  };
  return { ok: true, payload };
}
