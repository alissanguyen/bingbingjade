import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import { buildAccountNav } from "@/app/account/account-nav";

// A server component that imports a function or constant from a "use client"
// module gets a client reference, not the value: calling it throws at render
// time ("Attempted to call X() from the server"), which neither tsc nor
// `next build` reports. /account crashed this way once Phase 2 was enabled.

const root = path.resolve(__dirname, "../..");

function walk(dir: string, out: string[] = []): string[] {
  for (const f of fs.readdirSync(dir)) {
    if (["node_modules", ".next", ".git"].includes(f)) continue;
    const p = path.join(dir, f);
    if (fs.statSync(p).isDirectory()) walk(p, out);
    else if (/\.(tsx?|jsx?)$/.test(f)) out.push(p);
  }
  return out;
}

const isClient = (p: string) => /^\s*(\/\/[^\n]*\n|\/\*[\s\S]*?\*\/\s*)*["']use client["']/.test(fs.readFileSync(p, "utf8"));

function resolveImport(from: string, spec: string): string | null {
  const base = spec.startsWith("@/") ? path.join(root, spec.slice(2)) : spec.startsWith(".") ? path.resolve(path.dirname(from), spec) : null;
  if (!base) return null;
  for (const ext of ["", ".ts", ".tsx", "/index.ts", "/index.tsx"]) {
    const p = base + ext;
    if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
  }
  return null;
}

describe("server code never imports non-component values from client modules", () => {
  it("only PascalCase components cross the client boundary", () => {
    const offenders: string[] = [];
    for (const f of [...walk(path.join(root, "app")), ...walk(path.join(root, "lib"))]) {
      if (isClient(f)) continue;
      const src = fs.readFileSync(f, "utf8");
      for (const m of src.matchAll(/import\s+(?!type\b)\{([^}]+)\}\s+from\s+["']([^"']+)["']/g)) {
        const target = resolveImport(f, m[2]);
        if (!target || !isClient(target)) continue;
        const names = m[1].split(",").map((s) => s.trim()).filter((s) => s && !s.startsWith("type ")).map((s) => s.split(/\s+as\s+/)[0]);
        const bad = names.filter((n) => !/^[A-Z][a-z]/.test(n) || /^[A-Z0-9_]+$/.test(n));
        if (bad.length) offenders.push(`${path.relative(root, f)} <- ${path.relative(root, target)}: ${bad.join(", ")}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe("account navigation", () => {
  it("adds enabled Phase 2 entries in their places", () => {
    expect(buildAccountNav([]).map((i) => i.href)).toEqual([
      "/account", "/account/orders", "/account/collection", "/account/rewards", "/account/addresses", "/account/settings",
    ]);
    expect(buildAccountNav(["saved_pieces", "recently_viewed", "jade_preferences", "birthday", "notifications"]).map((i) => i.href)).toEqual([
      "/account", "/account/orders", "/account/collection", "/account/saved", "/account/recently-viewed", "/account/rewards",
      "/account/preferences", "/account/birthday", "/account/addresses", "/account/notifications", "/account/settings",
    ]);
  });
});
