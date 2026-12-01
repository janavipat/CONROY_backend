/**
 * Approves the ONE pending Shiprocket order payload, by its SHA-256 hash:
 *
 *   npx tsx scripts/approve-shiprocket-order.ts <sha256>
 *
 * Run only after the person has reviewed and approved the exact payload in
 * local-data/shiprocket-approval/pending.json. Sends nothing by itself — the
 * next booking attempt for that order (admin "Create shipment") sends it once.
 */
import { approvePending } from "./shiprocket-order-approval.js";

const sha = process.argv[2] ?? "";
if (!/^[0-9a-f]{64}$/.test(sha)) {
  console.error("Usage: npx tsx scripts/approve-shiprocket-order.ts <sha256 of the pending payload>");
  process.exit(2);
}
const r = approvePending(sha);
console.log(r.message);
process.exit(r.ok ? 0 : 1);
