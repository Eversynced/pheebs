import { buildLocalReport } from "@eversynced/pheebs-core";
import { hasBackend } from "../backend-config.js";
import { COMPATIBLE_LOCAL_VERSIONS } from "../classify-local.js";
import { resolveLogPath } from "../config.js";
import { renderExplain } from "../explain.js";
import { fetchInsights } from "../insights.js";
import { DEFAULT_DAYS, readLogRows } from "../insights-local.js";
import { escapeControlChars, normalize } from "../insights-normalize.js";
import { type RenderOptions, renderInsights } from "../insights-render.js";
import { fetchTeamReport } from "../insights-team.js";
import { normalizeTeam } from "../insights-team-normalize.js";
import { renderTeamInsights } from "../insights-team-render.js";
import { LOCAL_ENDPOINT, readLocalUsage, usageEndpoint } from "../local-usage.js";
import { PRICE_DATA_AS_OF, pricer } from "../prices.js";

type Env = Record<string, string | undefined>;

const MIN_DAYS = 1;
const MAX_DAYS = 365;

// Windows outside Windows Terminal and VS Code is the case that matters: a legacy console prints
// replacement characters instead of block glyphs and cannot be told apart from a capable one.
export function supportsBlockGlyphs(env: Env, platform: string): boolean {
  if (env.WT_SESSION || env.TERM_PROGRAM === "vscode") return true;
  if (platform === "win32") return false;

  const locale = env.LC_ALL || env.LC_CTYPE || env.LANG;
  return !locale || /UTF-?8/i.test(locale);
}

export function resolveRenderOptions(
  env: Env,
  platform: string,
  columns: number | undefined,
): RenderOptions {
  // No columns means the output is not a terminal (piped, redirected, a CI log), and 80 is the
  // width that is safe to assume rather than a width to stretch to.
  return {
    width: columns && columns > 0 ? columns : 80,
    ascii: !supportsBlockGlyphs(env, platform),
  };
}

export type InsightsArgs =
  | {
      ok: true;
      days?: number;
      json: boolean;
      team?: true;
      local?: true;
      explain?: { term?: string };
    }
  | { ok: false; error: string };

function parseExplain(args: string[], at: number): InsightsArgs {
  const [flag, ...words] = args.slice(at);
  if (flag !== "--explain") words.unshift(flag.slice("--explain=".length));
  if (at > 0 || words.some((word) => word.startsWith("-"))) {
    return {
      ok: false,
      error: "--explain takes no other option. Use `pheebs insights --explain [term]`.",
    };
  }
  return { ok: true, json: false, explain: words.length > 0 ? { term: words.join(" ") } : {} };
}

// Both `--days 7` and `--days=7` are accepted: silently ignoring one form would report a window
// the developer did not ask for.
export function parseInsightsArgs(args: string[]): InsightsArgs {
  const explainAt = args.findIndex((arg) => arg === "--explain" || arg.startsWith("--explain="));
  if (explainAt >= 0) return parseExplain(args, explainAt);

  let days: number | undefined;
  let json = false;
  let team = false;
  let local = false;

  for (let at = 0; at < args.length; at++) {
    const arg = args[at];
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--team") {
      team = true;
      continue;
    }
    if (arg === "--local") {
      local = true;
      continue;
    }
    if (arg === "--days" || arg.startsWith("--days=")) {
      const raw = arg.startsWith("--days=") ? arg.slice("--days=".length) : args[++at];
      const parsed = Number(raw);
      if (!raw || !Number.isInteger(parsed) || parsed < MIN_DAYS || parsed > MAX_DAYS) {
        return {
          ok: false,
          error: `--days takes a whole number of days from ${MIN_DAYS} to ${MAX_DAYS}.`,
        };
      }
      days = parsed;
      continue;
    }
    // A mistyped flag that runs anyway reports a window the developer did not ask for, so it is
    // rejected the way `config` rejects an unknown key.
    return { ok: false, error: `unknown option "${arg}". Run \`pheebs --help\` for the list.` };
  }

  // A team report is the backend's by definition: one machine's log holds one developer.
  if (team && local) {
    return { ok: false, error: "--local has no team report. Team reports come from a backend." };
  }

  return { ok: true, days, json, ...(team && { team }), ...(local && { local }) };
}

export async function runInsights(args: string[]): Promise<void> {
  const parsed = parseInsightsArgs(args);
  if (!parsed.ok) {
    console.error(`pheebs: ${parsed.error}`);
    process.exit(1);
  }

  if (parsed.explain) {
    runExplain(parsed.explain.term);
    return;
  }

  if (parsed.team) {
    await runTeam(parsed.days, parsed.json);
    return;
  }

  // Without a backend the log is the only source there is, so it is read rather than refused.
  if (parsed.local || !hasBackend()) {
    await runLocal(parsed.days ?? DEFAULT_DAYS, parsed.json);
    return;
  }

  const result = await fetchInsights(parsed.days);
  if (!result.ok) {
    console.error(`pheebs: ${result.error}`);
    process.exit(1);
  }

  if (parsed.json) {
    // The body verbatim except that control characters inside its strings are escaped. A C1
    // control is legal raw inside a JSON string, and printing one hands a hostile backend the
    // terminal the render path denies it; escaping leaves the parsed value and key order intact.
    process.stdout.write(escapeControlChars(result.body));
    if (!result.body.endsWith("\n")) process.stdout.write("\n");
    return;
  }

  const opts = resolveRenderOptions(process.env, process.platform, process.stdout.columns);
  console.log(renderInsights(normalize(result.payload), opts).join("\n"));
}

async function runTeam(days: number | undefined, json: boolean): Promise<void> {
  const result = await fetchTeamReport(days);
  if (!result.ok) {
    console.error(`pheebs: ${result.error}`);
    process.exit(1);
  }
  if (json) {
    // The names in it are the backend's, and `JSON.stringify` leaves a C1 control raw.
    process.stdout.write(`${escapeControlChars(JSON.stringify(result.payload, null, 2))}\n`);
    return;
  }
  const opts = resolveRenderOptions(process.env, process.platform, process.stdout.columns);
  console.log(renderTeamInsights(normalizeTeam(result.payload), opts).join("\n"));
}

function runExplain(term: string | undefined): void {
  const opts = resolveRenderOptions(process.env, process.platform, process.stdout.columns);
  const explained = renderExplain(term, opts);
  if (!explained.ok) {
    console.error(`pheebs: ${explained.error}`);
    process.exit(1);
  }
  console.log(explained.lines.join("\n"));
}

async function runLocal(days: number, json: boolean): Promise<void> {
  // The log was written on this machine, so its platform is the one the hooks ran on.
  const windows = process.platform === "win32";
  let rows = readLogRows(resolveLogPath());
  if (usageEndpoint() === LOCAL_ENDPOINT) {
    // Best effort: a transcript that cannot be read leaves the report as the log alone gives it.
    const written = await readLocalUsage(rows).catch(() => 0);
    if (written > 0) rows = readLogRows(resolveLogPath());
  }
  const payload = buildLocalReport(rows, {
    days,
    today: new Date(),
    windows,
    // Only labels the developer's own classifier wrote count: a backend's classifier is not
    // vouched for here.
    gatedClassifiers: new Set(COMPATIBLE_LOCAL_VERSIONS),
    prices: { pricer, asOf: PRICE_DATA_AS_OF },
  });
  if (json) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return;
  }
  const opts = resolveRenderOptions(process.env, process.platform, process.stdout.columns);
  console.log(renderInsights(normalize(payload, { local: true }), opts).join("\n"));
}
