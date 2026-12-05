/**
 * SHIM (not production code). notifyOrderEvent is the branch's own (it
 * records simulated WhatsApp messages in whatsapp_notifications, so both
 * runs can be compared); eventForFulfillmentStatus is production's function,
 * copied verbatim from origin/main src/lib/orderNotifications.ts.
 */
import type { OrderEvent } from "../../../../../src/lib/orderNotifications.js";
export { notifyOrderEvent } from "../../../../../src/lib/orderNotifications.js";

export function eventForFulfillmentStatus(status: string): OrderEvent | null {
  switch (status) {
    case "Shipped":
      return "order_shipped";
    case "Out For Delivery":
      return "order_out_for_delivery";
    case "Delivered":
      return "order_delivered";
    case "Cancelled":
      return "order_cancelled";
    default:
      return null;
  }
}
