import { classifyMode, localChosen } from "./backend-config.js";
import type { ClassifyResult } from "./classify-local.js";
import { AI_TOOLS, type AiTool } from "./hooks/types.js";
import { optOutStatus } from "./token.js";

// Attributes attached to a prompt event. The client stores only these — never the prompt text.
export interface ClassifyAttributes {
  prompt_intent: string;
  requests_verification?: boolean;
  classifier_version?: string;
  // How big the work is, as the classifier sized it. Copied, never derived: sizing a task by rule
  // would be the keyword-rules approach that a classifier exists to replace, and the map from a
  // size to a model class is a consumer's table, not the client's.
  task_scope?: string;
}

/**
 * Classify a prompt's intent, returning attributes to attach to the event, or undefined only
 * when classification is switched off (`pheebs config set classify off`) or there is no prompt.
 * Every other path (opted out, a default that would use another account, no `claude`, timeout,
 * failed run) resolves to `unclassified` so a prompt event always carries an intent, and the
 * developer is never blocked.
 *
 * The prompt goes only to the developer's own Claude Code login, and with it the end of the
 * agent's previous message, read from `transcriptPath`.
 */
export async function classifyPrompt(
  prompt: string,
  tool: AiTool,
  transcriptPath?: string,
): Promise<ClassifyAttributes | undefined> {
  if (classifyMode() === "off" || !prompt) return undefined;

  const result = await classifyOnMachine(prompt, tool, transcriptPath);
  if (!result) return { prompt_intent: "unclassified" };

  return {
    prompt_intent: result.label,
    ...(result.requests_verification !== undefined
      ? { requests_verification: result.requests_verification }
      : {}),
    classifier_version: result.classifier_version,
    ...(result.task_scope !== undefined ? { task_scope: result.task_scope } : {}),
  };
}

async function classifyOnMachine(
  prompt: string,
  tool: AiTool,
  transcriptPath: string | undefined,
): Promise<ClassifyResult | undefined> {
  if (tool !== AI_TOOLS.CLAUDE_CODE) return undefined;
  const optOut = optOutStatus();
  // Unknown is not permission: wait for the answer rather than classify a developer who may have
  // opted out.
  if (optOut === "opted_out" || optOut === "unknown") return undefined;
  // Imported here so hooks that never classify never load the spawn path and the codebook.
  const { alternateAuthSources, classifyLocally } = await import("./classify-local.js");
  // The child drops these credentials, so the prompt could reach an account the session does not
  // use. Only a developer who chose local has accepted that.
  if (!localChosen() && alternateAuthSources().length > 0) return undefined;
  return classifyLocally(prompt, transcriptPath);
}
