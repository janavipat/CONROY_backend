import { stubHost, json, outbound, type StubRequest } from "./net.js";

/**
 * In-test Delhivery API on the fake host https://delhivery-api.test (the test
 * environment's DELHIVERY_API_URL). Nothing real is ever reached: net.ts
 * blocks every host without a stub.
 *
 * Replies follow the shapes production's Delhivery code reads
 * (providers/delhivery/*.ts). Each reply can be overridden per test.
 */
export const DELHIVERY_HOST = "delhivery-api.test";
export const SHIPROCKET_HOST = "shiprocket-api.test";

export interface CapturedRequest {
  method: string;
  path: string;
  query: [string, string][];
  contentType: string | null;
  authorization: string | null;
  body: string;
}

export function capture(req: StubRequest): CapturedRequest {
  return {
    method: req.method,
    path: req.url.pathname,
    query: [...req.url.searchParams.entries()].sort(([a], [b]) => a.localeCompare(b)),
    contentType: req.headers.get("content-type"),
    authorization: req.headers.get("authorization"),
    body: req.body,
  };
}

/** Every request that reached a host (from net.ts's log). */
export function requestsTo(host: string): CapturedRequest[] {
  return outbound.filter((r) => r.url.host === host).map(capture);
}

/** The `data` JSON of a form-encoded CMU create call. */
export function createPayload(r: CapturedRequest): Record<string, any> {
  const form = new URLSearchParams(r.body);
  return JSON.parse(form.get("data") ?? "null");
}

export type Reply = (req: StubRequest) => Response;

export class DelhiveryStub {
  private n = 0;
  create: Reply = (req) => {
    const data = JSON.parse(new URLSearchParams(req.body).get("data") ?? "{}");
    const ref = data?.shipments?.[0]?.order ?? "";
    return json({ success: true, rmk: "", packages: [{ waybill: `DLV${String(++this.n).padStart(7, "0")}`, status: "Success", refnum: ref, serviceable: true }] });
  };
  edit: Reply = () => json({ status: "Success" });
  track: Reply = (req) => {
    const awb = req.url.searchParams.get("waybill") ?? "";
    return json({
      ShipmentData: [
        {
          Shipment: {
            AWB: awb,
            Status: { Status: "In Transit", StatusType: "IT", StatusDateTime: "2026-12-02T10:00:00.000Z", StatusLocation: "Ahmedabad_Hub", Instructions: "Shipment in transit" },
            Scans: [
              { ScanDetail: { Scan: "Manifested", ScanType: "UD", ScanDateTime: "2026-12-01T09:00:00.000Z", ScannedLocation: "Ahmedabad_DC", Instructions: "Consignment Manifested" } },
              { ScanDetail: { Scan: "In Transit", ScanType: "IT", ScanDateTime: "2026-12-02T10:00:00.000Z", ScannedLocation: "Ahmedabad_Hub", Instructions: "Shipment in transit" } },
            ],
          },
        },
      ],
    });
  };
  label: Reply = (req) =>
    json({ packages_found: 1, packages: [{ wbn: req.url.searchParams.get("wbns"), pdf_download_link: "https://delhivery-labels.test/label.pdf" }] });
  pincode: Reply = () => json({ delivery_codes: [{ postal_code: { cod: "Y", pre_paid: "Y", pickup: "Y" } }] });

  install(): this {
    stubHost(DELHIVERY_HOST, (req) => {
      const p = req.url.pathname;
      if (req.method === "POST" && p === "/api/cmu/create.json") return this.create(req);
      if (req.method === "POST" && p === "/api/p/edit") return this.edit(req);
      if (req.method === "GET" && p === "/api/v1/packages/json/") return this.track(req);
      if (req.method === "GET" && p === "/api/p/packing_slip/") return this.label(req);
      if (req.method === "GET" && p === "/c/api/pin-codes/json/") return this.pincode(req);
      return json({ error: `unhandled ${req.method} ${p}` }, 404);
    });
    return this;
  }

  requests(): CapturedRequest[] {
    return requestsTo(DELHIVERY_HOST);
  }
}
