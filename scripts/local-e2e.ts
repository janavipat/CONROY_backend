// MUST stay the first import: replaces every credential in the committed
// .env with a fake value before anything reads configuration.
import "../test/helpers/env.js";
import fs from "node:fs";
import { newWorld, startServer } from "../test/helpers/world.js";
import { runLocalE2E, mask } from "../test/helpers/e2eFlow.js";

/**
 * Prints the local end-to-end order as a report (personal data masked):
 *
 *   npm run e2e:local                 # to the terminal
 *   npm run e2e:local -- report.json  # also saved to a file
 *
 * In-memory database, Razorpay stub, Shiprocket mock, simulated WhatsApp,
 * network guard on. Nothing real is read, written, booked or sent.
 */
const server = await startServer();
try {
  const w = newWorld();
  const r = await runLocalE2E(server.url, w);
  const shipment = r.adminOrder.shipment as Record<string, unknown>;
  const report = {
    order: { id: r.orderId, checkoutHttp: r.checkout.status, paymentHttp: r.payment.status, paymentStatus: r.payment.orderStatus },
    shiprocketPayload: mask(r.payload),
    shiprocketExchange: r.shiprocketExchange.map((e) => ({ request: e.request, status: e.status, response: mask(e.response) })),
    trackingWebhooks: r.webhooks.map((h) => ({ event: h.event, http: h.status, result: h.result })),
    whatsappSimulated: r.whatsapp.map((n) => mask({ event: n.event, status: n.status, template: n.template, to_phone: n.to_phone, preview: maskPreview(String(n.preview ?? "")) })),
    adminShipment: shipment,
    adminTrackingHistory: r.adminOrder.shipmentEvents,
    finalOrder: { status: r.finalOrder.status, fulfillmentStatus: r.finalOrder.fulfillment_status },
    network: { reachedHosts: [...new Set(r.network.outbound)], blocked: r.network.blocked },
  };
  const text = JSON.stringify(report, null, 2);
  console.log(text);
  if (process.argv[2]) fs.writeFileSync(process.argv[2], text);
} finally {
  await server.close();
}

/** The customer's first name is the only personal data in a preview. */
function maskPreview(s: string): string {
  return s.replace(/^Hi (\S+?),/, (_m, name: string) => `Hi ${name[0]}${"*".repeat(Math.max(1, name.length - 1))},`);
}
