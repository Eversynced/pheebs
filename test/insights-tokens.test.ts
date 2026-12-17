import { describe, expect, it } from "vitest";
import { normalize } from "../src/insights-normalize.js";
import { formatTokens, type RenderOptions, renderInsights } from "../src/insights-render.js";

const WIDE: RenderOptions = { width: 80, ascii: false };
const ASCII: RenderOptions = { width: 80, ascii: true };

const tokens = (fields: Record<string, unknown>) => ({
  days: 30,
  sections: { tokens: { enabled: true, sessions: 37, by_model: [], per_day: [], ...fields } },
});
const draw = (payload: unknown, opts = WIDE, local = true) =>
  renderInsights(normalize(payload, { local }), opts).join("\n");
const bodyOf = (payload: unknown) => normalize(payload, { local: true }).sections[0]?.body;

const FULL_DAYS = [
  { day: "2026-10-12", output: 100 },
  { day: "2026-10-13", output: 400 },
];
const FULL = tokens({
  by_model: [
    {
      model: "claude-opus-5-5",
      input: 1_200_000,
      output: 310_000,
      cache_read: 48_100_000,
      cache_write: 2_000_000,
    },
    { model: "claude-sonnet-5-5", input: 640_000, output: 190_000 },
  ],
  per_day: [
    { day: "2026-10-12", output: 100 },
    { day: "2026-10-13", output: 400 },
    { day: "2026-10-14", output: 700 },
  ],
  subagent_share: 0.18,
  cache_share: 0.94,
});

describe("Tokens section", () => {
  it("prints the counts by model, with - for a count the transcript did not carry", () => {
    const out = draw(FULL);
    expect(out).toContain("Tokens");
    expect(out).toContain("Counted from agent transcripts after each session ends.");
    expect(out).toMatch(/claude-opus-5-5\s+1\.2M\s+310k\s+48\.1M\s+2\.0M/);
    expect(out).toMatch(/claude-sonnet-5-5\s+640k\s+190k\s+-\s+-/);
  });

  it("prints the shares and the sessions counted, and no dollars", () => {
    const out = draw(FULL);
    expect(out).toMatch(/From subagents\s+18% of output tokens/);
    expect(out).toMatch(/Cache\s+94% of input tokens read from cache/);
    expect(out).toMatch(/Sessions counted\s+37/);
    expect(out).not.toContain("$");
  });

  it("leaves out a share the report did not carry rather than printing 0%", () => {
    const out = draw(tokens({ by_model: [{ model: "m", output: 5 }], per_day: [] }));
    expect(out).not.toContain("From subagents");
    expect(out).not.toContain("Cache ");
    expect(out).not.toContain("Output per day");
  });

  it("prints a session count past what a real window reaches as -", () => {
    expect(draw(tokens({ sessions: 1e300 }))).toMatch(/Sessions counted\s+-$/m);
  });

  it("reads a section that does not say it is on as off", () => {
    const out = draw({ days: 30, sections: { tokens: { reason: "no_usage", by_model: [{}] } } });
    expect(out).toContain("Tokens: no token usage");
  });

  it("rounds a token count to the nearest k and steps up to M and B", () => {
    expect(
      [190_600, 999_400, 999_600, 1_250_000, 48_100_000, 2_000_000_000, undefined].map(
        formatTokens,
      ),
    ).toEqual(["191k", "999k", "1.0M", "1.3M", "48.1M", "2.0B", "-"]);
    expect(formatTokens(842)).toBe("842");
    expect(formatTokens(999_960_000_000)).toBe("-");
    expect(formatTokens(999_949_999_999)).toBe("999.9B");
    expect(formatTokens(0)).toBe("0");
  });

  it("draws output per day only with two or more days, and keeps a gap day on the axis", () => {
    expect(draw(FULL)).toMatch(/Output per day\s+▁▄▇/);
    expect(draw(FULL, ASCII)).toMatch(/Output per day\s+\.=#/);
    const gap = tokens({
      per_day: [
        { day: "2026-10-12", output: 100 },
        { day: "2026-10-14", output: 100 },
      ],
    });
    expect(draw(gap)).toMatch(/Output per day\s+▇▁▇$/m);
    expect(draw(tokens({ per_day: [{ day: "2026-10-12", output: 100 }] }))).not.toContain(
      "Output per day",
    );
  });

  it("prints the reason line when the window has no usage", () => {
    const out = draw({ days: 30, sections: { tokens: { enabled: false, reason: "no_usage" } } });
    expect(out).toContain("Tokens: no token usage in the local log yet");
  });

  it("is a local section: a backend's tokens key is not rendered and is counted as unrecognized", () => {
    const report = normalize(FULL, { local: false });
    expect(report.sections).toEqual([]);
    expect(report.unrecognized).toBe(1);
    expect(normalize(FULL, { local: true }).unrecognized).toBe(0);
  });

  it("drops what is not a count or a share, and strips terminal escapes from a model", () => {
    const body = bodyOf(
      tokens({
        by_model: [{ model: `evil\u001b]52;c;x\u0007`, input: -1, output: 1.5, cache_read: "9" }],
        subagent_share: 7,
        cache_share: -1,
        sessions: -3,
      }),
    );
    if (body?.kind !== "tokens") throw new Error("expected tokens");
    expect(body.data.models[0]).toEqual({ label: "evil", input: undefined });
    expect(body.data.subagentShare).toBeUndefined();
    expect(body.data.cacheShare).toBeUndefined();
    expect(body.data.sessions).toBeUndefined();
  });

  it("bounds rows and reports a series it cannot plot as not plotted", () => {
    const many = Array.from({ length: 250 }, (_, i) => ({ model: `m${i}`, output: i }));
    const section = normalize(tokens({ by_model: many }), { local: true }).sections[0];
    expect(section.dropped).toBe(50);
    const wide = tokens({
      per_day: [
        { day: "2020-01-01", output: 1 },
        { day: "2026-10-14", output: 1 },
      ],
    });
    expect(draw(wide)).not.toContain("Output per day");
    const notADay = tokens({
      per_day: [
        { day: "Oct 12, 2026", output: 1 },
        { day: "2026-10-14", output: 1 },
      ],
    });
    expect(draw(notADay)).not.toContain("Output per day");
    const impossible = tokens({
      per_day: [
        { day: "2026-02-30", output: 1 },
        { day: "2026-03-02", output: 1 },
      ],
    });
    expect(draw(impossible)).not.toContain("Output per day");
    const twice = tokens({
      per_day: [
        { day: "2026-10-12", output: 1 },
        { day: "2026-10-12", output: 1 },
        { day: "2026-10-14", output: 1 },
      ],
    });
    expect(draw(twice)).not.toContain("Output per day");
    const tooMany = Array.from({ length: 401 }, (_, i) => ({
      day: new Date(Date.UTC(2025, 0, 1 + i)).toISOString().slice(0, 10),
      output: i,
    }));
    expect(draw(tokens({ per_day: tooMany }))).not.toContain("Output per day");
    expect(draw(tokens({ per_day: [...FULL_DAYS, null] }))).not.toContain("Output per day");
  });
});
