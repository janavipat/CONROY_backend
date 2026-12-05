import crypto from "node:crypto";

/**
 * In-memory stand-in for the subset of supabase-js used by the code under
 * test. Each operation runs synchronously when awaited, which models the
 * atomicity of a single PostgREST request (conditional updates, unique
 * constraints) closely enough for race tests.
 *
 * Can emulate an un-migrated schema: columns listed in `missingColumns` make
 * writes fail with PostgREST's "column not found" error — and, as in
 * PostgREST, selecting, filtering or ordering by one fails with Postgres's
 * 42703 — and tables in `missingTables` fail like a missing relation.
 */

type Row = Record<string, unknown>;
type PgError = { code: string; message: string };

const UNIQUE: Record<string, string[][]> = {
  shipments: [["order_id"], ["waybill"]],
  orders: [["razorpay_payment_id"], ["razorpay_order_id"], ["checkout_key"]],
  stock_alerts: [["product_handle"]],
  shipment_events: [["waybill", "status", "occurred_at"]],
  payment_intents: [["razorpay_order_id"]],
  shipment_jobs: [["order_id", "kind"]],
  payment_anomalies: [["kind", "razorpay_payment_id"]],
  whatsapp_notifications: [["order_id", "event"]],
};

/** Partial unique indexes: the constraint applies only to rows matching `where`. */
const UNIQUE_WHERE: Record<string, (r: Row) => boolean> = {
  // whatsapp_notifications_order_event_uidx … where status in ('sent','simulated')
  whatsapp_notifications: (r) => r.status === "sent" || r.status === "simulated",
  // stock_alerts_one_open_per_product … where resolved_at is null
  stock_alerts: (r) => r.resolved_at === null || r.resolved_at === undefined,
};

const DEFAULTS: Record<string, () => Row> = {
  orders: () => ({ status: "pending", fulfillment_status: "Pending", refund_status: "None", discount: 0, currency: "INR", created_at: new Date().toISOString(), deleted_at: null }),
  // shipping.sql / shipping-v3.sql: the column default stays Delhivery (the
  // code always writes provider explicitly on insert).
  shipments: () => ({ status: "pending", provider: "delhivery", created_at: new Date().toISOString(), updated_at: new Date().toISOString() }),
  whatsapp_notifications: () => ({ created_at: new Date().toISOString() }),
  shipment_events: () => ({ provider: "delhivery", received_at: new Date().toISOString() }),
  payment_intents: () => ({ status: "created", extra_payment_ids: [], order_id: null, razorpay_payment_id: null, created_at: new Date().toISOString(), updated_at: new Date().toISOString() }),
  shipment_jobs: () => ({ state: "queued", attempts: 0, next_run_at: new Date().toISOString(), created_at: new Date().toISOString(), locked_at: null, last_error: null }),
};

const clone = <T>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

type Filter = (r: Row) => boolean;

function cmp(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a === null || a === undefined) return -1;
  if (b === null || b === undefined) return 1;
  return String(a) < String(b) ? -1 : 1;
}

function parseScalar(v: string): unknown {
  // PostgREST: a double-quoted value is taken literally (reserved chars allowed).
  if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) return v.slice(1, -1);
  if (v === "null") return null;
  if (v === "true") return true;
  if (v === "false") return false;
  return v;
}

function opFilter(col: string, op: string, value: unknown): Filter {
  switch (op) {
    case "eq": return (r) => r[col] === value || String(r[col]) === String(value);
    case "neq": return (r) => r[col] !== null && r[col] !== undefined && String(r[col]) !== String(value);
    case "is": return (r) => (value === null ? r[col] === null || r[col] === undefined : r[col] === value);
    case "lt": return (r) => r[col] !== null && r[col] !== undefined && cmp(r[col], value) < 0;
    case "lte": return (r) => r[col] !== null && r[col] !== undefined && cmp(r[col], value) <= 0;
    case "gt": return (r) => r[col] !== null && r[col] !== undefined && cmp(r[col], value) > 0;
    case "gte": return (r) => r[col] !== null && r[col] !== undefined && cmp(r[col], value) >= 0;
    case "in": return (r) => (value as unknown[]).map(String).includes(String(r[col]));
    default: throw new Error(`fakeSupabase: unsupported op ${op}`);
  }
}

export class FakeSupabase {
  tables = new Map<string, Row[]>();
  missingColumns = new Map<string, Set<string>>();
  missingTables = new Set<string>();
  /** Every write, for assertions. */
  log: { table: string; op: string; payload?: unknown }[] = [];
  /** Next matching operation returns this error (failure injection). */
  failures: { table: string; op: string; error: PgError; remaining: number }[] = [];

  failNext(table: string, op: "select" | "insert" | "update" | "delete" | "upsert", error: PgError = { code: "XX000", message: "injected failure" }, times = 1) {
    this.failures.push({ table, op, error, remaining: times });
  }

  takeFailure(table: string, op: string): PgError | null {
    const f = this.failures.find((x) => x.table === table && x.op === op && x.remaining > 0);
    if (!f) return null;
    f.remaining--;
    return f.error;
  }

  table(name: string): Row[] {
    if (!this.tables.has(name)) this.tables.set(name, []);
    return this.tables.get(name)!;
  }

  seed(name: string, rows: Row[]): Row[] {
    const t = this.table(name);
    const out = rows.map((r) => ({ ...(DEFAULTS[name]?.() ?? {}), id: crypto.randomUUID(), ...r }));
    t.push(...out);
    return out;
  }

  rows(name: string): Row[] {
    return clone(this.table(name));
  }

  from(name: string) {
    return new Query(this, name);
  }

  /**
   * The inventory-v2.sql functions, with the same semantics (JavaScript runs
   * each call to completion without interleaving, which is what the SQL's
   * row locks guarantee). Any other function: "not available".
   */
  async rpc(fn: string, args: Record<string, unknown> = {}) {
    if (this.missingTables.has(`rpc:${fn}`)) return { data: null, error: { code: "PGRST202", message: `Could not find the function public.${fn}` } };
    const orderId = args.p_order_id;
    if (fn === "reserve_order_stock" || fn === "release_order_stock") {
      const order = this.table("orders").find((o) => o.id === orderId);
      if (!order) return { data: { ok: false, error: "order_not_found" }, error: null };
      const qty = new Map<string, number>();
      for (const i of this.table("order_items").filter((i) => i.order_id === orderId)) {
        qty.set(String(i.product_handle), (qty.get(String(i.product_handle)) ?? 0) + Number(i.quantity));
      }
      const products = this.table("products");
      if (fn === "reserve_order_stock") {
        if (order.stock_reserved_at) return { data: { ok: true, already: true }, error: null };
        const shortfall = [...qty]
          .map(([handle, n]) => ({ handle, requested: n, available: Number(products.find((p) => p.handle === handle)?.stock ?? 0) }))
          .filter((s) => s.available < s.requested);
        if (shortfall.length) return { data: { ok: false, shortfall }, error: null };
        for (const [handle, n] of qty) {
          const p = products.find((x) => x.handle === handle)!;
          p.stock = Number(p.stock ?? 0) - n;
        }
        order.stock_reserved_at = new Date().toISOString();
        return { data: { ok: true }, error: null };
      }
      if (!order.stock_reserved_at || order.stock_restored_at) return { data: { ok: true, released: false }, error: null };
      order.stock_restored_at = new Date().toISOString();
      for (const [handle, n] of qty) {
        const p = products.find((x) => x.handle === handle);
        if (p) p.stock = Number(p.stock ?? 0) + n;
      }
      return { data: { ok: true, released: true }, error: null };
    }
    return { data: null, error: { code: "PGRST202", message: "rpc not available in tests" } };
  }

  get auth() {
    return { getUser: async () => ({ data: { user: null }, error: { message: "not supported" } }) };
  }

  /** In-memory Supabase Storage: enough for settings and the admin snapshots (blobStore). */
  files = new Map<string, Buffer>();
  buckets = new Set<string>();
  get storage() {
    const db = this;
    return {
      getBucket: async (id: string) => ({ data: db.buckets.has(id) ? { id } : null, error: db.buckets.has(id) ? null : { message: "Bucket not found" } }),
      createBucket: async (id: string) => {
        db.buckets.add(id);
        return { data: { name: id }, error: null };
      },
      from: (bucket: string) => ({
        upload: async (path: string, body: Buffer | string) => {
          db.files.set(`${bucket}/${path}`, Buffer.isBuffer(body) ? body : Buffer.from(String(body)));
          return { data: { path }, error: null };
        },
        download: async (path: string) => {
          const buf = db.files.get(`${bucket}/${path}`);
          return buf ? { data: new Blob([buf]), error: null } : { data: null, error: { message: "Object not found" } };
        },
      }),
    };
  }

  checkColumns(table: string, row: Row): PgError | null {
    if (this.missingTables.has(table)) return { code: "PGRST205", message: `Could not find the table 'public.${table}' in the schema cache` };
    const missing = this.missingColumns.get(table);
    if (!missing) return null;
    const bad = Object.keys(row).find((k) => missing.has(k));
    return bad ? { code: "PGRST204", message: `Could not find the '${bad}' column of '${table}' in the schema cache` } : null;
  }

  uniqueViolation(table: string, candidate: Row, ignoreId?: unknown): PgError | null {
    const applies = UNIQUE_WHERE[table] ?? (() => true);
    if (!applies(candidate)) return null;
    for (const cols of UNIQUE[table] ?? []) {
      if (cols.some((c) => candidate[c] === null || candidate[c] === undefined)) continue;
      const clash = this.table(table).find((r) => r.id !== ignoreId && applies(r) && cols.every((c) => String(r[c]) === String(candidate[c])));
      if (clash) return { code: "23505", message: `duplicate key value violates unique constraint (${table}: ${cols.join(",")})` };
    }
    return null;
  }
}

class Query implements PromiseLike<{ data: unknown; error: PgError | null }> {
  private op: "select" | "insert" | "update" | "delete" | "upsert" = "select";
  private payload: Row | Row[] | undefined;
  private filters: Filter[] = [];
  private returning = false;
  private columns = "*";
  private orderBy: { col: string; asc: boolean } | null = null;
  private max: number | null = null;
  private mode: "many" | "single" | "maybeSingle" = "many";
  private conflict: string[] | null = null;
  /** Columns this query filters or orders by (for the un-migrated-schema emulation). */
  private usedCols = new Set<string>();

  constructor(private db: FakeSupabase, private name: string) {}

  private use(c: string) { this.usedCols.add(c.split("->")[0].trim()); }

  select(cols = "*") {
    if (this.op === "select") this.columns = cols;
    else {
      this.returning = true;
      this.columns = cols;
    }
    return this;
  }
  insert(rows: Row | Row[]) { this.op = "insert"; this.payload = rows; return this; }
  update(patch: Row) { this.op = "update"; this.payload = patch; return this; }
  delete() { this.op = "delete"; return this; }
  upsert(rows: Row | Row[], opts?: { onConflict?: string }) {
    this.op = "upsert";
    this.payload = rows;
    this.conflict = opts?.onConflict?.split(",").map((s) => s.trim()) ?? ["id"];
    return this;
  }
  eq(c: string, v: unknown) { this.use(c); this.filters.push(opFilter(c, "eq", v)); return this; }
  neq(c: string, v: unknown) { this.use(c); this.filters.push(opFilter(c, "neq", v)); return this; }
  in(c: string, v: unknown[]) { this.use(c); this.filters.push(opFilter(c, "in", v)); return this; }
  is(c: string, v: unknown) { this.use(c); this.filters.push(opFilter(c, "is", v)); return this; }
  lt(c: string, v: unknown) { this.use(c); this.filters.push(opFilter(c, "lt", v)); return this; }
  lte(c: string, v: unknown) { this.use(c); this.filters.push(opFilter(c, "lte", v)); return this; }
  gt(c: string, v: unknown) { this.use(c); this.filters.push(opFilter(c, "gt", v)); return this; }
  gte(c: string, v: unknown) { this.use(c); this.filters.push(opFilter(c, "gte", v)); return this; }
  filter(c: string, op: string, v: unknown) { this.use(c); this.filters.push(opFilter(c, op, v)); return this; }
  match(obj: Row) { for (const [k, v] of Object.entries(obj)) this.eq(k, v); return this; }
  not(c: string, op: string, v: unknown) { this.use(c); const f = opFilter(c, op, v); this.filters.push((r) => !f(r)); return this; }
  or(expr: string) {
    const parts = expr.split(",").map((p) => {
      const first = p.indexOf(".");
      const second = p.indexOf(".", first + 1);
      this.use(p.slice(0, first));
      return opFilter(p.slice(0, first), p.slice(first + 1, second), parseScalar(p.slice(second + 1)));
    });
    this.filters.push((r) => parts.some((f) => f(r)));
    return this;
  }
  order(col: string, opts?: { ascending?: boolean }) { this.use(col); this.orderBy = { col, asc: opts?.ascending !== false }; return this; }
  limit(n: number) { this.max = n; return this; }
  range(from: number, to: number) { this.max = to - from + 1; return this; }
  single() { this.mode = "single"; return this; }
  maybeSingle() { this.mode = "maybeSingle"; return this; }

  then<A = { data: unknown; error: PgError | null }, B = never>(
    onFulfilled?: ((v: { data: unknown; error: PgError | null }) => A | PromiseLike<A>) | null,
    onRejected?: ((e: unknown) => B | PromiseLike<B>) | null,
  ): PromiseLike<A | B> {
    return Promise.resolve().then(() => this.run()).then(onFulfilled, onRejected);
  }

  private matching(): Row[] {
    return this.db.table(this.name).filter((r) => this.filters.every((f) => f(r)));
  }

  private embed(rows: Row[]): Row[] {
    const m = this.columns.match(/(\w+):(\w+)\(\*\)/);
    if (!m) return rows;
    const [, alias, child] = m;
    const fk = `${this.name.replace(/s$/, "")}_id`;
    return rows.map((r) => ({ ...r, [alias]: this.db.table(child).filter((c) => c[fk] === r.id).map(clone) }));
  }

  private shape(rows: Row[]): { data: unknown; error: PgError | null } {
    let out = rows;
    if (this.orderBy) {
      const { col, asc } = this.orderBy;
      out = [...out].sort((a, b) => (asc ? cmp(a[col], b[col]) : cmp(b[col], a[col])));
    }
    if (this.max !== null) out = out.slice(0, this.max);
    out = this.embed(out.map(clone));
    if (this.mode === "single") {
      if (out.length !== 1) return { data: null, error: { code: "PGRST116", message: `expected 1 row, got ${out.length}` } };
      return { data: out[0], error: null };
    }
    if (this.mode === "maybeSingle") {
      if (out.length > 1) return { data: null, error: { code: "PGRST116", message: "multiple rows" } };
      return { data: out[0] ?? null, error: null };
    }
    return { data: out, error: null };
  }

  private run(): { data: unknown; error: PgError | null } {
    const db = this.db;
    if (db.missingTables.has(this.name)) {
      return { data: null, error: { code: "PGRST205", message: `Could not find the table 'public.${this.name}' in the schema cache` } };
    }
    const missingCols = db.missingColumns.get(this.name);
    if (missingCols?.size) {
      // Top-level selected columns (embedded "alias:table(...)" parts aside).
      const selected = this.columns.replace(/\w+:\w+\([^)]*\)|\w+\([^)]*\)/g, "").split(",").map((c) => c.trim().split(":").pop()!.trim()).filter((c) => c && c !== "*");
      const bad = [...selected, ...this.usedCols].find((c) => missingCols.has(c));
      if (bad) return { data: null, error: { code: "42703", message: `column ${this.name}.${bad} does not exist` } };
    }
    const table = db.table(this.name);
    const injected = db.takeFailure(this.name, this.op);
    if (injected) return { data: null, error: injected };

    if (this.op === "select") return this.shape(this.matching());

    if (this.op === "insert" || this.op === "upsert") {
      const input = Array.isArray(this.payload) ? this.payload : [this.payload as Row];
      const written: Row[] = [];
      for (const raw of input) {
        const colErr = db.checkColumns(this.name, raw);
        if (colErr) return { data: null, error: colErr };
        if (this.op === "upsert") {
          const existing = table.find((r) => this.conflict!.every((c) => String(r[c]) === String(raw[c])));
          if (existing) {
            Object.assign(existing, clone(raw));
            written.push(existing);
            continue;
          }
        }
        const row: Row = { ...(DEFAULTS[this.name]?.() ?? {}), id: crypto.randomUUID(), ...clone(raw) };
        const dup = db.uniqueViolation(this.name, row);
        if (dup) return { data: null, error: dup };
        table.push(row);
        written.push(row);
      }
      db.log.push({ table: this.name, op: this.op, payload: clone(this.payload) });
      return this.returning || this.mode !== "many" ? this.shape(written) : { data: null, error: null };
    }

    if (this.op === "update") {
      const patch = this.payload as Row;
      const colErr = db.checkColumns(this.name, patch);
      if (colErr) return { data: null, error: colErr };
      const targets = this.matching();
      for (const r of targets) {
        const dup = db.uniqueViolation(this.name, { ...r, ...patch }, r.id);
        if (dup) return { data: null, error: dup };
      }
      for (const r of targets) Object.assign(r, clone(patch));
      db.log.push({ table: this.name, op: "update", payload: clone(patch) });
      return this.returning ? this.shape(targets) : { data: null, error: null };
    }

    // delete
    const targets = this.matching();
    db.tables.set(this.name, table.filter((r) => !targets.includes(r)));
    db.log.push({ table: this.name, op: "delete" });
    return this.returning ? this.shape(targets) : { data: null, error: null };
  }
}
