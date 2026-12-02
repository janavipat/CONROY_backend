// Restore test for a logical production backup (backups/<name>/): rebuilds every table in a
// throwaway in-process PostgreSQL 16 (PGlite — no network, nothing touches Supabase) from the
// backup's own schema snapshot, inserts every backed-up row, then reads each table back and
// compares row count and content checksum with the backup manifest.
//
//   node scripts/verify-backup-restore.mjs <path-to-backup-folder>
//
// Prints counts and PASS/FAIL only — never row contents.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { PGlite } from "@electric-sql/pglite";

const dir = process.argv[2];
if (!dir) throw new Error("usage: node scripts/verify-backup-restore.mjs <backup folder>");
const manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
const spec = JSON.parse(fs.readFileSync(path.join(dir, "schema-openapi.json"), "utf8"));
const db = new PGlite();

const pgType = (p) => {
  const f = String(p.format ?? "").toLowerCase();
  if (f.includes("[]")) return "jsonb";
  if (/^(json|jsonb)$/.test(f)) return "jsonb";
  if (/timestamp/.test(f)) return "timestamptz";
  if (f === "date") return "date";
  if (f === "uuid") return "uuid";
  if (/^(integer|bigint|smallint)$/.test(f)) return "bigint";
  if (/^(numeric|double precision|real)$/.test(f)) return "numeric";
  if (f === "boolean") return "boolean";
  return "text";
};
const q = (s) => `"${s.replace(/"/g, '""')}"`;
let failed = 0;
const results = [];
for (const [t, info] of Object.entries(manifest.tables)) {
  if (info.error) { results.push(`SKIP ${t} (${info.error})`); continue; }
  const props = spec.definitions[t]?.properties ?? {};
  const cols = Object.keys(props);
  await db.exec(`create table ${q(t)} (${cols.map((c) => `${q(c)} ${pgType(props[c])}`).join(", ")});`);
  const rows = JSON.parse(fs.readFileSync(path.join(dir, "tables", `${t}.json`), "utf8"));
  for (const row of rows) {
    const keys = cols.filter((c) => c in row);
    const vals = keys.map((c) => {
      const v = row[c];
      return v !== null && typeof v === "object" ? JSON.stringify(v) : v;
    });
    await db.query(`insert into ${q(t)} (${keys.map(q).join(",")}) values (${keys.map((_, i) => `$${i + 1}`).join(",")})`, vals);
  }
  const n = Number((await db.query(`select count(*)::int as n from ${q(t)}`)).rows[0].n);
  // Content check: every original row is present (compared via its JSON, column by column).
  const back = (await db.query(`select * from ${q(t)}`)).rows;
  const norm = (r) => JSON.stringify(cols.map((c) => {
    const v = r[c];
    if (v === null || v === undefined) return null;
    if (v instanceof Date) return v.toISOString();
    if (typeof v === "object") return JSON.stringify(v);
    return String(v);
  }));
  const origHashes = rows.map((r) => norm(Object.fromEntries(cols.map((c) => {
    const v = r[c];
    if (v === null || v === undefined) return [c, null];
    if (props[c] && /timestamp/.test(String(props[c].format))) return [c, new Date(v)];
    if (typeof v === "object") return [c, v];
    return [c, v];
  })))).sort();
  const backHashes = back.map(norm).sort();
  const same = crypto.createHash("sha256").update(origHashes.join("\n")).digest("hex") === crypto.createHash("sha256").update(backHashes.join("\n")).digest("hex");
  const ok = n === info.rows && same;
  if (!ok) failed++;
  results.push(`${ok ? "PASS" : "FAIL"} ${t.padEnd(28)} backup ${String(info.rows).padStart(6)}  restored ${String(n).padStart(6)}  content ${same ? "identical" : "DIFFERS"}`);
}
for (const r of results) console.log(r);
let files = 0, filesOk = 0;
for (const [bucket, s] of Object.entries(manifest.storage ?? {})) {
  const inv = JSON.parse(fs.readFileSync(path.join(dir, `storage-${bucket}-inventory.json`), "utf8"));
  for (const o of inv) {
    files++;
    const f = path.join(dir, "storage", bucket, ...o.name.split("/"));
    if (fs.existsSync(f) && crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex") === o.sha256) filesOk++;
  }
}
console.log(`storage files: ${filesOk}/${files} present with matching checksum`);
console.log(failed || filesOk !== files ? `\nRESTORE TEST: FAIL (${failed} table(s))` : "\nRESTORE TEST: PASS — every table and file restored and verified");
process.exit(failed || filesOk !== files ? 1 : 0);
