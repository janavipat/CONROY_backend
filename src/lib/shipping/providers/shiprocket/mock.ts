import { env } from "../../../../config/env.js";
import type { SrRequest, SrResponse, SrTransport } from "./transport.js";

/**
 * In-process fake of the Shiprocket endpoints CONROY uses. Response shapes
 * follow the official API documentation samples (apidocs.shiprocket.in).
 * Never touches the network. Used by SHIPROCKET_MODE=mock and the tests.
 *
 * Simulated AWBs start with "MOCK", and labels/manifests are served by this
 * backend's own /api/dev/shiprocket-mock routes, so nothing produced here can
 * be mistaken for a real booking.
 *
 * Where the docs are silent the behaviour is an ASSUMPTION, marked inline.
 */

/** URL of a simulated label/manifest PDF (served by routes/devMock.ts). */
export function mockAsset(kind: "label" | "manifest", awb: string): string {
  return `${env.SHIPROCKET_MOCK_ASSET_BASE.replace(/\/$/, "")}/dev/shiprocket-mock/${kind}/${encodeURIComponent(awb)}.pdf`;
}

interface MockShipment {
  id: number;
  orderId: number;
  channelOrderId: string;
  awb: string | null;
  courierId: number | null;
  courierName: string | null;
  statusCode: number;
  statusLabel: string;
  activities: { date: string; status: string; activity: string; location: string; "sr-status": string; "sr-status-label": string }[];
  cancelled: boolean;
  pickupRequested: boolean;
  manifested?: boolean;
}

interface MockOrder {
  id: number;
  channelOrderId: string;
  payload: Record<string, unknown>;
  status: "NEW" | "CANCELED";
  shipmentId: number;
}

export interface ShiprocketMock {
  transport: SrTransport;
  /** Every request received, in order. */
  calls: SrRequest[];
  orders: Map<number, MockOrder>;
  shipments: Map<number, MockShipment>;
  /** Make the next matching request fail with this response (or throw). */
  failNext(pathIncludes: string, response: SrResponse | "network"): void;
  /** Delay the next matching request (to simulate a slow courier). */
  delayNext(pathIncludes: string, ms: number, onStart?: () => void): void;
  /** Move a shipment through its lifecycle (as the courier would). */
  setStatus(awb: string, code: number, label: string, date?: string): void;
  /** Pincodes the mock treats as unserviceable. */
  unserviceable: Set<string>;
  reset(): void;
}

const REQUIRED_ORDER_FIELDS = [
  "order_id", "order_date", "pickup_location", "billing_customer_name", "billing_address", "billing_city",
  "billing_pincode", "billing_state", "billing_country", "billing_email", "billing_phone", "order_items",
  "payment_method", "sub_total", "length", "breadth", "height", "weight",
];

// Courier partners as Shiprocket lists them (the docs' own samples use these
// names). "Delhivery Surface" here is a courier Shiprocket may assign — not
// CONROY's retired direct Delhivery integration.
const COURIERS = [
  { courier_company_id: 43, courier_name: "Delhivery Surface", rate: 74, cod_charges: 30, estimated_delivery_days: "5", etd: "Nov 03, 2026" },
  { courier_company_id: 51, courier_name: "Xpressbees Surface", rate: 61, cod_charges: 27, estimated_delivery_days: "6", etd: "Nov 04, 2026" },
  { courier_company_id: 24, courier_name: "Blue Dart Air", rate: 139, cod_charges: 35, estimated_delivery_days: "2", etd: "Oct 31, 2026" },
];

export function createShiprocketMock(): ShiprocketMock {
  let seq = 1000;
  const calls: SrRequest[] = [];
  const orders = new Map<number, MockOrder>();
  const shipments = new Map<number, MockShipment>();
  const failures: { match: string; response: SrResponse | "network" }[] = [];
  const delays: { match: string; ms: number; onStart?: () => void }[] = [];
  const unserviceable = new Set<string>();

  const ok = <T>(body: T, status = 200): SrResponse<T> => ({ status, body });
  // Shiprocket reports times in India time without a zone, like this.
  const now = () => new Date(Date.now() + 5.5 * 3_600_000).toISOString().replace("T", " ").slice(0, 19);

  function findShipmentByAwb(awb: string) {
    return [...shipments.values()].find((s) => s.awb === awb);
  }

  async function handle(req: SrRequest): Promise<SrResponse> {
    const { method, path } = req;
    const body = (req.body ?? {}) as Record<string, unknown>;

    if (method === "POST" && path === "/v1/external/auth/login") return ok({ token: "mock-token" });

    if (method === "GET" && path === "/v1/external/courier/serviceability/") {
      // Docs: "One of either the 'order_id' or 'cod' and 'weight' is required."
      if (req.query?.weight === undefined || req.query?.cod === undefined) {
        return ok({ message: "Required field missing", errors: { weight: ["The weight field is required when order id is not present."] }, status_code: 422 }, 422);
      }
      const pin = String(req.query?.delivery_postcode ?? "");
      if (!/^\d{6}$/.test(pin) || unserviceable.has(pin)) {
        // ASSUMPTION: unserviceable shape — the docs show an empty list / status 404 in body.
        return ok({ status: 404, message: "No courier serviceable for this pincode." });
      }
      const cod = String(req.query?.cod) === "1";
      return ok({
        status: 200,
        data: {
          available_courier_companies: COURIERS.map((c) => ({ ...c, cod: 1, blocked: 0, freight_charge: c.rate, ...(cod ? {} : { cod_charges: 0 }) })),
          recommended_courier_company_id: 51,
          shiprocket_recommended_courier_id: 51,
        },
      });
    }

    if (method === "POST" && path === "/v1/external/orders/create/adhoc") {
      const missing = REQUIRED_ORDER_FIELDS.filter((f) => body[f] === undefined || body[f] === "" || body[f] === null);
      const items = (body.order_items as Record<string, unknown>[] | undefined) ?? [];
      if (items.some((i) => !i.sku || !i.name || !i.units || i.selling_price === undefined)) missing.push("order_items.*");
      // Docs: length/breadth/height "Must be more than 0.5"; weight "more than 0".
      for (const k of ["length", "breadth", "height"]) if (!(Number(body[k]) > 0.5)) missing.push(k);
      if (!(Number(body.weight) > 0)) missing.push("weight");
      if (missing.length) return ok({ message: "Required field missing", errors: Object.fromEntries(missing.map((m) => [m, [`The ${m} field is required.`]])), status_code: 422 }, 422);
      const channelOrderId = String(body.order_id);
      if ([...orders.values()].some((o) => o.channelOrderId === channelOrderId)) {
        // ASSUMPTION: the docs say a reused order_id "does not change or affect
        // the existing order" and suggest a 422; exact message unverified.
        return ok({ message: "Order Id already exists.", status_code: 422 }, 422);
      }
      const id = ++seq;
      const shipmentId = ++seq;
      orders.set(id, { id, channelOrderId, payload: body, status: "NEW", shipmentId });
      shipments.set(shipmentId, {
        id: shipmentId, orderId: id, channelOrderId, awb: null, courierId: null, courierName: null,
        statusCode: 1, statusLabel: "NEW", activities: [], cancelled: false, pickupRequested: false,
      });
      return ok({ order_id: id, shipment_id: shipmentId, status: "NEW", status_code: 1, onboarding_completed_now: 0, awb_code: null, courier_company_id: null, courier_name: null });
    }

    if (method === "POST" && path === "/v1/external/courier/assign/awb") {
      const s = shipments.get(Number(body.shipment_id));
      if (!s) return ok({ message: "Shipment not found.", status_code: 404 }, 404);
      if (s.cancelled) return ok({ message: "Shipment is cancelled.", status_code: 400 }, 400);
      if (s.awb) return ok({ message: "AWB is already assigned.", status_code: 400 }, 400);
      const courier = COURIERS.find((c) => c.courier_company_id === Number(body.courier_id)) ?? COURIERS[1];
      // "MOCK" prefix: a simulated AWB can never be mistaken for a real one.
      s.awb = `MOCK${s.id}${String(courier.courier_company_id).padStart(3, "0")}`;
      s.courierId = courier.courier_company_id;
      s.courierName = courier.courier_name;
      s.statusCode = 1;
      s.statusLabel = "AWB ASSIGNED";
      return ok({
        awb_assign_status: 1,
        response: { data: { courier_company_id: courier.courier_company_id, awb_code: s.awb, order_id: s.orderId, shipment_id: s.id, courier_name: courier.courier_name, applied_weight: 0.5, pickup_scheduled_date: null } },
      });
    }

    if (method === "POST" && path === "/v1/external/courier/generate/pickup") {
      const s = shipments.get(Number((body.shipment_id as number[])?.[0]));
      if (!s?.awb) return ok({ message: "AWB not assigned.", status_code: 400 }, 400);
      s.pickupRequested = true;
      s.statusCode = 27;
      s.statusLabel = "PICKUP BOOKED";
      return ok({ pickup_status: 1, response: { pickup_scheduled_date: now(), pickup_token_number: `PT${s.id}`, status: 3 } });
    }

    if (method === "POST" && path === "/v1/external/courier/generate/label") {
      if (!Array.isArray(body.shipment_id)) {
        return ok({ message: "Oops! Invalid Data.", errors: { shipment_id: ["The shipment id must be an array."] }, status_code: 422 }, 422);
      }
      const s = shipments.get(Number((body.shipment_id as number[])[0]));
      if (!s?.awb) return ok({ label_created: 0, label_url: "", not_created: body.shipment_id });
      return ok({ label_created: 1, label_url: mockAsset("label", s.awb), response: "Label has been created and uploaded successfully!", not_created: [] });
    }

    if (method === "POST" && path === "/v1/external/manifests/generate") {
      const s = shipments.get(Number((body.shipment_id as number[])?.[0]));
      if (!s?.awb || !s.pickupRequested) {
        // ASSUMPTION: error shape when pickup wasn't requested (docs: "AWB must be
        // assigned and pickup requested on the shipment id to generate manifest").
        return ok({ message: "AWB must be assigned and pickup requested to generate manifest.", status_code: 400 }, 400);
      }
      if (s.manifested) {
        return ok({ message: "Manifest already generated for some shipment_ids, Please try again after removin them", status_code: 400, already_manifested_shipment_ids: [s.id] }, 400);
      }
      s.manifested = true;
      s.statusCode = 5;
      s.statusLabel = "MANIFEST GENERATED";
      return ok({ status: 1, manifest_url: mockAsset("manifest", s.awb) });
    }

    if (method === "POST" && path === "/v1/external/manifests/print") {
      const o = orders.get(Number((body.order_ids as number[])?.[0]));
      const s = o ? shipments.get(o.shipmentId) : undefined;
      return ok({ manifest_url: s?.manifested && s.awb ? mockAsset("manifest", s.awb) : "" });
    }

    const showMatch = path.match(/^\/v1\/external\/orders\/show\/(\d+)$/);
    if (method === "GET" && showMatch) {
      const o = orders.get(Number(showMatch[1]));
      if (!o) return ok({ message: "404 Not Found", status_code: 404 }, 404);
      const s = shipments.get(o.shipmentId)!;
      return ok({
        data: {
          id: o.id, channel_order_id: o.channelOrderId, status: o.status,
          customer_pincode: o.payload.billing_pincode, payment_method: o.payload.payment_method,
          shipments: { id: s.id, awb: s.awb, courier: s.courierName, status: s.statusLabel },
        },
      });
    }

    if (method === "GET" && path === "/v1/external/orders") {
      const search = String(req.query?.search ?? "");
      const data = [...orders.values()]
        .filter((o) => o.channelOrderId === search)
        .map((o) => {
          const s = shipments.get(o.shipmentId)!;
          return { id: o.id, channel_order_id: o.channelOrderId, status: o.status, shipments: [{ id: s.id, awb: s.awb ?? "", courier: s.courierName ?? "" }] };
        });
      return ok({ data });
    }

    if (method === "POST" && path === "/v1/external/orders/cancel") {
      for (const id of (body.ids as number[]) ?? []) {
        const o = orders.get(Number(id));
        if (!o) return ok({ message: "Order not found.", status_code: 404 }, 404);
        const s = shipments.get(o.shipmentId)!;
        if ([6, 7, 17, 18, 42].includes(s.statusCode)) {
          // ASSUMPTION: message for an order past pickup.
          return ok({ message: "Order cannot be cancelled as it has already been picked up.", status_code: 400 }, 400);
        }
        o.status = "CANCELED";
        s.cancelled = true;
        s.statusCode = 8;
        s.statusLabel = "CANCELED";
      }
      return ok({ status_code: 200, message: "Order cancelled successfully." });
    }

    if (method === "POST" && path === "/v1/external/orders/cancel/shipment/awbs") {
      for (const awb of (body.awbs as string[]) ?? []) {
        const s = findShipmentByAwb(awb);
        if (!s) return ok({ message: "AWB not found.", status_code: 404 }, 404);
        if ([6, 7, 17, 18, 42].includes(s.statusCode)) return ok({ message: "Shipment already picked up.", status_code: 400 }, 400);
        s.statusCode = 16;
        s.statusLabel = "CANCELLATION REQUESTED";
      }
      return ok({ message: "Bulk Shipment cancellation is in progress. Please wait for some time." });
    }

    const trackMatch = path.match(/^\/v1\/external\/courier\/track\/awb\/(.+)$/);
    if (method === "GET" && trackMatch) {
      const s = findShipmentByAwb(decodeURIComponent(trackMatch[1]));
      if (!s) return ok({ tracking_data: { track_status: 0, error: "There is no activities found in our DB." } });
      return ok({
        tracking_data: {
          track_status: 1,
          shipment_status: s.statusCode,
          shipment_track: [{ awb_code: s.awb, shipment_id: s.id, order_id: s.orderId, current_status: s.statusLabel, courier_name: s.courierName }],
          shipment_track_activities: [...s.activities].reverse(),
        },
      });
    }

    return ok({ message: `Mock: unhandled ${method} ${path}`, status_code: 404 }, 404);
  }

  const transport: SrTransport = async <T>(req: SrRequest): Promise<SrResponse<T>> => {
    calls.push(req);
    const d = delays.findIndex((x) => req.path.includes(x.match));
    if (d >= 0) {
      const [delay] = delays.splice(d, 1);
      delay.onStart?.();
      await new Promise((r) => setTimeout(r, delay.ms));
    }
    const f = failures.findIndex((x) => req.path.includes(x.match));
    if (f >= 0) {
      const [failure] = failures.splice(f, 1);
      if (failure.response === "network") {
        const { ShiprocketNetworkError } = await import("./transport.js");
        throw new ShiprocketNetworkError("mock network failure");
      }
      return failure.response as SrResponse<T>;
    }
    return (await handle(req)) as SrResponse<T>;
  };

  return {
    transport,
    calls,
    orders,
    shipments,
    unserviceable,
    failNext: (match, response) => failures.push({ match, response }),
    delayNext: (match, ms, onStart) => delays.push({ match, ms, onStart }),
    setStatus(awb, code, label, date) {
      const s = findShipmentByAwb(awb);
      if (!s) throw new Error(`mock: no shipment with AWB ${awb}`);
      s.statusCode = code;
      s.statusLabel = label;
      s.activities.push({ date: date ?? now(), status: label, activity: label, location: "Mock Hub", "sr-status": String(code), "sr-status-label": label });
    },
    reset() {
      calls.length = 0;
      orders.clear();
      shipments.clear();
      failures.length = 0;
      delays.length = 0;
      unserviceable.clear();
    },
  };
}
