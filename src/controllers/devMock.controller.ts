import type { Request, Response } from "express";
import { env } from "../config/env.js";
import { getShiprocketMock } from "../lib/shipping/providers/shiprocket/transport.js";

/**
 * GET /api/dev/shiprocket-mock/:kind/:file — the label or manifest PDF a
 * mock booking points at, so "Download label" works end to end locally.
 *
 * Served only when SHIPROCKET_MODE=mock outside production, and only for an
 * AWB the in-process mock actually issued; anything else is a plain 404.
 * The document says, in large type, that it is a simulation.
 */
export async function mockShiprocketDocument(req: Request, res: Response) {
  const kind = String(req.params.kind);
  const awb = decodeURIComponent(String(req.params.file)).replace(/\.pdf$/i, "");
  const issued = [...getShiprocketMock().shipments.values()].find((s) => s.awb === awb);
  if (env.isProd || env.SHIPROCKET_MODE !== "mock" || (kind !== "label" && kind !== "manifest") || !issued) {
    res.status(404).end();
    return;
  }
  const lines = [
    `SIMULATED SHIPROCKET ${kind.toUpperCase()}`,
    "NOT A REAL SHIPMENT - DO NOT SHIP",
    `AWB: ${awb}`,
    `Courier: ${issued.courierName ?? "-"}`,
    `Shiprocket shipment id: ${issued.id}`,
    `CONROY order: ${issued.channelOrderId}`,
  ];
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `inline; filename="${kind}-${awb}.pdf"`);
  res.send(simplePdf(lines));
}

/** A minimal, valid one-page PDF with a few lines of Helvetica text. */
function simplePdf(lines: string[]): Buffer {
  const esc = (s: string) => s.replace(/[\\()]/g, (c) => `\\${c}`).replace(/[^\x20-\x7e]/g, "-");
  const text = lines.map((l, i) => `BT /F1 ${i === 0 ? 18 : 12} Tf 50 ${780 - i * 28} Td (${esc(l)}) Tj ET`).join("\n");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${Buffer.byteLength(text)} >>\nstream\n${text}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out));
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  out += offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("");
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}
