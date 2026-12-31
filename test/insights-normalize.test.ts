import { describe, expect, it } from "vitest";
import { escapeControlChars, normalize } from "../src/insights-normalize.js";

// Built with fromCharCode so the source carries no invisible bytes of its own.
const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
const CSI8 = String.fromCharCode(0x9b);
const OSC8 = String.fromCharCode(0x9d);
const ST8 = String.fromCharCode(0x9c);
const RTL_OVERRIDE = String.fromCharCode(0x202e);
const LINE_SEPARATOR = String.fromCharCode(0x2028);
const LONE_HIGH = String.fromCharCode(0xd800);
const LONE_LOW = String.fromCharCode(0xdfff);
// Matches an orphan of either half, which is what must never survive normalization.
const SURROGATE_ORPHAN = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

// A real hole, built rather than written as a sparse literal: `every` skips holes, so the guard
// has to be tested against one.
function withHole(): unknown[] {
  const sparse: unknown[] = [];
  sparse[2] = 1;
  return sparse;
}

const repertoire = (fields: Record<string, unknown>) => ({
  days: 30,
  sections: { repertoire: { enabled: true, ...fields } },
});

const signal = (fields: Record<string, unknown>) => ({
  days: 30,
  sections: { judgement_signals: { enabled: true, pushback_rate: { unit: "share", ...fields } } },
});

function firstCompetency(payload: unknown) {
  const body = normalize(payload).sections[0]?.body;
  return body?.kind === "repertoire" ? body.data.competencies[0] : undefined;
}

function firstSignal(payload: unknown) {
  const body = normalize(payload).sections[0]?.body;
  return body?.kind === "signals" ? body.data[0] : undefined;
}

// Pricing hangs off `model_fit` rather than standing as its own section, so a payload that used
// to carry a `cost` section carries it here. `enabled` became `available`: the section it sits in
// can be on while pricing is off.
const priced = (block: unknown) => ({
  judgement_signals: { enabled: true, model_fit: { priced: block } },
});

function costOf(payload: unknown) {
  const body = normalize(payload).sections.find((s) => s.body.kind === "cost")?.body;
  return body?.kind === "cost" ? body.data : undefined;
}

describe("normalize — is total", () => {
  const hostile: [string, unknown][] = [
    ["null", null],
    ["a number", 42],
    ["a string", "hello"],
    ["an array", [1, 2, 3]],
    ["a null sections map", { sections: null }],
    ["sections as an array", { sections: [1, 2] }],
    ["a null section", { sections: { repertoire: null } }],
    ["a string section", { sections: { judgement_signals: "nope" } }],
    ["a null signal", signal({ value: null })],
    ["competencies as a string", repertoire({ competencies: "abc" })],
    ["null inside competencies", repertoire({ competencies: [null] })],
    ["a sparse competencies array", repertoire({ competencies: withHole() })],
    ["savings as a string", { sections: priced({ available: true, savings: "x" }) }],
    ["null inside savings", { sections: priced({ available: true, savings: [null] }) }],
    ["an inherited state", repertoire({ competencies: [{ name: "X", state: "constructor" }] })],
    ["an inherited reason", { sections: { repertoire: { enabled: false, reason: "__proto__" } } }],
  ];

  it.each(hostile)("survives %s", (_label, payload) => {
    expect(() => normalize(payload)).not.toThrow();
  });

  it("hands back a report shaped the same way whatever it was given", () => {
    for (const [, payload] of hostile) {
      const report = normalize(payload);
      expect(Array.isArray(report.sections)).toBe(true);
      expect(typeof report.unrecognized).toBe("number");
    }
  });
});

describe("normalize — strings a terminal would execute", () => {
  it("strips 7-bit escape sequences", () => {
    const name = `Models${ESC}]52;c;ZXZpbA==${BEL}${ESC}[8m`;
    expect(
      firstCompetency(repertoire({ competencies: [{ name, state: "recurring" }] }))?.name,
    ).toBe("Models");
  });

  // The 8-bit forms carry no ESC byte at all, so a filter that only looks for ESC misses them.
  it("strips 8-bit control introducers", () => {
    const name = `Models${OSC8}52;c;x${ST8}${CSI8}2K`;
    const cleaned = firstCompetency(repertoire({ competencies: [{ name, state: "x" }] }))?.name;
    expect(cleaned).not.toContain(OSC8);
    expect(cleaned).not.toContain(CSI8);
    expect(cleaned).not.toContain(ST8);
  });

  it("strips bidi overrides and line separators, which redraw a label as other text", () => {
    const name = `safe${RTL_OVERRIDE}EVIL${LINE_SEPARATOR}next`;
    const cleaned = firstCompetency(repertoire({ competencies: [{ name, state: "x" }] }))?.name;
    expect(cleaned).not.toContain(RTL_OVERRIDE);
    expect(cleaned).not.toContain(LINE_SEPARATOR);
  });

  // `string-width` measures an orphaned surrogate as nothing while a terminal draws a replacement
  // glyph for it, so a row of them would be drawn far wider than the column it was measured into.
  it("strips a surrogate with no partner, which is measured as nothing but drawn as a glyph", () => {
    // Kept apart on purpose: adjacent, the two halves would be a valid pair and real text.
    const name = `Models${LONE_HIGH}mid${LONE_LOW}ok`;
    const cleaned = firstCompetency(repertoire({ competencies: [{ name, state: "x" }] }))?.name;
    expect(cleaned).toBe("Modelsmidok");
  });

  it("keeps a pair whole, including one that straddles the length bound", () => {
    const name = `${"a".repeat(199)}${"\u{1FAE0}".repeat(4)}`;
    const cleaned = firstCompetency(repertoire({ competencies: [{ name, state: "x" }] }))?.name;
    expect(cleaned).toBe(`${"a".repeat(199)}\u{1FAE0}`);
    expect([...(cleaned ?? "")].every((ch) => ch.codePointAt(0) !== undefined)).toBe(true);
    expect(cleaned).not.toMatch(SURROGATE_ORPHAN);
  });

  it("leaves ordinary text, including joiners that are real content", () => {
    const name = "Context management ‍ ok";
    expect(firstCompetency(repertoire({ competencies: [{ name, state: "x" }] }))?.name).toContain(
      "‍",
    );
  });
});

describe("normalize — bounds", () => {
  it("caps rows and says how many it dropped", () => {
    const competencies = Array.from({ length: 5_000 }, (_, i) => ({ name: `c${i}`, state: "x" }));
    const section = normalize(repertoire({ competencies })).sections[0];
    const body = section.body;
    expect(body.kind).toBe("repertoire");
    if (body.kind === "repertoire") expect(body.data.competencies.length).toBe(200);
    expect(section.dropped).toBe(4_800);
  });

  it("caps a single string, so one field cannot fill a terminal", () => {
    const name = "x".repeat(100_000);
    expect(firstCompetency(repertoire({ competencies: [{ name, state: "x" }] }))?.name.length).toBe(
      200,
    );
  });

  it("refuses a trend longer than a year of weeks rather than drawing it", () => {
    const trend = Array.from({ length: 5_000 }, () => 0.5);
    expect(firstSignal(signal({ trend }))?.trendUnusable).toBe(true);
  });
});

describe("normalize — a trend is plotted whole or not at all", () => {
  it("treats an absent trend as absent, not as broken", () => {
    for (const trend of [undefined, null]) {
      const s = firstSignal(signal({ trend }));
      expect(s?.trend).toEqual([]);
      expect(s?.trendUnusable).toBe(false);
    }
  });

  it("marks a non-array, a hole, and a non-number as unusable", () => {
    for (const trend of [5, "abc", [0.1, null, 0.3], [0.1, "x"], withHole()]) {
      expect(firstSignal(signal({ trend }))?.trendUnusable).toBe(true);
    }
  });

  // A span past Number.MAX_VALUE cannot be scaled onto the ramp, and a partial chart would lose
  // weeks while the endpoints still claimed the whole series.
  it("marks a span too wide to scale as unusable", () => {
    const trend = [-1.7e308, 0, 1.7e308];
    expect(firstSignal(signal({ trend }))?.trendUnusable).toBe(true);
  });

  it("keeps a usable series intact", () => {
    expect(firstSignal(signal({ trend: [0.1, 0.2, 0.3] }))?.trend).toEqual([0.1, 0.2, 0.3]);
  });
});

describe("normalize — numbers the schema bounds", () => {
  it("drops a share outside 0..1", () => {
    for (const recurring_share of [5, -1, Number.NaN, "0.5", null]) {
      expect(
        firstCompetency(repertoire({ competencies: [{ name: "X", state: "x", recurring_share }] }))
          ?.share,
      ).toBeUndefined();
    }
    expect(
      firstCompetency(
        repertoire({ competencies: [{ name: "X", state: "x", recurring_share: 0.5 }] }),
      )?.share,
    ).toBe(0.5);
  });

  it("drops a negative count", () => {
    const body = normalize(repertoire({ sessions: -4, artifact_breadth: -9 })).sections[0].body;
    if (body.kind === "repertoire") {
      expect(body.data.sessions).toBeUndefined();
      expect(body.data.artifactBreadth).toBeUndefined();
    }
  });

  // Every field these carry is `integer` in openapi.yaml, and a fraction reaching the report
  // renders as a fact ("Sessions: 12.5") and draws a gauge against a denominator no one can have.
  it("drops a fractional count", () => {
    const body = normalize(
      repertoire({
        sessions: 12.5,
        active_weeks: 3.7,
        coverage_index: { recurring: 3.5, applicable: 10.5 },
      }),
    ).sections[0].body;
    expect(body.kind).toBe("repertoire");
    if (body.kind === "repertoire") {
      expect(body.data.sessions).toBeUndefined();
      expect(body.data.activeWeeks).toBeUndefined();
      expect(body.data.recurring).toBeUndefined();
      expect(body.data.applicable).toBeUndefined();
    }
  });

  it("reports a window only when it is a whole positive number of days", () => {
    expect(normalize({ days: 30, sections: {} }).days).toBe(30);
    for (const days of [0, -5, 1.5, "abc", null, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(normalize({ days, sections: {} }).days).toBeUndefined();
    }
  });
});

describe("normalize — the cost basis", () => {
  const withBasis = (basis: unknown) => ({
    days: 30,
    sections: priced({ available: true, basis, savings: [{ model: "m", usd: 1, sessions: 1 }] }),
  });

  it("keeps a real basis", () => {
    const cost = costOf(withBasis("API list-price equivalent"));
    expect(cost?.basis).toBe("API list-price equivalent");
    expect(cost?.basisSupplied).toBe(true);
  });

  // A blank basis must not defeat the fallback: a bare figure reads as money already saved.
  it("falls back for one that is absent, blank, or nothing but escapes", () => {
    for (const basis of [undefined, "", "   \t ", `${ESC}[31m${ESC}[0m`, 42, null]) {
      const cost = costOf(withBasis(basis));
      expect(cost?.basisSupplied).toBe(false);
      expect(cost?.basis).toContain("not money already saved");
    }
  });
});

describe("normalize — what the map contained", () => {
  it("counts sections this version does not render", () => {
    const report = normalize({ sections: { velocity: { enabled: true }, throughput: {} } });
    expect(report.sections).toHaveLength(0);
    expect(report.unrecognized).toBe(2);
  });

  it("does not count the ones it does render", () => {
    const report = normalize({ sections: { repertoire: { enabled: true }, velocity: {} } });
    expect(report.sections).toHaveLength(1);
    expect(report.unrecognized).toBe(1);
  });

  it("treats a section that never says it is on as off", () => {
    const body = normalize({ sections: { repertoire: { reason: "no_consent" } } }).sections[0].body;
    expect(body.kind).toBe("unavailable");
    if (body.kind === "unavailable") expect(body.reason).toBe("no_consent");
  });

  it("resolves only the reasons the contract defines", () => {
    for (const reason of ["__proto__", "constructor", "", "moon_phase", 42]) {
      const body = normalize({ sections: { repertoire: { enabled: false, reason } } }).sections[0]
        .body;
      if (body.kind === "unavailable") expect(body.reason).toBeUndefined();
    }
  });
});

describe("normalize — pricing hangs off model_fit", () => {
  it("reads it from inside judgement_signals rather than a section of its own", () => {
    const payload = { sections: priced({ available: true, effort_suggestions: 6 }) };
    expect(normalize(payload).sections.map((s) => s.label)).toEqual(["Judgement signals", "Cost"]);
    expect(costOf(payload)?.effort).toBe(6);
  });

  it("shows no block at all when the backend prices nothing and says nothing", () => {
    const report = normalize({
      sections: { judgement_signals: { enabled: true, model_fit: { value: 0.35, unit: "share" } } },
    });
    expect(report.sections.map((s) => s.label)).toEqual(["Judgement signals"]);
  });

  it("carries its own availability, so the section can be on while pricing is off", () => {
    const body = normalize({ sections: priced({ available: false, reason: "not_implemented" }) })
      .sections[1].body;
    expect(body.kind).toBe("unavailable");
    if (body.kind === "unavailable") expect(body.reason).toBe("not_implemented");
  });

  it("stays behind the section gate, whatever model_fit carries", () => {
    const report = normalize({
      sections: {
        judgement_signals: {
          enabled: false,
          reason: "no_consent",
          model_fit: { priced: { available: true, effort_suggestions: 6 } },
        },
      },
    });
    expect(report.sections.map((s) => s.label)).toEqual(["Judgement signals"]);
  });

  // The key is gone from the contract, so a backend still serving it is one this client does not
  // render — which is the open-map rule doing its job rather than a failure.
  it("counts a backend still sending the old cost section as one it does not render", () => {
    const report = normalize({ sections: { cost: { enabled: true, effort_suggestions: 6 } } });
    expect(report.sections).toHaveLength(0);
    expect(report.unrecognized).toBe(1);
  });
});

describe("escapeControlChars", () => {
  // Legal JSON whitespace, and a terminal draws whatever follows it over the line already there.
  it("drops a carriage return from the whitespace between tokens", () => {
    const body = `{"sections":{}${String.fromCharCode(13)}   ,"spoofed":0}`;
    const escaped = escapeControlChars(body);
    expect(escaped).not.toContain(String.fromCharCode(13));
    expect(JSON.parse(escaped)).toEqual(JSON.parse(body));
  });

  const parses = (body: string) => JSON.stringify(JSON.parse(body));

  it("escapes a control character inside a string", () => {
    const body = `{"a":"x${OSC8}52;c;y${ST8}"}`;
    const out = escapeControlChars(body);
    expect(out).not.toContain(OSC8);
    expect(out).toContain("\\u009d");
    expect(parses(out)).toBe(parses(body));
  });

  it("escapes the bidi characters a terminal would reorder the line by", () => {
    const body = `{"a":"x${RTL_OVERRIDE}y${LINE_SEPARATOR}z"}`;
    const out = escapeControlChars(body);
    expect(out).toBe('{"a":"x\\u202ey\\u2028z"}');
    expect(parses(out)).toBe(parses(body));
  });

  it("leaves whitespace between tokens alone, which JSON needs", () => {
    const body = '{\n  "a": 1,\n\t"b": 2\n}';
    expect(escapeControlChars(body)).toBe(body);
  });

  it("does not touch an already-escaped sequence", () => {
    const body = '{"a":"line\\u001b end\\\\"}';
    expect(escapeControlChars(body)).toBe(body);
  });

  it("keeps key order and every other byte", () => {
    const body = '{"z":1,"a":{"m":[1,2,3]},"k":"v"}';
    expect(escapeControlChars(body)).toBe(body);
  });

  it("handles a quote escaped inside a string without losing track of the string", () => {
    const body = `{"a":"he said \\"hi\\"","b":"x${CSI8}y"}`;
    const out = escapeControlChars(body);
    expect(out).toContain("\\u009b");
    expect(parses(out)).toBe(parses(body));
  });
});

describe("normalize — the model-fit split", () => {
  const withSplit = (model_fit: Record<string, unknown>) =>
    normalize({ days: 30, sections: { judgement_signals: { enabled: true, model_fit } } });

  const fitOf = (payload: ReturnType<typeof normalize>) => {
    const body = payload.sections[0]?.body;
    return body?.kind === "signals" ? body.fit : undefined;
  };

  it("carries all three directions and the denominator", () => {
    const fit = fitOf(
      withSplit({
        value: 0.62,
        unit: "share",
        sessions: 66,
        split: { fit: 41, over_provisioned: 19, under_powered: 6 },
      }),
    );
    expect(fit).toEqual({ sessions: 66, fit: 41, overProvisioned: 19, underPowered: 6 });
  });

  it("drops a split missing a direction rather than printing half of one", () => {
    // Half a split rendered as a whole one would show over-provisioning as the only way to miss,
    // which is the reading the both-directions rule exists to prevent.
    expect(fitOf(withSplit({ split: { fit: 41, over_provisioned: 19 } }))).toBeUndefined();
    expect(fitOf(withSplit({ split: { over_provisioned: 19, under_powered: 6 } }))).toBeUndefined();
  });

  it("drops a split whose directions are not whole counts", () => {
    // The all-three-or-none rule rests on these being rejected, not merely on the keys existing.
    for (const bad of [{ fit: "41" }, { fit: -1 }, { fit: 4.5 }, { fit: null }, { fit: true }]) {
      const split = { over_provisioned: 19, under_powered: 6, ...bad };
      expect(fitOf(withSplit({ split }))).toBeUndefined();
    }
  });

  it("keeps the split when the denominator is absent", () => {
    const fit = fitOf(withSplit({ split: { fit: 1, over_provisioned: 0, under_powered: 0 } }));
    expect(fit?.sessions).toBeUndefined();
    expect(fit?.fit).toBe(1);
  });

  it("lists the fit rate among the signals", () => {
    const report = normalize({
      days: 30,
      sections: {
        judgement_signals: {
          enabled: true,
          model_fit: { value: 0.62, unit: "share", team_median: 0.55 },
        },
      },
    });
    const body = report.sections[0]?.body;
    const labels = body?.kind === "signals" ? body.data.map((s) => s.label) : [];
    expect(labels).toContain("Model-fit rate");
  });
});

describe("normalize: a report built from the local log", () => {
  const local = {
    local: true,
    sections: { judgement_signals: { reason: "needs_classifier_gate" } },
  };

  it("is local only when the caller says so, never because the payload claims it", () => {
    expect(normalize(local).local).toBe(false);
    expect(normalize(local, { local: true }).local).toBe(true);
  });

  // Read from a backend it would be false: a backend has its own classifier, not this machine's.
  it("reads the classifier-gate reason from the local report only", () => {
    const reasonIn = (report: ReturnType<typeof normalize>) => {
      const body = report.sections[0].body;
      return body.kind === "unavailable" ? body.reason : "available";
    };
    expect(reasonIn(normalize(local))).toBeUndefined();
    expect(reasonIn(normalize(local, { local: true }))).toBe("needs_classifier_gate");
  });

  it("reads no_usage from the local report only, and no longer reads needs_backend at all", () => {
    const reasonOf = (reason: string, isLocal: boolean) => {
      const body = normalize({ sections: { judgement_signals: { reason } } }, { local: isLocal })
        .sections[0].body;
      return body.kind === "unavailable" ? body.reason : "available";
    };
    expect(reasonOf("no_usage", true)).toBe("no_usage");
    expect(reasonOf("no_usage", false)).toBeUndefined();
    expect(reasonOf("needs_backend", true)).toBeUndefined();
  });
});

describe("normalize: signals the local report names as missing", () => {
  const section = {
    enabled: true,
    verification_coverage: { value: 0.5, unit: "share" },
    unavailable: {
      verification_coverage: "needs_classifier_gate",
      model_fit: "no_usage",
      pushback_rate: "needs_classifier_gate",
    },
  };
  const unavailable = (local: boolean) => {
    const body = normalize({ sections: { judgement_signals: section } }, { local }).sections[0]
      .body;
    return body.kind === "signals" ? body.unavailable : "not signals";
  };

  it("reads them in contract order, and never beside a value for the same signal", () => {
    expect(unavailable(true)).toEqual([
      { label: "Pushback rate", reason: "needs_classifier_gate" },
      { label: "Model-fit rate", reason: "no_usage" },
    ]);
  });

  it("takes none from a backend, which reports a missing signal by omitting it", () => {
    expect(unavailable(false)).toBeUndefined();
  });
});

describe("normalize: repair attribution", () => {
  const withBlock = (repair_attribution: unknown) =>
    normalize({ days: 30, sections: { judgement_signals: { enabled: true, repair_attribution } } });

  const attributionOf = (payload: ReturnType<typeof normalize>) => {
    const body = payload.sections[0]?.body;
    return body?.kind === "signals" ? body.attribution : undefined;
  };

  const split = { context: 2, model: 1, task_difficulty: 1 };

  it("carries all three readings and the denominator they may fall short of", () => {
    expect(attributionOf(withBlock({ sessions: 7, split }))).toEqual({
      sessions: 7,
      context: 2,
      model: 1,
      taskDifficulty: 1,
    });
  });

  it("drops a split missing a reading rather than moving its sessions out of sight", () => {
    const { task_difficulty: _, ...partial } = split;
    expect(attributionOf(withBlock({ sessions: 7, split: partial }))).toBeUndefined();
  });

  it("drops a split whose readings are not whole counts", () => {
    for (const bad of [{ model: "1" }, { model: -1 }, { model: 1.5 }, { model: null }]) {
      expect(
        attributionOf(withBlock({ sessions: 7, split: { ...split, ...bad } })),
      ).toBeUndefined();
    }
  });

  it("is absent when the backend sends no block", () => {
    expect(attributionOf(withBlock(undefined))).toBeUndefined();
  });
});

describe("normalize: the priced block of a local report", () => {
  const priced = {
    basis: "API list-price equivalent, estimated upper bound",
    savings: [{ model: "claude-sonnet-5-5", usd: 3, sessions: 2 }],
    unpriced: 1,
    price_data: { as_of: "2026-12-04", stale: false },
  };
  const fitBlock = (p: unknown) => ({
    enabled: true,
    model_fit: {
      value: 0.5,
      unit: "share",
      sessions: 4,
      split: { fit: 2, over_provisioned: 1, under_powered: 1 },
      undecided: 3,
      priced: p,
    },
  });
  const costOf = (judgement_signals: unknown, isLocal: boolean) => {
    const report = normalize({ sections: { judgement_signals } }, { local: isLocal });
    const body = report.sections.find((s) => s.body.kind === "cost")?.body;
    return body?.kind === "cost" ? body.data : undefined;
  };

  it("reads a present block as available when the report is local, which has no flag for it", () => {
    expect(costOf(fitBlock(priced), true)?.savings).toEqual([
      { model: "claude-sonnet-5-5", usd: 3, sessions: 2 },
    ]);
  });

  it("still needs a backend's block to say it is available", () => {
    expect(costOf(fitBlock(priced), false)).toBeUndefined();
    expect(costOf(fitBlock({ ...priced, available: true }), false)).toBeDefined();
    expect(costOf(fitBlock({ ...priced, available: false }), true)).toBeUndefined();
  });

  it("keeps the local reason of a block that says it is unavailable, and not a backend's", () => {
    const block = { available: false, reason: "no_usage" };
    const reasonOf = (isLocal: boolean) => {
      const report = normalize(
        { sections: { judgement_signals: fitBlock(block) } },
        { local: isLocal },
      );
      const body = report.sections[1]?.body;
      return body?.kind === "unavailable" ? body.reason : "no block";
    };
    expect(reasonOf(true)).toBe("no_usage");
    expect(reasonOf(false)).toBeUndefined();
  });

  it("carries the count of sessions it could not price and the price data's date", () => {
    const data = costOf(fitBlock(priced), true);
    expect(data?.unpriced).toBe(1);
    expect(data?.priceData).toEqual({ asOf: "2026-12-04", stale: false });
  });

  it("leaves the date out when it is not a day, and calls a price stale only when told so", () => {
    for (const as_of of [
      "yesterday",
      "2026-13-40x",
      20261204,
      "2026-12-04\u001b[31m",
      "2026-02-31",
    ]) {
      const data = costOf(fitBlock({ ...priced, price_data: { as_of, stale: false } }), true);
      expect(data?.priceData).toBeUndefined();
    }
    for (const stale of ["true", 1, undefined]) {
      const data = costOf(
        fitBlock({ ...priced, price_data: { as_of: "2026-12-04", stale } }),
        true,
      );
      expect(data?.priceData?.stale).toBe(false);
    }
    const data = costOf(
      fitBlock({ ...priced, price_data: { as_of: "2026-12-04", stale: true } }),
      true,
    );
    expect(data?.priceData?.stale).toBe(true);
  });

  it("reads none of the local-only fields from a backend's block", () => {
    const block = { ...priced, available: true };
    const data = costOf(fitBlock(block), false);
    expect(data?.unpriced).toBeUndefined();
    expect(data?.priceData).toBeUndefined();
    const body = normalize({ sections: { judgement_signals: fitBlock(block) } }).sections[0].body;
    expect(body.kind === "signals" ? body.fit : "not signals").toMatchObject({ fit: 2 });
    expect(body.kind === "signals" ? body.fit?.undecided : "not signals").toBeUndefined();
  });

  it("omits the unpriced count when it is not a count, rather than showing zero", () => {
    expect(costOf(fitBlock({ ...priced, unpriced: "many" }), true)?.unpriced).toBeUndefined();
    expect(costOf(fitBlock({ ...priced, unpriced: -1 }), true)?.unpriced).toBeUndefined();
  });

  it("carries the fit's undecided count beside its split", () => {
    const body = normalize({ sections: { judgement_signals: fitBlock(priced) } }, { local: true })
      .sections[0].body;
    expect(body.kind === "signals" ? body.fit?.undecided : "not signals").toBe(3);
    const bad = fitBlock(priced);
    bad.model_fit.undecided = -2 as never;
    const none = normalize({ sections: { judgement_signals: bad } }, { local: true }).sections[0]
      .body;
    expect(none.kind === "signals" ? none.fit?.undecided : "not signals").toBeUndefined();
  });

  it("carries the fit's unsized count, dropping an invalid one and any from a backend", () => {
    const block = fitBlock(priced);
    block.model_fit.unsized = 2 as never;
    const read = (b: object, local = true) =>
      normalize({ sections: { judgement_signals: b } }, { local }).sections[0].body;
    const local = read(block);
    expect(local.kind === "signals" ? local.fit?.unsized : "not signals").toBe(2);
    block.model_fit.unsized = -1 as never;
    const bad = read(block);
    expect(bad.kind === "signals" ? bad.fit?.unsized : "not signals").toBeUndefined();
    block.model_fit.unsized = 2 as never;
    const backend = read(block, false);
    expect(backend.kind === "signals" ? backend.fit?.unsized : "not signals").toBeUndefined();
  });
});

describe("normalize: review pass under verification coverage", () => {
  const reviewPassOf = (review_pass: unknown, local = true) => {
    const verification_coverage = { value: 0.5, unit: "share", review_pass };
    const body = normalize(
      { sections: { judgement_signals: { enabled: true, verification_coverage } } },
      { local },
    ).sections[0].body;
    return body.kind === "signals" ? body.data[0].reviewPass : "not signals";
  };

  it("carries both counts, a zero of reviewed sessions included", () => {
    expect(reviewPassOf({ sessions: 3, reviewed: 0 })).toEqual({ sessions: 3, reviewed: 0 });
  });

  it("reads an absent or impossible pair as not measured, never as a zero", () => {
    for (const bad of [
      undefined,
      { sessions: 0, reviewed: 0 },
      { sessions: 2, reviewed: 3 },
      { sessions: 2 },
      { sessions: 1.5, reviewed: 1 },
    ]) {
      expect(reviewPassOf(bad)).toBeNull();
    }
  });

  it("takes none from a backend, whose contract has no such field", () => {
    expect(reviewPassOf({ sessions: 3, reviewed: 1 }, false)).toBeUndefined();
  });
});
