/**
 * In-memory stand-in for the supabase-js surface lib/product-images/server.ts
 * uses: product_image_uploads + product_original_images tables, the
 * image_path_is_referenced RPC (backed by a `referenced` set the test
 * controls), and Storage (a Map of bucket/path → bytes).
 *
 * A single UPDATE applies filter + write synchronously, like a conditional
 * UPDATE in Postgres, so revision races behave realistically.
 */
type Row = Record<string, unknown>;
type Filter = (r: Row) => boolean;

export function createImageUploadsFake() {
  const tables: Record<string, Row[]> = { product_image_uploads: [], product_original_images: [] };
  const storage = new Map<string, Buffer>(); // `${bucket}/${path}`
  const referenced = new Set<string>();
  const deleted: string[] = [];
  let clock = Date.now() - 3600_000;
  const now = () => new Date((clock += 1000)).toISOString();

  function from(table: string) {
    tables[table] ??= [];
    const filters: Filter[] = [];
    let op: "select" | "insert" | "update" | "delete" = "select";
    let values: Row | Row[] = {};
    let returning = false;
    let limit = Infinity;

    const run = () => {
      const rows = tables[table];
      if (op === "insert") {
        const list = Array.isArray(values) ? values : [values];
        for (const v of list) {
          if (table === "product_image_uploads" && rows.some((r) => r.id === v.id)) {
            return { data: null, error: { code: "23505", message: "duplicate key" } };
          }
          const t = now();
          rows.push({
            revision: 0, display_order: 0, superseded_paths: [], raw_path: null, source_path: null,
            wm_path: null, crop: null, logo_placement: null, error: null, product_id: null, finalized_at: null,
            created_at: t, updated_at: t, ...v,
          });
        }
        return { data: null, error: null };
      }
      const matched = rows.filter((r) => filters.every((f) => f(r))).slice(0, limit);
      if (op === "delete") {
        tables[table] = rows.filter((r) => !matched.includes(r));
        return { data: null, error: null };
      }
      if (op === "update") {
        const t = now();
        for (const r of matched) Object.assign(r, values, { updated_at: t });
        return { data: returning ? matched.map((r) => ({ ...r })) : null, error: null };
      }
      return { data: matched.map((r) => ({ ...r })), error: null };
    };

    const q: Record<string, unknown> = {
      select: () => { if (op !== "select") returning = true; return q; },
      insert: (v: Row | Row[]) => { op = "insert"; values = v; return q; },
      update: (v: Row) => { op = "update"; values = v; return q; },
      delete: () => { op = "delete"; return q; },
      order: () => q,
      eq: (c: string, v: unknown) => { filters.push((r) => r[c] === v); return q; },
      neq: (c: string, v: unknown) => {
        filters.push((r) => (v === "{}" && Array.isArray(r[c]) ? (r[c] as unknown[]).length > 0 : r[c] !== v));
        return q;
      },
      gte: (c: string, v: unknown) => { filters.push((r) => (r[c] as never) >= (v as never)); return q; },
      lt: (c: string, v: unknown) => { filters.push((r) => (r[c] as never) < (v as never)); return q; },
      in: (c: string, vs: unknown[]) => { filters.push((r) => vs.includes(r[c])); return q; },
      not: (c: string, operator: string, v: string) => {
        if (operator !== "in") throw new Error("fake: only not.in supported");
        const vs = v.replace(/[()]/g, "").split(",");
        filters.push((r) => !vs.includes(String(r[c])));
        return q;
      },
      limit: (n: number) => { limit = n; return q; },
      maybeSingle: async () => { const { data, error } = run(); return { data: (data as Row[] | null)?.[0] ?? null, error }; },
      single: async () => { const { data, error } = run(); return { data: (data as Row[] | null)?.[0] ?? null, error }; },
      then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(run()).then(res, rej),
    };
    return q;
  }

  const client = {
    from,
    rpc: async (fn: string, args: Row) => {
      if (fn !== "image_path_is_referenced") throw new Error(`fake: unknown rpc ${fn}`);
      return { data: referenced.has(String(args.p_path)), error: null };
    },
    storage: {
      from: (bucket: string) => ({
        createSignedUrl: async (path: string) =>
          storage.has(`${bucket}/${path}`)
            ? { data: { signedUrl: `https://fake/download/${bucket}/${path}` }, error: null }
            : { data: null, error: { message: "not found" } },
        createSignedUploadUrl: async (path: string) => ({ data: { signedUrl: `https://fake/${bucket}/${path}?token=t`, token: "t", path }, error: null }),
        upload: async (path: string, body: Buffer) => { storage.set(`${bucket}/${path}`, Buffer.from(body)); return { data: { path }, error: null }; },
        download: async (path: string) => {
          const b = storage.get(`${bucket}/${path}`);
          return b ? { data: new Blob([new Uint8Array(b)]), error: null } : { data: null, error: { message: "not found" } };
        },
        remove: async (paths: string[]) => {
          for (const p of paths) { storage.delete(`${bucket}/${p}`); deleted.push(`${bucket}/${p}`); }
          return { data: paths.map((name) => ({ name })), error: null };
        },
      }),
    },
  };

  return {
    client,
    tables,
    storage,
    referenced,
    deleted,
    /** Simulates the browser's direct PUT to a signed upload URL. */
    put: (bucket: string, path: string, bytes = Buffer.from("img")) => storage.set(`${bucket}/${path}`, bytes),
    row: (id: string) => tables.product_image_uploads.find((r) => r.id === id) as Row | undefined,
    age: (hours: number) => { for (const r of tables.product_image_uploads) r.updated_at = new Date(Date.parse(String(r.updated_at)) - hours * 3600_000).toISOString(); },
  };
}
