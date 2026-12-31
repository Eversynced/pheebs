// The boundary between an untrusted `/insights` response and the renderer. `/insights` is a route
// self-hosters implement, so a payload can be malformed, hostile, or merely enormous. Everything
// that defends against that lives here and nowhere else: shapes are checked, numbers are validated,
// strings are stripped of anything a terminal would execute, and rows and lengths are bounded.
// What comes out is a structure the renderer can be simple and total over, and the renderer does
// no guarding of its own.

// The last two are the local report's own, for a signal this machine could not compute yet. They are
// never read from a backend, which has its own classifier and its own usage.
export type Reason =
  | "no_consent"
  | "not_implemented"
  | "insufficient_data"
  | "needs_classifier_gate"
  | "no_usage";

export interface Competency {
  name: string;
  state: string;
  share?: number;
}

export interface Repertoire {
  competencies: Competency[];
  recurring?: number;
  applicable?: number;
  sessions?: number;
  activeWeeks?: number;
  artifactBreadth?: number;
  auto?: number;
  manual?: number;
  /** Local report only: sessions whose split-phase delivery the log cannot decide. */
  unknownModelSessions?: number;
}

export interface Signal {
  label: string;
  unit: string;
  value?: number;
  teamMedian?: number;
  /** Empty when absent and when unusable; `trendUnusable` tells the two apart. */
  trend: number[];
  trendUnusable: boolean;
  /** Local report only: sessions counted that also hold a prompt without a gated label. */
  unlabeled?: number;
  /** Which way those prompts can move the value, and so which way it can be wrong. */
  bound?: "lower" | "upper";
  /** Local verification coverage only: null when the log gave no usable count. */
  reviewPass?: ReviewPass | null;
}

/** Edited sessions a review could show in, and those of them that ran one after an edit. */
export interface ReviewPass {
  sessions: number;
  reviewed: number;
}

/** The fit rate's own denominator and both directions of miss. */
export interface Fit {
  sessions?: number;
  /** Sessions the log could not judge, which are in neither the rate nor the split. */
  undecided?: number;
  /** Sessions core left out of the fit altogether: a prompt not sized, or none labeled. */
  unsized?: number;
  fit: number;
  overProvisioned: number;
  underPowered: number;
}

/**
 * Repair-heavy sessions by reading, beside the signals rather than one of them. The readings sum to
 * at most `sessions`: a session that matches none gets no reading rather than a default one.
 */
export interface Attribution {
  sessions?: number;
  /** Local report only: left-out sessions that would be repair-heavy if their unlabeled prompts were repairs. */
  withUnlabeled?: number;
  context: number;
  model: number;
  taskDifficulty: number;
}

export interface Row {
  label: string;
  amount?: number;
}

export interface Cost {
  /** Sessions a cheaper model would have served that the prices could not cover. */
  unpriced?: number;
  priceData?: { asOf: string; stale: boolean };
  basis: string;
  basisSupplied: boolean;
  classes: Row[];
  savings: { model: string; usd?: number; sessions?: number }[];
  effort?: number;
  scopes: Row[];
  cache: { label: string; share?: number }[];
}

export interface Tokens {
  sessions?: number;
  models: {
    label: string;
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
  }[];
  perDay?: number[];
  subagentShare?: number;
  cacheShare?: number;
}

export type Body =
  | { kind: "unavailable"; reason?: Reason }
  | { kind: "repertoire"; data: Repertoire }
  | {
      kind: "signals";
      data: Signal[];
      fit?: Fit;
      attribution?: Attribution;
      unavailable?: Unavailable[];
    }
  | { kind: "cost"; data: Cost }
  | { kind: "tokens"; data: Tokens };

/** A signal the local report names as missing, and why. */
export interface Unavailable {
  label: string;
  reason?: Reason;
}

export interface Section {
  label: string;
  body: Body;
  /** Rows the bounds dropped, so the reader is told rather than shown a shortened list. */
  dropped: number;
}

export interface Report {
  /** Built from this machine's log rather than answered by a backend. */
  local: boolean;
  days?: number;
  sections: Section[];
  /** Sections this client version does not render, which is not the same as none at all. */
  unrecognized: number;
}

// A competency profile is a handful of rows and a weekly trend is at most a year of weeks. These
// are far above any real report and far below what stalls a terminal.
const MAX_ROWS = 200;
const MAX_TEXT = 200;
const MAX_TREND = 400;

export const FALLBACK_BASIS =
  "no basis supplied by this backend, so this is not money already saved";

const REASONS: Reason[] = ["no_consent", "not_implemented", "insufficient_data"];
const LOCAL_REASONS: Reason[] = [...REASONS, "needs_classifier_gate", "no_usage"];

export const SIGNALS: [string, string][] = [
  ["verification_coverage", "Verification coverage"],
  ["pushback_rate", "Pushback rate"],
  ["refinement_to_repair", "Refinement-to-repair ratio"],
  ["wholesale_accept", "Wholesale-accept rate"],
  ["model_fit", "Model-fit rate"],
];

// An unlabeled prompt is never a pushback and never a challenge, so the first can only read low and
// the second only high.
const BOUNDS: Record<string, Signal["bound"]> = {
  pushback_rate: "lower",
  wholesale_accept: "upper",
};

const SECTIONS = ["repertoire", "judgement_signals"];

const LABELS: Record<string, string> = {
  repertoire: "Repertoire",
  judgement_signals: "Judgement signals",
};

// Pricing arrives inside `judgement_signals`, on the signal it renders, but it keeps its own
// block in the report: a dollar figure printed among the rates reads as one of them.
const PRICED_LABEL = "Cost";
const TOKENS_LABEL = "Tokens";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

// An escape sequence reaching a terminal is not text. OSC 52 writes the reader's clipboard, CSI
// blanks or overwrites what was already drawn, a bare CR overwrites the figure printed beside it,
// and a newline forges a line that reads as this tool's own output. Built from strings rather
// than regex literals so the escape codes stay legible as text: a literal here would carry real
// control bytes in the source, which editors and diffs hide.
const OSC = "\\u001b\\][^\\u0007\\u001b]*(?:\\u0007|\\u001b\\\\)?";
const CSI = "\\u001b\\[[0-?]*[ -/]*[@-~]";
const ESCAPE_SEQUENCE = new RegExp(`${OSC}|${CSI}|\\u001b.`, "g");
// biome-ignore lint/complexity/useRegexLiterals: a literal here trips noControlCharactersInRegex
const CONTROL_CHAR = new RegExp("[\\u0000-\\u001f\\u007f-\\u009f]", "g");

// Bidi overrides and isolates can display a label as text other than what was sent, and the line
// and paragraph separators break a row in two. Joiners are left alone: they are real text.
// biome-ignore lint/complexity/useRegexLiterals: a literal would embed invisible bidi characters
const BIDI = new RegExp("[\\u061c\\u200e\\u200f\\u202a-\\u202e\\u2066-\\u2069\\u2028\\u2029]", "g");

// A surrogate with no partner is not a character. A terminal draws one replacement glyph per
// orphan while `string-width` measures it as nothing, so a row of them is drawn far wider than
// the column it was measured into and the alignment the report depends on is lost.
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

function sanitize(value: string): string {
  return value
    .replace(ESCAPE_SEQUENCE, "")
    .replace(CONTROL_CHAR, " ")
    .replace(BIDI, " ")
    .replace(LONE_SURROGATE, "");
}

// Sanitized, bounded, and never longer than a terminal can use. The bound is counted in code
// points: cutting at a UTF-16 unit can split a surrogate pair, which would manufacture the very
// orphan `sanitize` exists to remove. One extra unit is taken before counting so a pair that
// straddles the bound is seen whole rather than halved by the pre-slice.
export function text(value: unknown): string {
  if (typeof value !== "string") return "";
  if (value.length <= MAX_TEXT) return sanitize(value);
  return sanitize(
    Array.from(value.slice(0, MAX_TEXT + 1))
      .slice(0, MAX_TEXT)
      .join(""),
  );
}

/** A row keeps an identity even when the backend sent no usable name for it. */
export function label(value: unknown): string {
  return text(value).trim() || "-";
}

export function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** A count the schema means as a whole non-negative number; anything else is not reported. */
export function count(value: unknown): number | undefined {
  const parsed = num(value);
  return parsed !== undefined && Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

/** The schema bounds these to 0..1, so 5.0 is a broken backend rather than a share. */
function share(value: unknown): number | undefined {
  const parsed = num(value);
  return parsed !== undefined && parsed >= 0 && parsed <= 1 ? parsed : undefined;
}

export function rows(value: unknown): { taken: Record<string, unknown>[]; dropped: number } {
  if (!Array.isArray(value)) return { taken: [], dropped: 0 };
  const usable = Array.from(value).filter(isRecord);
  return {
    taken: usable.slice(0, MAX_ROWS),
    dropped: Math.max(0, usable.length - MAX_ROWS),
  };
}

/**
 * A series is plotted whole or not at all. A hole, a non-number, a length past the bound, or a
 * span too wide to scale onto the ramp all make it unusable, because drawing a shortened chart
 * loses weeks without telling the reader.
 */
export function trendOf(value: unknown): { trend: number[]; unusable: boolean } {
  if (value === undefined || value === null) return { trend: [], unusable: false };
  if (!Array.isArray(value) || value.length > MAX_TREND) return { trend: [], unusable: true };

  const points = Array.from(value, (v) => num(v));
  if (points.some((p) => p === undefined)) return { trend: [], unusable: true };

  const trend = points as number[];
  if (trend.length >= 2) {
    const min = trend.reduce((a, b) => (b < a ? b : a), trend[0]);
    const max = trend.reduce((a, b) => (b > a ? b : a), trend[0]);
    if (!Number.isFinite(max - min)) return { trend: [], unusable: true };
  }
  return { trend, unusable: false };
}

export function reasonOf(value: unknown, local = false): Reason | undefined {
  const name = text(value);
  return (local ? LOCAL_REASONS : REASONS).find((r) => r === name);
}

function repertoireOf(
  section: Record<string, unknown>,
  local: boolean,
): { data: Repertoire; dropped: number } {
  const { taken, dropped } = rows(section.competencies);
  const coverage = isRecord(section.coverage_index) ? section.coverage_index : undefined;
  const compaction = isRecord(section.compaction) ? section.compaction : undefined;

  return {
    dropped,
    data: {
      competencies: taken.map((c) => ({
        name: label(c.name),
        state: text(c.state),
        share: share(c.recurring_share),
      })),
      recurring: count(coverage?.recurring),
      applicable: count(coverage?.applicable),
      sessions: count(section.sessions),
      activeWeeks: count(section.active_weeks),
      artifactBreadth: count(section.artifact_breadth),
      auto: count(compaction?.auto),
      manual: count(compaction?.manual),
      unknownModelSessions: local ? count(section.unknown_model_sessions) : undefined,
    },
  };
}

// A share of no sessions, or of more than there were, is not a count to print.
function reviewPassOf(raw: unknown): ReviewPass | null {
  if (!isRecord(raw)) return null;
  const sessions = count(raw.sessions);
  const reviewed = count(raw.reviewed);
  if (!sessions || reviewed === undefined || reviewed > sessions) return null;
  return { sessions, reviewed };
}

function signalsOf(section: Record<string, unknown>, local: boolean): Signal[] {
  return SIGNALS.flatMap(([key, name]) => {
    const raw = section[key];
    if (!isRecord(raw)) return [];
    const { trend, unusable } = trendOf(raw.trend);
    return [
      {
        label: name,
        unit: text(raw.unit),
        value: num(raw.value),
        teamMedian: num(raw.team_median),
        trend,
        trendUnusable: unusable,
        ...(local &&
          Object.hasOwn(BOUNDS, key) && {
            unlabeled: count(raw.with_unlabeled),
            bound: BOUNDS[key],
          }),
        ...(local &&
          key === "verification_coverage" && { reviewPass: reviewPassOf(raw.review_pass) }),
      },
    ];
  });
}

// In contract order, and only for a signal not also reported: a value and a reason for its absence
// cannot both be true.
function unavailableOf(section: Record<string, unknown>): Unavailable[] {
  const raw = isRecord(section.unavailable) ? section.unavailable : {};
  return SIGNALS.flatMap(([key, name]) =>
    Object.hasOwn(raw, key) && !isRecord(section[key])
      ? [{ label: name, reason: reasonOf(raw[key], true) }]
      : [],
  );
}

/**
 * The split behind the fit rate. All three directions or none: the contract requires them
 * together, and half a split printed as a whole one would show over-provisioning as the only way
 * to miss — which is the reading this signal exists to prevent.
 */
function fitOf(section: Record<string, unknown>, local: boolean): Fit | undefined {
  const raw = section.model_fit;
  if (!isRecord(raw)) return undefined;
  const split = raw.split;
  if (!isRecord(split)) return undefined;

  const fit = count(split.fit);
  const over = count(split.over_provisioned);
  const under = count(split.under_powered);
  if (fit === undefined || over === undefined || under === undefined) return undefined;

  return {
    sessions: count(raw.sessions),
    undecided: local ? count(raw.undecided) : undefined,
    unsized: local ? count(raw.unsized) : undefined,
    fit,
    overProvisioned: over,
    underPowered: under,
  };
}

/**
 * All three readings or none, as with the fit split: a reading left out moves its sessions somewhere
 * the reader cannot see. Shared with the team view, which carries the same block.
 */
export function attributionOf(raw: unknown, local = false): Attribution | undefined {
  if (!isRecord(raw) || !isRecord(raw.split)) return undefined;
  const { split } = raw;
  const context = count(split.context);
  const model = count(split.model);
  const taskDifficulty = count(split.task_difficulty);
  if (context === undefined || model === undefined || taskDifficulty === undefined) {
    return undefined;
  }
  return {
    sessions: count(raw.sessions),
    ...(local && { withUnlabeled: count(raw.with_unlabeled) }),
    context,
    model,
    taskDifficulty,
  };
}

const DAY = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

/** The day the prices were current. Anything but a plain date is dropped, since it is printed. */
function priceDataOf(raw: unknown): Cost["priceData"] {
  if (!isRecord(raw) || typeof raw.as_of !== "string" || !DAY.test(raw.as_of)) return undefined;
  // The pattern alone lets a 31st through in a month that has none.
  if (new Date(`${raw.as_of}T00:00:00Z`).toISOString().slice(0, 10) !== raw.as_of) return undefined;
  return { asOf: raw.as_of, stale: raw.stale === true };
}

function costOf(section: Record<string, unknown>, local: boolean): { data: Cost; dropped: number } {
  const classes = rows(section.sessions_by_recommended_class);
  const savings = rows(section.savings);
  const scopes = rows(section.scope_distribution);
  const cache = isRecord(section.cache) ? section.cache : undefined;

  const supplied = text(section.basis).trim();
  const cacheRows: [string, unknown][] = [
    ["Hit share", cache?.hit_share],
    ["Unreused writes", cache?.unreused_write_share],
    ["Share of cost", cache?.share_of_cost],
  ];

  return {
    dropped: classes.dropped + savings.dropped + scopes.dropped,
    data: {
      unpriced: local ? count(section.unpriced) : undefined,
      priceData: local ? priceDataOf(section.price_data) : undefined,
      basis: supplied || FALLBACK_BASIS,
      basisSupplied: supplied !== "",
      classes: classes.taken.map((c) => ({ label: label(c.class), amount: count(c.sessions) })),
      savings: savings.taken.map((s) => ({
        model: label(s.model),
        usd: num(s.usd),
        sessions: count(s.sessions),
      })),
      effort: count(section.effort_suggestions),
      scopes: scopes.taken.map((s) => ({ label: label(s.scope), amount: count(s.prompts) })),
      // A field the backend sent but got wrong keeps its row and reads "-": dropping it would
      // hide that it was reported at all, which is a different fact from not reporting it.
      cache: cacheRows.flatMap(([name, value]) =>
        value === undefined ? [] : [{ label: name, share: share(value) }],
      ),
    },
  };
}

function bodyOf(
  name: string,
  section: Record<string, unknown>,
  local: boolean,
): { body: Body; dropped: number } {
  // A section that does not say it is on is treated as off: the schema requires `enabled`, and
  // reading a missing one as "on" invents a report out of a malformed response.
  if (section.enabled !== true) {
    return { body: { kind: "unavailable", reason: reasonOf(section.reason, local) }, dropped: 0 };
  }
  if (name === "repertoire") {
    const { data, dropped } = repertoireOf(section, local);
    return { body: { kind: "repertoire", data }, dropped };
  }
  const body: Body = {
    kind: "signals",
    data: signalsOf(section, local),
    fit: fitOf(section, local),
    attribution: attributionOf(section.repair_attribution, local),
  };
  if (local) body.unavailable = unavailableOf(section);
  return { body, dropped: 0 };
}

/**
 * `model_fit.priced` as its own block. A backend's carries `available` rather than the
 * section-level `enabled`, because the section it sits in can be on while pricing is off, and an
 * absent `priced` is a backend that does not price at all rather than one withholding a figure. The
 * local report has no such flag: it adds the block only when it could price, so a present one is
 * available.
 */
function pricedSection(raw: unknown, local: boolean): Section | undefined {
  if (!isRecord(raw) || raw.enabled !== true) return undefined;
  const fit = isRecord(raw.model_fit) ? raw.model_fit : undefined;
  const priced = fit === undefined ? undefined : fit.priced;
  if (!isRecord(priced)) return undefined;

  if (local ? priced.available === false : priced.available !== true) {
    const body: Body = { kind: "unavailable", reason: reasonOf(priced.reason, local) };
    return { label: PRICED_LABEL, body, dropped: 0 };
  }
  const { data, dropped } = costOf(priced, local);
  return { label: PRICED_LABEL, body: { kind: "cost", data }, dropped };
}

const DAY_MS = 86_400_000;

function perDayOf(value: unknown): number[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_TREND) return undefined;
  const byDay = new Map<number, number>();
  for (const r of value) {
    const day = isRecord(r) ? dayOf(r.day) : undefined;
    const output = isRecord(r) ? count(r.output) : undefined;
    if (day === undefined || output === undefined || byDay.has(day)) return undefined;
    byDay.set(day, output);
  }
  return filled(byDay);
}

// A day with no usage between two with usage is 0, so the chart's axis is time. Whole or not at
// all: a shortened or merged series would move days without saying so.
function filled(byDay: Map<number, number>): number[] | undefined {
  if (byDay.size < 2) return undefined;
  const days = [...byDay.keys()];
  const first = Math.min(...days);
  const span = (Math.max(...days) - first) / DAY_MS + 1;
  if (span > MAX_TREND) return undefined;
  return Array.from({ length: span }, (_, i) => byDay.get(first + i * DAY_MS) ?? 0);
}

// Date.parse moves 2026-02-30 to March 2, so the day is read back to be sure it is the one sent.
function dayOf(value: unknown): number | undefined {
  const at = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isFinite(at) && new Date(at).toISOString().slice(0, 10) === value ? at : undefined;
}

function tokensOf(section: Record<string, unknown>): { data: Tokens; dropped: number } {
  const { taken, dropped } = rows(section.by_model);
  const models = taken.map((r) => ({
    label: label(r.model),
    input: count(r.input),
    output: count(r.output),
    cacheRead: count(r.cache_read),
    cacheWrite: count(r.cache_write),
  }));
  return {
    data: {
      sessions: count(section.sessions),
      models,
      perDay: perDayOf(section.per_day),
      subagentShare: share(section.subagent_share),
      cacheShare: share(section.cache_share),
    },
    dropped,
  };
}

function tokensSection(raw: unknown): Section | undefined {
  if (!isRecord(raw)) return undefined;
  if (raw.enabled !== true) {
    return {
      label: TOKENS_LABEL,
      body: { kind: "unavailable", reason: reasonOf(raw.reason, true) },
      dropped: 0,
    };
  }
  const { data, dropped } = tokensOf(raw);
  return { label: TOKENS_LABEL, body: { kind: "tokens", data }, dropped };
}

/**
 * Total over any input: whatever arrives, a `Report` comes back. `local` is the caller's to say,
 * never the payload's, so a backend cannot label its own report as computed on this machine.
 */
export function normalize(payload: unknown, { local = false }: { local?: boolean } = {}): Report {
  const root = isRecord(payload) ? payload : {};
  const map = isRecord(root.sections) ? root.sections : {};
  const days = count(root.days);

  const sections = SECTIONS.flatMap((name) => {
    const section = map[name];
    if (!isRecord(section)) return [];
    const { body, dropped } = bodyOf(name, section, local);
    return [{ label: LABELS[name], body, dropped }];
  });

  const priced = pricedSection(map.judgement_signals, local);
  if (priced !== undefined) sections.push(priced);

  const tokens = local ? tokensSection(map.tokens) : undefined;
  if (tokens !== undefined) sections.push(tokens);

  const recognized =
    SECTIONS.filter((name) => isRecord(map[name])).length + (tokens === undefined ? 0 : 1);

  return {
    local,
    days: days !== undefined && Number.isInteger(days) && days >= 1 ? days : undefined,
    sections,
    unrecognized: Object.keys(map).length - recognized,
  };
}

/**
 * The raw body with control and bidi characters escaped inside string literals, and a carriage return
 * dropped from the whitespace between tokens. `--json` prints the body verbatim, and a C1 control
 * is legal raw inside a JSON string, which would otherwise hand a hostile backend the terminal
 * that the render path denies it. A bare CR between tokens is legal JSON whitespace and draws the
 * text after it over the line already printed, so it is the one inter-token byte not passed
 * through. Neither change is visible to a parser: the value and its key order are identical.
 */
export function escapeControlChars(body: string): string {
  let out = "";
  let inString = false;
  let escaped = false;

  for (const ch of body) {
    if (!inString) {
      if (ch === "\r") continue;
      if (ch === '"') inString = true;
      out += ch;
      continue;
    }
    if (escaped) {
      out += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      out += ch;
      escaped = true;
      continue;
    }
    if (ch === '"') {
      out += ch;
      inString = false;
      continue;
    }
    const code = ch.codePointAt(0) ?? 0;
    const unsafe = code < 0x20 || (code >= 0x7f && code <= 0x9f) || ch.search(BIDI) === 0;
    out += unsafe ? `\\u${code.toString(16).padStart(4, "0")}` : ch;
  }
  return out;
}
