import type { PriceBound, Pricer, TokenCounts } from "@eversynced/pheebs-core";
import { calcPrice, type ModelPrice } from "@pydantic/genai-prices";

/**
 * The day the pinned `@pydantic/genai-prices` release was published. Its bundle carries no date of
 * its own, so this stands for how old the prices are, and a test fails when the pin moves without it.
 */
export const PRICE_DATA_AS_OF = "2026-12-04";

// The context-window suffix Claude Code appends to a model id, which the price data does not know.
const CONTEXT_SUFFIX = /\[[^\]]*\]$/;

type Rate = number | { base: number; tiers: { price: number }[] } | undefined;

// A tiered rate is bounded, not known: a session's total cannot say which tier each request hit.
// The bounds are the least and the greatest price among the base and every tier, so they hold
// whatever order the library lists the tiers in.
export function rateOf(rate: Rate, bound: PriceBound): number | undefined {
  if (typeof rate === "number" || rate === undefined) return rate;
  const prices = [rate.base, ...rate.tiers.map((t) => t.price)];
  return bound === "low" ? Math.min(...prices) : Math.max(...prices);
}

/**
 * Prices a model's tokens from the bundled list prices. The library's input total includes cache
 * reads and writes, so they are added back to the plain input the log records. A model priced by
 * tier is priced per rate at its cheapest tier for the low bound and its dearest for the high one.
 */
export const pricer: Pricer = (model, day, tokens, bound) => {
  const timestamp = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(timestamp.getTime()) || timestamp.toISOString().slice(0, 10) !== day) {
    return undefined;
  }
  const priced = calcPrice(
    {
      input_tokens: tokens.input + tokens.cache_read + tokens.cache_write,
      output_tokens: tokens.output,
      cache_read_tokens: tokens.cache_read,
      cache_write_tokens: tokens.cache_write,
    },
    model.replace(CONTEXT_SUFFIX, ""),
    { providerId: "anthropic", timestamp },
  );
  if (!priced) return undefined;
  const price = priced.model_price;
  // The library prices a missing cache rate at zero, which would read as free cache.
  const noCacheRate =
    (tokens.cache_read > 0 && price.cache_read_mtok === undefined) ||
    (tokens.cache_write > 0 && price.cache_write_mtok === undefined);
  if (noCacheRate) return undefined;
  const tiered = Object.values(price).some((rate) => typeof rate === "object");
  const total = tiered ? tieredTotal(price, tokens, bound) : priced.total_price;
  return total !== undefined && Number.isFinite(total) ? total : undefined;
};

function tieredTotal(
  price: ModelPrice,
  tokens: TokenCounts,
  bound: PriceBound,
): number | undefined {
  const parts: [number, Rate][] = [
    [tokens.input, price.input_mtok],
    [tokens.output, price.output_mtok],
    [tokens.cache_read, price.cache_read_mtok],
    [tokens.cache_write, price.cache_write_mtok],
  ];
  let usd = 0;
  for (const [count, rate] of parts) {
    if (count === 0) continue;
    const per = rateOf(rate, bound);
    if (per === undefined) return undefined;
    usd += (count * per) / 1e6;
  }
  return usd;
}
