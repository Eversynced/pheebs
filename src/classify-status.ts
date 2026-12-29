import { classifyMode, localChosen } from "./backend-config.js";
import { alternateAuthSources } from "./classify-local.js";
import { rememberedShellAuth, rememberShellAuth } from "./shell-auth.js";

export function otherAuthWarning(
  found: string[],
  chosen: boolean,
  seen: string[] = [],
): string | undefined {
  if (found.length === 0) return undefined;
  const [verb, pronoun] = found.length === 1 ? ["is", "it"] : ["are", "them"];
  const names = `${found.slice(0, -1).join(", ")}${found.length > 1 ? " and " : ""}${found.at(-1)}`;
  const route =
    "your own `claude -p` to whatever model provider or gateway your Claude Code is configured to use (on Anthropic, the account stored by `claude /login`), which may not be the account your sessions use";
  // A recorded name may be gone from this shell, so it is not said to be set.
  const what = `${names} ${seen.length > 0 ? `${found.length === 1 ? "was" : "were"} seen` : `${verb} set`}`;
  if (chosen) {
    return `pheebs: ${what}, but local classification ignores ${pronoun}. Each prompt and the end of the agent's previous message go through ${route}.`;
  }
  const reason = seen.length > 0 ? `classification is off because ${what}` : what;
  return `pheebs: ${reason} and you have not chosen local classification, so prompts record unclassified. \`pheebs config set classify local\` sends each prompt and the end of the agent's previous message through ${route}.`;
}

/**
 * What a developer is told about classification outside the hook. Also the moment their shell is
 * looked at on the hook's behalf, whatever the mode, so switching classification on later holds.
 */
export function classificationStatus(): { state: string; warning?: string } {
  const unrecorded = rememberShellAuth();
  if (classifyMode() === "off") return { state: "Prompt classification: off" };
  const chosen = localChosen();
  const state = (mode: string) => `Prompt classification: local (${mode})`;
  // The hold-back the other warning promises would not happen.
  if (!chosen && unrecorded.length > 0) {
    return {
      state: state("default"),
      warning: `pheebs: could not record ${unrecorded.join(", ")} in ~/.pheebs/, so the prompt hook cannot see it and prompts are classified on your \`claude /login\` account. Fix that folder's permissions, or run \`pheebs config set classify off\`.`,
    };
  }
  const warning = otherAuthWarning(alternateAuthSources(), chosen, rememberedShellAuth());
  const unchosen = warning ? "default, held back" : "default";
  return { state: state(chosen ? "set by you" : unchosen), warning };
}
