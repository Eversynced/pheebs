import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { PriceBound } from "@eversynced/pheebs-core";
import { describe, expect, it, vi } from "vitest";
import { PRICE_DATA_AS_OF, pricer as priceOf, rateOf } from "../src/prices.js";

const pricer = (
  model: string,
  day: string,
  t: ReturnType<typeof tokens>,
  bound: PriceBound = "low",
) => priceOf(model, day, t, bound);

const tokens = (t: Partial<Record<"input" | "output" | "cache_read" | "cache_write", number>>) => ({
  input: 0,
  output: 0,
  cache_read: 0,
  cache_write: 0,
  ...t,
});
const DAY = "2026-10-13";
const ALL = tokens({
  input: 1_000_000,
  output: 100_000,
  cache_read: 500_000,
  cache_write: 200_000,
});

const RATES: Record<string, { input: number; write: number; read: number; output: number }> = {
  "claude-opus-5-5": { input: 4, write: 5, read: 0.2, output: 20 },
  "claude-sonnet-5-5": { input: 2, write: 2.5, read: 0.1, output: 10 },
  "claude-fable-5-2": { input: 8, write: 10, read: 0.2, output: 40 },
};

describe("the genai-prices pricer", () => {
  it("prices a model's tokens at its rates, with plain input apart from cache", () => {
    for (const [model, { input, write, read, output }] of Object.entries(RATES)) {
      const expected =
        (1_000_000 * input + 200_000 * write + 500_000 * read + 100_000 * output) / 1e6;
      expect(
        pricer(
          model,
          DAY,
          tokens({ input: 1_000_000, output: 100_000, cache_read: 500_000, cache_write: 200_000 }),
        ),
      ).toBeCloseTo(expected, 9);
    }
  });

  it("prices each token type alone at its own rate, which is what a cache-only call needs", () => {
    const { input, write, read, output } = RATES["claude-opus-5-5"];
    expect(pricer("claude-opus-5-5", DAY, tokens({ input: 1_000_000 }))).toBeCloseTo(input, 9);
    expect(pricer("claude-opus-5-5", DAY, tokens({ output: 1_000_000 }))).toBeCloseTo(output, 9);
    expect(pricer("claude-opus-5-5", DAY, tokens({ cache_read: 1_000_000 }))).toBeCloseTo(read, 9);
    expect(pricer("claude-opus-5-5", DAY, tokens({ cache_write: 1_000_000 }))).toBeCloseTo(
      write,
      9,
    );
  });

  it("reads a model id the way the log writes it, without the context-window suffix", () => {
    expect(pricer("claude-opus-5-5[1m]", DAY, ALL)).toBe(pricer("claude-opus-5-5", DAY, ALL));
    expect(pricer("claude-opus-5-5[1m]", DAY, ALL)).toBeDefined();
  });

  it("prices a tiered model at its base for the low bound and at its last tier for the high one", () => {
    const rates: [keyof ReturnType<typeof tokens>, number, number][] = [
      ["input", 0.1, 0.5],
      ["output", 0.5, 2.5],
      ["cache_read", 0.01, 0.05],
      ["cache_write", 0.125, 0.625],
    ];
    for (const [kind, low, high] of rates) {
      const t = tokens({ [kind]: 1_000_000 });
      expect(pricer("claude-haiku-5-5", DAY, t, "low"), kind).toBeCloseTo(low, 9);
      expect(pricer("claude-haiku-5-5", DAY, t, "high"), kind).toBeCloseTo(high, 9);
    }
    expect(pricer("claude-haiku-5-5", DAY, ALL, "low")).toBeCloseTo(
      (1_000_000 * 0.1 + 100_000 * 0.5 + 500_000 * 0.01 + 200_000 * 0.125) / 1e6,
      9,
    );
    const sonnet = tokens({ input: 1_000_000 });
    expect(pricer("claude-sonnet-4-5", DAY, sonnet, "low")).toBeCloseTo(3, 9);
    expect(pricer("claude-sonnet-4-5", DAY, sonnet, "high")).toBeCloseTo(6, 9);
  });

  it("bounds a tiered rate by its cheapest and dearest price, in whatever order the tiers come", () => {
    const rate = { base: 2, tiers: [{ price: 9 }, { price: 1 }, { price: 4 }] };
    expect(rateOf(rate, "low")).toBe(1);
    expect(rateOf(rate, "high")).toBe(9);
    expect(rateOf(3, "low")).toBe(3);
    expect(rateOf(undefined, "high")).toBeUndefined();
  });

  it("keeps the bounds apart for a tiered model and equal for an untiered one", () => {
    expect(pricer("claude-haiku-5-5", DAY, ALL, "high")).toBeGreaterThan(
      pricer("claude-haiku-5-5", DAY, ALL, "low") ?? Number.POSITIVE_INFINITY,
    );
    expect(pricer("claude-opus-5-5", DAY, ALL, "high")).toBe(
      pricer("claude-opus-5-5", DAY, ALL, "low"),
    );
  });

  it("leaves a model it has no price for unpriced, never zero", () => {
    for (const model of ["default", "<synthetic>", "", "grok-4.7", "claude-nonesuch-9"]) {
      expect(pricer(model, DAY, ALL), model).toBeUndefined();
    }
  });

  it("prices on the session's day: a model was tiered until a date and flat after it", () => {
    const million = tokens({ input: 1_000_000, output: 1_000_000 });
    expect(pricer("claude-opus-4-6", "2026-03-12", million, "low")).toBeCloseTo(30, 9);
    expect(pricer("claude-opus-4-6", "2026-03-12", million, "high")).toBeCloseTo(47.5, 9);
    expect(pricer("claude-opus-4-6", "2026-03-13", million, "low")).toBeCloseTo(30, 9);
    expect(pricer("claude-opus-4-6", "2026-03-13", million, "high")).toBeCloseTo(30, 9);
  });

  it("gives no price when a model has no rate for cache tokens the session used", () => {
    const plain = tokens({ input: 1_000_000, output: 100_000 });
    expect(pricer("claude-2.1", DAY, plain)).toBeDefined();
    expect(pricer("claude-2.1", DAY, tokens({ ...plain, cache_read: 500_000 }))).toBeUndefined();
    expect(pricer("claude-2.1", DAY, tokens({ ...plain, cache_write: 1 }))).toBeUndefined();
  });

  it("leaves a day that is not a date unpriced", () => {
    expect(pricer("claude-opus-5-5", "not a day", ALL)).toBeUndefined();
    expect(pricer("claude-opus-5-5", "2026-02-30", ALL)).toBeUndefined();
  });

  it("makes no request, so the report stays local", () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    try {
      pricer("claude-opus-5-5", DAY, ALL);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("prices no tokens at zero", () => {
    expect(pricer("claude-opus-5-5", DAY, tokens({}))).toBe(0);
  });
});

describe("the price data's date", () => {
  const root = join(import.meta.dirname, "..");
  const pinned = JSON.parse(readFileSync(join(root, "package.json"), "utf-8")).dependencies[
    "@pydantic/genai-prices"
  ];
  const installed = JSON.parse(
    readFileSync(join(root, "node_modules", "@pydantic", "genai-prices", "package.json"), "utf-8"),
  ).version;
  // The bundle carries no date, so the date is the day its pinned release was published. Bumping
  // the pin means adding the new release's day here and in src/prices.ts, or this fails.
  const RELEASED: Record<string, string> = { "0.3.0": "2026-12-04" };

  it("is the release day of the pinned bundle, so a bump cannot keep the old date", () => {
    expect(installed).toBe(pinned);
    expect(RELEASED[pinned]).toBeDefined();
    expect(PRICE_DATA_AS_OF).toBe(RELEASED[pinned]);
  });
});
