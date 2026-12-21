import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";

// Supabase's pg_safeupdate refuses DELETE without WHERE on API connections, so
// a bare `DELETE FROM t;` inside a function called through supabase.rpc()
// fails (21000) and rolls the whole call back. migration_153's aggregation
// functions did this; migration_154 replaces them with that one change.

const read = (f: string) => readFileSync(join(__dirname, "../../supabase", f), "utf8");
const fn = (sql: string, name: string) => {
  const start = sql.indexOf(`CREATE OR REPLACE FUNCTION public.${name}(`);
  expect(start).toBeGreaterThan(-1);
  const end = sql.indexOf("\n$$;", start);
  return sql.slice(start, end + 4);
};
const bareDelete = /^\s*DELETE\s+FROM\s+[\w."]+\s*;/im;

describe("migration_154: aggregation functions run through the API", () => {
  const m153 = read("migration_153.sql");
  const m154 = read("migration_154.sql");

  for (const [name, table] of [
    ["refresh_product_engagement_stats", "product_affinity"],
    ["refresh_product_engagement_stats_test", "product_affinity_test"],
  ] as const) {
    it(`${name} has no DELETE without WHERE`, () => {
      expect(fn(m154, name)).not.toMatch(bareDelete);
      expect(fn(m154, name)).toContain(`DELETE FROM public.${table} WHERE true;`);
    });

    it(`${name} is otherwise identical to migration_153`, () => {
      const fixed = fn(m153, name).replace(`DELETE FROM public.${table};`, `DELETE FROM public.${table} WHERE true;`);
      expect(fn(m154, name)).toBe(fixed);
    });
  }

  it("keeps service_role-only EXECUTE and runs in one transaction", () => {
    expect(m154).toMatch(/REVOKE ALL ON FUNCTION public\.refresh_product_engagement_stats\(text, jsonb\) FROM PUBLIC, anon, authenticated;/);
    expect(m154).toMatch(/REVOKE ALL ON FUNCTION public\.refresh_product_engagement_stats_test\(text, jsonb\) FROM PUBLIC, anon, authenticated;/);
    expect(m154).toMatch(/^BEGIN;$/m);
    expect(m154).toMatch(/^COMMIT;$/m);
  });
});
