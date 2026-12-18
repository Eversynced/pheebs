import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseInsightsArgs } from "../src/commands/insights.js";
import { findTerm, GLOSSARY, type GlossaryEntry, renderExplain } from "../src/explain.js";

const opts = { width: 80, ascii: false };
const docPath = join(import.meta.dirname, "..", "docs", "ai-proficiency-model.md");
const cliPath = join(import.meta.dirname, "..", "dist", "cli.js");

const plain = (md: string) =>
  md
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\*\*/g, "")
    .replace(/`/g, "")
    .trim();

const SUFFIX = /\s*\(([^)]+)\)$/;

// The doc is the source of truth: every term it defines, read from its own tables and headings.
function docTerms(): GlossaryEntry[] {
  const lines = readFileSync(docPath, "utf8").split("\n");
  const terms: GlossaryEntry[] = [];
  let section = "";
  let competency: string | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith("## ")) {
      section = line.slice(3).trim();
      competency = undefined;
      continue;
    }
    if (section === "Competencies and their practices" && line.startsWith("### ")) {
      competency = line.slice(4).trim();
      let j = i + 1;
      while (lines[j].trim() === "") j++;
      terms.push({ kind: "competency", name: competency, definition: plain(lines[j]) });
      continue;
    }
    const cells = line.match(/^\|(.+)\|(.+)\|$/);
    if (!cells || /^\s*:?-/.test(cells[1])) continue;
    const [name, text] = [plain(cells[1]), plain(cells[2])];
    if (["State", "Reading", "Practice", "Signal"].includes(name)) continue;
    if (section === "States") {
      const kind = ["Unobserved", "Adopted", "Recurring"].includes(name) ? "state" : "reading";
      terms.push({ kind, name, definition: text });
    } else if (competency) {
      const suffix = name.match(SUFFIX);
      terms.push({
        kind: "practice",
        name: name.replace(SUFFIX, ""),
        definition: text,
        competency,
        tags: suffix ? (suffix[1].split(/,\s*/) as GlossaryEntry["tags"]) : [],
      });
    } else if (section === "The signals") {
      terms.push({ kind: "signal", name, definition: text });
    }
  }
  return terms;
}

const normalize = (e: GlossaryEntry) => ({
  ...e,
  tags: e.kind === "practice" ? (e.tags ?? []) : undefined,
});

describe("the glossary matches docs/ai-proficiency-model.md", () => {
  it("has every term the doc defines, and nothing the doc does not", () => {
    const doc = docTerms();
    expect(doc.filter((t) => t.kind === "practice")).toHaveLength(23);
    expect(doc.filter((t) => t.kind === "competency")).toHaveLength(6);
    expect(doc.filter((t) => t.kind === "signal")).toHaveLength(5);
    const byKey = (e: GlossaryEntry) => `${e.kind}:${e.name}`;
    expect(GLOSSARY.map(byKey).sort()).toEqual(doc.map(byKey).sort());
  });

  it("carries each definition, competency and tag word for word", () => {
    const glossary = new Map(GLOSSARY.map((e) => [`${e.kind}:${e.name}`, normalize(e)]));
    for (const term of docTerms()) {
      expect(glossary.get(`${term.kind}:${term.name}`)).toEqual(normalize(term));
    }
  });
});

describe("findTerm", () => {
  it("ignores case, hyphens and the doc's parenthesised suffix", () => {
    const split = findTerm("split-phase delivery");
    expect(split?.name).toBe("Split-phase delivery");
    for (const spelling of [
      "Split phase delivery",
      "SPLIT-PHASE DELIVERY",
      "split-phase delivery (pattern)",
    ]) {
      expect(findTerm(spelling)).toBe(split);
    }
    expect(findTerm("recurring")?.kind).toBe("state");
    expect(findTerm("n/a")?.kind).toBe("reading");
    expect(findTerm("insufficient data")?.kind).toBe("reading");
    expect(findTerm("context management")?.kind).toBe("competency");
    expect(findTerm("model-fit rate")?.kind).toBe("signal");
  });

  it("finds nothing for a term the doc does not define", () => {
    expect(findTerm("tier 3")).toBeUndefined();
    expect(findTerm("")).toBeUndefined();
  });
});

describe("renderExplain", () => {
  it("with no term, lists the states, the readings and the six competencies within the width", () => {
    const result = renderExplain(undefined, opts);
    if (!result.ok) throw new Error(result.error);
    const text = result.lines.join("\n");
    for (const name of [
      "Unobserved",
      "Adopted",
      "Recurring",
      "n/a",
      "Insufficient data",
      "Models",
      "Context management",
      "Orchestration",
    ]) {
      expect(text).toContain(name);
    }
    for (const e of GLOSSARY.filter((g) => ["state", "reading", "competency"].includes(g.kind))) {
      expect(text).toContain(e.name);
    }
    for (const line of result.lines) expect(line.length).toBeLessThanOrEqual(opts.width);
  });

  it("with no term, names every practice and signal, so an unknown term can be looked up", () => {
    const result = renderExplain(undefined, opts);
    if (!result.ok) throw new Error(result.error);
    const text = result.lines.join(" ").replace(/\s+/g, " ");
    for (const e of GLOSSARY) expect(text).toContain(e.name);
  });

  it("with a term, prints its definition and where it sits in the model", () => {
    const result = renderExplain("split phase delivery", { width: 60, ascii: true });
    if (!result.ok) throw new Error(result.error);
    const text = result.lines.join(" ").replace(/\s+/g, " ");
    expect(text).toContain("Split-phase delivery");
    expect(text).toContain("Models");
    expect(text).toContain("pattern");
    expect(text).toContain(findTerm("split-phase delivery")?.definition);
    for (const line of result.lines) expect(line.length).toBeLessThanOrEqual(60);
  });

  it("refuses a term it does not know and says how to list the known ones", () => {
    const result = renderExplain("tier 3", opts);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("tier 3");
    expect(result.error).toContain("pheebs insights --explain");
  });
});

describe("parseInsightsArgs --explain", () => {
  it("takes no term, a term, a multi-word term, or the = form", () => {
    expect(parseInsightsArgs(["--explain"])).toEqual({ ok: true, json: false, explain: {} });
    expect(parseInsightsArgs(["--explain", "recurring"])).toEqual({
      ok: true,
      json: false,
      explain: { term: "recurring" },
    });
    expect(parseInsightsArgs(["--explain", "split-phase", "delivery"])).toEqual({
      ok: true,
      json: false,
      explain: { term: "split-phase delivery" },
    });
    expect(parseInsightsArgs(["--explain=recurring"])).toEqual({
      ok: true,
      json: false,
      explain: { term: "recurring" },
    });
  });

  it("rejects --explain with a report option, since it prints no report", () => {
    for (const args of [
      ["--explain", "--json"],
      ["--explain", "recurring", "--days", "7"],
      ["--team", "--explain"],
      ["--local", "--explain", "recurring"],
    ]) {
      const parsed = parseInsightsArgs(args);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok)
        expect(parsed.error).toMatch(/--explain .*no other option|--explain takes no/);
    }
  });
});

describe("pheebs insights --explain, end to end", () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  // An endpoint and token that point nowhere: if --explain read the backend it would fail.
  function homeWithDeadBackend(): string {
    const dir = mkdtempSync(join(tmpdir(), "pheebs-home-"));
    dirs.push(dir);
    mkdirSync(join(dir, ".pheebs"), { recursive: true });
    writeFileSync(
      join(dir, ".pheebs", "config.json"),
      JSON.stringify({ baseUrl: "http://127.0.0.1:9" }),
    );
    writeFileSync(
      join(dir, ".pheebs", ".token"),
      JSON.stringify({ token: "pheebs_x", id: "tok-1" }),
    );
    return dir;
  }

  const run = (args: string[]) => {
    const home = homeWithDeadBackend();
    return spawnSync(process.execPath, [cliPath, "insights", ...args], {
      env: { ...process.env, HOME: home, USERPROFILE: home, PHEEBS_LOG_PATH: join(home, "logs") },
      encoding: "utf8",
      timeout: 15_000,
    });
  };

  it("prints a definition without asking the backend", () => {
    const result = run(["--explain", "recurring"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(findTerm("recurring")?.definition);
  });

  it("lists the terms when none is given", () => {
    const result = run(["--explain"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Recurring");
    expect(result.stdout).toContain("Orchestration");
  });

  it("exits 1 on an unknown term", () => {
    const result = run(["--explain", "tier", "3"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("tier 3");
  });
});
