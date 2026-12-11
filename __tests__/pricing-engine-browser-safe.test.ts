import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// The client build lowers `**` to Math.pow, which throws on BigInt
// ("Cannot convert a BigInt value to a number") and crashed /add on input.
describe("pricing engine is safe for the browser build", () => {
  it("does not use the ** operator", () => {
    const src = readFileSync(join(__dirname, "../lib/pricing/engine.ts"), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "");
    expect(src).not.toMatch(/\*\*/);
  });
});
