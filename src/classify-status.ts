import { classifyMode, localChosen } from "./backend-config.js";
import { alternateAuthSources } from "./classify-local.js";

export function otherAuthWarning(found: string[], chosen: boolean): string | undefined {
  if (found.length === 0) return undefined;
  const [verb, pronoun] = found.length === 1 ? ["is", "it"] : ["are", "them"];
  const names = `${found.slice(0, -1).join(", ")}${found.length > 1 ? " and " : ""}${found.at(-1)}`;
  const route =
    "your own `claude -p` to whatever model provider or gateway your Claude Code is configured to use (on Anthropic, the account stored by `claude /login`), which may not be the account your sessions use";
  return chosen
    ? `pheebs: ${names} ${verb} set, but local classification ignores ${pronoun}. Each prompt and the end of the agent's previous message go through ${route}.`
    : `pheebs: ${names} ${verb} set and you have not chosen local classification, so prompts record unclassified. \`pheebs config set classify local\` sends each prompt and the end of the agent's previous message through ${route}.`;
}

/** What a developer is told about classification outside the hook. */
export function classificationStatus(): { state: string; warning?: string } {
  if (classifyMode() === "off") return { state: "Prompt classification: off" };
  const chosen = localChosen();
  return {
    state: `Prompt classification: local (${chosen ? "set by you" : "default"})`,
    warning: otherAuthWarning(alternateAuthSources(), chosen),
  };
}
