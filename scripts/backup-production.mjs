// READ-ONLY logical backup of a Supabase database + storage (every table PostgREST exposes,
// the schema snapshot, every storage object). Prints counts only — never row contents or secrets.
//
//   node scripts/backup-production.mjs <path-to-env-file> <output-folder>
//
// The env file must define SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY. Verify the result with
//   node scripts/verify-backup-restore.mjs <output-folder>
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const [envFile, OUT] = process.argv.slice(2);
if (!envFile || !OUT) throw new Error("usage: node scripts/backup-production.mjs <env file> <output folder>");
const ENV = Object.fromEntries(
  fs.readFileSync(envFile, "utf8").split(/\r?\n/).filter((l) => /^[A-Z0-9_]+=/.test(l)).map((l) => {
    const i = l.indexOf("=");
    return [l.slice(0, i), l.slice(i + 1).trim().replace(/^"(.*)"$/, "$1")];
  }),
);
fs.mkdirSync(path.join(OUT, "tables"), { recursive: true });
const H = { apikey: ENV.SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${ENV.SUPABASE_SERVICE_ROLE_KEY}` };

// 1. Schema snapshot: every table/view and column with its type, from PostgREST's own description.
const spec = await (await fetch(`${ENV.SUPABASE_URL}/rest/v1/`, { headers: { ...H, Accept: "application/openapi+json" } })).json();
fs.writeFileSync(path.join(OUT, "schema-openapi.json"), JSON.stringify(spec, null, 2));
const tables = Object.keys(spec.definitions ?? {}).sort();
const rpcs = Object.keys(spec.paths ?? {}).filter((p) => p.startsWith("/rpc/")).map((p) => p.slice(5));
console.log(`schema: ${tables.length} tables/views, ${rpcs.length} functions`);

// 2. Every row of every table, paged.
const manifest = { name: "CONROY_PRE_SHIPROCKET_DEPLOYMENT", takenAt: new Date().toISOString(), source: "production Supabase (PostgREST, service role, read-only)", tables: {}, functions: rpcs };
for (const t of tables) {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const r = await fetch(`${ENV.SUPABASE_URL}/rest/v1/${t}?select=*`, { headers: { ...H, Range: `${from}-${from + 999}`, "Range-Unit": "items", Prefer: "count=exact" } });
    if (!r.ok) { manifest.tables[t] = { error: `HTTP ${r.status}` }; break; }
    const page = await r.json();
    rows.push(...page);
    const total = Number((r.headers.get("content-range") || "").split("/")[1]);
    if (rows.length >= total || page.length === 0) break;
  }
  if (manifest.tables[t]?.error) { console.log(`  ${t}: ${manifest.tables[t].error}`); continue; }
  const json = JSON.stringify(rows);
  fs.writeFileSync(path.join(OUT, "tables", `${t}.json`), json);
  manifest.tables[t] = { rows: rows.length, sha256: crypto.createHash("sha256").update(json).digest("hex"), columns: Object.keys(spec.definitions[t]?.properties ?? {}) };
  console.log(`  ${t.padEnd(28)} ${String(rows.length).padStart(6)} rows`);
}

// 3. Storage: bucket list + object inventory (names, sizes) — files themselves are backed up separately.
const buckets = await (await fetch(`${ENV.SUPABASE_URL}/storage/v1/bucket`, { headers: H })).json();
manifest.storage = {};
for (const b of Array.isArray(buckets) ? buckets : []) {
  const list = [];
  const walk = async (prefix) => {
    const r = await fetch(`${ENV.SUPABASE_URL}/storage/v1/object/list/${b.id}`, { method: "POST", headers: { ...H, "Content-Type": "application/json" }, body: JSON.stringify({ prefix, limit: 1000, offset: 0 }) });
    for (const o of (await r.json()) ?? []) {
      if (o.id === null) await walk(`${prefix}${o.name}/`);
      else list.push({ name: `${prefix}${o.name}`, size: o.metadata?.size ?? null, mimetype: o.metadata?.mimetype ?? null });
    }
  };
  await walk("");
  manifest.storage[b.id] = { public: b.public, objects: list.length, bytes: list.reduce((n, o) => n + (o.size ?? 0), 0) };
  fs.writeFileSync(path.join(OUT, `storage-${b.id}-inventory.json`), JSON.stringify(list, null, 2));
  console.log(`storage ${b.id}: ${list.length} objects, ${(manifest.storage[b.id].bytes / 1e6).toFixed(1)} MB, public=${b.public}`);
}
fs.writeFileSync(path.join(OUT, "manifest.json"), JSON.stringify(manifest, null, 2));
console.log("manifest written");

// ── storage files ──
for (const bucket of Object.keys(manifest.storage)) {
  const list = JSON.parse(fs.readFileSync(path.join(OUT, `storage-${bucket}-inventory.json`), "utf8"));
  let ok = 0, bytes = 0, failed = [];
  for (const o of list) {
    const r = await fetch(`${ENV.SUPABASE_URL}/storage/v1/object/${bucket}/${o.name.split("/").map(encodeURIComponent).join("/")}`, { headers: H });
    if (!r.ok) { failed.push(o.name); continue; }
    const buf = Buffer.from(await r.arrayBuffer());
    const dest = path.join(OUT, "storage", bucket, ...o.name.split("/"));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, buf);
    o.sha256 = crypto.createHash("sha256").update(buf).digest("hex");
    o.downloaded = buf.length;
    ok++; bytes += buf.length;
  }
  fs.writeFileSync(path.join(OUT, `storage-${bucket}-inventory.json`), JSON.stringify(list, null, 2));
  manifest.storage[bucket].downloaded = ok;
  manifest.storage[bucket].downloadedBytes = bytes;
  manifest.storage[bucket].failed = failed.length;
  console.log(`${bucket}: ${ok}/${list.length} downloaded, ${(bytes / 1e6).toFixed(1)} MB, failed ${failed.length}`);
}
fs.writeFileSync(path.join(OUT, "manifest.json"), JSON.stringify(manifest, null, 2));
