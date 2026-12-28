import { REVIEWER_AGENT_TYPES } from "./hooks/role.js";
import { type RenderOptions, wrap } from "./insights-render.js";

export type GlossaryKind = "state" | "reading" | "competency" | "practice" | "signal";

export type PracticeTag = "anchor" | "anchor where applicable" | "pattern" | "team stat";

/**
 * One term from docs/ai-proficiency-model.md. `name` is the doc's name without the parenthesised
 * suffix, and `definition` is the doc's text with markdown removed (no `**`, no backticks, a link
 * reduced to its label), so the doc and the CLI can be compared word for word.
 */
export interface GlossaryEntry {
  kind: GlossaryKind;
  name: string;
  definition: string;
  /** Practices only: the competency heading the practice sits under. */
  competency?: string;
  /** Practices only: the parenthesised suffixes in the doc, in order. */
  tags?: readonly PracticeTag[];
}

// Copied rather than read, because the npm package does not ship docs/.
export const GLOSSARY: readonly GlossaryEntry[] = [
  {
    kind: "state",
    name: "Unobserved",
    definition: "Detector never fired in the window.",
  },
  {
    kind: "state",
    name: "Adopted",
    definition: "Detector fired at least once in the window.",
  },
  {
    kind: "state",
    name: "Recurring",
    definition: "Detector fired in at least 3 of the last 4 active weeks.",
  },
  {
    kind: "reading",
    name: "n/a",
    definition:
      "The harness cannot do the thing, or cannot report it. We will not measure this here. The practice leaves the engineer's coverage denominator.",
  },
  {
    kind: "reading",
    name: "Insufficient data",
    definition:
      "We cannot yet judge the practice for this engineer. It leaves the coverage denominator until we can.",
  },
  {
    kind: "competency",
    name: "Models",
    definition:
      "Which AI models are run for a task: the models, effort settings, and autonomy modes (plan mode, permission settings) in play.",
  },
  {
    kind: "practice",
    name: "Multi-model use",
    definition: "2+ distinct models in the window",
    competency: "Models",
    tags: ["anchor"],
  },
  {
    kind: "practice",
    name: "Effort variation",
    definition: "2+ distinct effort settings in the window",
    competency: "Models",
  },
  {
    kind: "practice",
    name: "Plan-mode use",
    definition: "Plan-mode segments in sessions",
    competency: "Models",
  },
  {
    kind: "practice",
    name: "Autonomy variation",
    definition: "2+ distinct permission modes in the window",
    competency: "Models",
  },
  {
    kind: "practice",
    name: "Split-phase delivery",
    definition:
      "A plan segment on one model or effort, then an execution segment, or a subagent it starts, on another, same session",
    competency: "Models",
    tags: ["pattern"],
  },
  {
    kind: "competency",
    name: "Artifacts",
    definition:
      "The reusable AI-config files that shape how the agent works: skills (SKILL.md), sub-agent definitions, slash commands, CLAUDE.md/AGENTS.md, rules files, saved prompt templates.",
  },
  {
    kind: "practice",
    name: "Artifact invocation",
    definition: "A skill or slash command was invoked",
    competency: "Artifacts",
    tags: ["anchor"],
  },
  {
    kind: "practice",
    name: "Context file in repo",
    definition: "A CLAUDE.md, AGENTS.md, or rules file exists in the repo and gets loaded",
    competency: "Artifacts",
  },
  {
    kind: "practice",
    name: "Artifact breadth",
    definition: "Distinct skills and commands invoked",
    competency: "Artifacts",
  },
  {
    kind: "competency",
    name: "MCP",
    definition:
      "Model Context Protocol servers that give the agent live access to external systems (tickets, databases, browsers, designs, documentation).",
  },
  {
    kind: "practice",
    name: "MCP tool use",
    definition: "Tool calls to an MCP server",
    competency: "MCP",
    tags: ["anchor"],
  },
  {
    kind: "practice",
    name: "Server breadth",
    definition: "2+ distinct MCP servers in use",
    competency: "MCP",
  },
  {
    kind: "competency",
    name: "Evals",
    definition:
      "The verification machinery wired into the agent loop: test runs, typecheck, lint, build, second-pass review agents, eval harnesses.",
  },
  {
    kind: "practice",
    name: "In-loop verification",
    definition: "The agent loop runs tests, typecheck, lint, or build, with pass and fail outcomes",
    competency: "Evals",
    tags: ["anchor"],
  },
  {
    kind: "practice",
    name: "Review pass",
    definition: `A review sub-agent runs over the work. Only a recognized reviewer (${REVIEWER_AGENT_TYPES.join(", ")}) is counted`,
    competency: "Evals",
  },
  {
    kind: "practice",
    name: "Eval harness present",
    definition: "An eval harness exists in the repo",
    competency: "Evals",
  },
  {
    kind: "practice",
    name: "Fix loop",
    definition: "A failing test run, an edit, then a passing test run in one session",
    competency: "Evals",
    tags: ["pattern"],
  },
  {
    kind: "practice",
    name: "Test-gated ship",
    definition: "A test run shortly before a commit, push, or PR in the same session",
    competency: "Evals",
    tags: ["pattern"],
  },
  {
    kind: "competency",
    name: "Context management",
    definition:
      "The context-window features in use: compaction, and the save, resume, and clear lifecycle.",
  },
  {
    kind: "practice",
    name: "Manual compaction",
    definition: "The engineer compacts the context window by hand",
    competency: "Context management",
    tags: ["anchor where applicable"],
  },
  {
    kind: "practice",
    name: "Resume and clear lifecycle",
    definition: "Sessions started via resume or clear",
    competency: "Context management",
    tags: ["anchor where applicable"],
  },
  {
    kind: "practice",
    name: "Compaction split",
    definition: "The auto vs manual compaction ratio",
    competency: "Context management",
    tags: ["team stat"],
  },
  {
    kind: "competency",
    name: "Orchestration",
    definition:
      "Coordinating more than one agent or session: sub-agents for parallel or isolated work, git worktrees, multi-stage pipelines, hooks and plugins that extend the loop.",
  },
  {
    kind: "practice",
    name: "Sub-agent use",
    definition: "A sub-agent was spawned",
    competency: "Orchestration",
    tags: ["anchor"],
  },
  {
    kind: "practice",
    name: "Parallel execution",
    definition: "Background tasks or parallel workers in use",
    competency: "Orchestration",
  },
  {
    kind: "practice",
    name: "Agent breadth",
    definition: "2+ distinct custom agent types in use",
    competency: "Orchestration",
  },
  {
    kind: "practice",
    name: "Hooks configured",
    definition: "Lifecycle hooks configured beyond the Pheebs defaults",
    competency: "Orchestration",
  },
  {
    kind: "practice",
    name: "Plugin enabled",
    definition: "A plugin is enabled",
    competency: "Orchestration",
  },
  {
    kind: "signal",
    name: "Verification coverage",
    definition: `The share of AI edits followed by a verification action: a test run, typecheck, lint, or build, or a verification-intent prompt that checks work against a reference (tests, but also a PRD, a spec, acceptance criteria). The local report counts review passes beside it, as sessions with an AI edit, from pheebs 0.8.0 or later, where a recognized reviewer (${REVIEWER_AGENT_TYPES.join(", ")}) ran after an edit. Other reviewers are not counted, and a review is not part of the share.`,
  },
  {
    kind: "signal",
    name: "Pushback rate",
    definition:
      "How often the engineer challenges or questions AI output rather than accepting it. Questioning collapses precisely when output looks polished, so a session that produced a lot of code and drew no pushback is the risk pattern.",
  },
  {
    kind: "signal",
    name: "Refinement-to-repair ratio",
    definition:
      "Whether follow-up prompts refine intent (healthy iteration) or repair breakage (rework).",
  },
  {
    kind: "signal",
    name: "Wholesale-accept rate",
    definition:
      "Sessions with no pushback, no repair, and no verification, which ended in approval or silence, weighted by lines changed: a one-line rename barely registers and a session that wrote hundreds of lines counts in proportion. The red flag is polished output plus no questions asked.",
  },
  {
    kind: "signal",
    name: "Model-fit rate",
    definition:
      "The share of complete sessions whose model class matched the scope of the work. Misses count in both directions: an over-provisioned session burns budget silently, and an under-powered one shows up as repair prompts.",
  },
];

const termKey = (term: string) =>
  term
    .toLowerCase()
    .replace(/\([^)]*\)\s*$/, "")
    .replace(/[\s-]+/g, "");

/**
 * Case-insensitive, and hyphens, spaces and a trailing parenthesised suffix are not significant:
 * "split phase delivery", "Split-phase delivery" and "split-phase delivery (pattern)" are one term.
 */
export function findTerm(term: string): GlossaryEntry | undefined {
  const key = termKey(term);
  return GLOSSARY.find((entry) => termKey(entry.name) === key);
}

export type ExplainResult = { ok: true; lines: string[] } | { ok: false; error: string };

const KIND_LABELS: Record<GlossaryKind, string> = {
  state: "State, a claim about the engineer",
  reading: "Reading, a claim about the measurement",
  competency: "Competency",
  practice: "Practice",
  signal: "Judgement signal",
};

function placement(entry: GlossaryEntry): string {
  const label = KIND_LABELS[entry.kind];
  if (!entry.competency) return label;
  return [`${label} in ${entry.competency}`, ...(entry.tags ?? [])].join(", ");
}

/** No term: the states, the two readings and the six competencies. A term: that one definition. */
export function renderExplain(term: string | undefined, opts: RenderOptions): ExplainResult {
  if (term === undefined) return { ok: true, lines: renderOverview(opts) };

  const entry = findTerm(term);
  if (!entry) {
    return {
      ok: false,
      error: `no definition for "${term}". Run \`pheebs insights --explain\` for the list.`,
    };
  }
  return {
    ok: true,
    lines: [
      ...wrap(entry.name, opts.width),
      ...wrap(placement(entry), opts.width),
      "",
      ...wrap(entry.definition, opts.width),
    ],
  };
}

function renderOverview(opts: RenderOptions): string[] {
  const ofKind = (kind: GlossaryKind) => GLOSSARY.filter((entry) => entry.kind === kind);
  const names = (entries: GlossaryEntry[]) => entries.map((entry) => entry.name).join(", ");
  const define = (entry: GlossaryEntry) => [
    ...wrap(entry.name, opts.width, 2),
    ...wrap(entry.definition, opts.width, 4),
  ];

  // The practices and signals are named without their definitions, because an unknown term sends
  // the developer here to find the right one.
  return [
    ...wrap("States, claims about the engineer", opts.width),
    ...ofKind("state").flatMap(define),
    "",
    ...wrap("Readings, claims about the measurement", opts.width),
    ...ofKind("reading").flatMap(define),
    "",
    ...wrap("Competencies", opts.width),
    ...ofKind("competency").flatMap((entry) => [
      ...define(entry),
      ...wrap(
        `Practices: ${names(GLOSSARY.filter((p) => p.competency === entry.name))}`,
        opts.width,
        4,
      ),
    ]),
    "",
    ...wrap("Judgement signals", opts.width),
    ...wrap(names(ofKind("signal")), opts.width, 2),
    "",
    ...wrap("Run `pheebs insights --explain <term>` for one definition.", opts.width),
  ];
}
