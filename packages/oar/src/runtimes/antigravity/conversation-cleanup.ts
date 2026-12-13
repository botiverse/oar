import { runExecutable } from "../../shared/executable/index.js";
import { withQueryDeadline } from "../../shared/executable/query.js";
import { versionAtLeast } from "../../shared/update.js";
import { antigravityUsesDefaultState } from "./state-directory.js";

/** agy 1.5.19 added `conversations clean`; 1.5.18 refuses the subcommand with exit 2. */
export const ANTIGRAVITY_CONVERSATION_CLEAN_VERSION = "1.5.19";

const NATIVE_CONVERSATION_ID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu;

/**
 * Deletes the one saved conversation a read opened, through the native command,
 * after the ACP process that wrote it has exited. The command reads only the
 * default profile, so a conversation under another GEMINI_HOME stays. Best
 * effort within the read's own deadline, which also bounds the caller's wait: it
 * never changes the read's answer or delays it past that deadline.
 */
export async function cleanOpenedConversation(command: string, conversation: { readonly id: string; readonly version: string },
  env: NodeJS.ProcessEnv, deadline: number): Promise<void> {
  const timeoutMs = deadline - Date.now();
  if (timeoutMs <= 0 || !NATIVE_CONVERSATION_ID.test(conversation.id) || !antigravityUsesDefaultState(env)
    || !versionAtLeast(conversation.version, ANTIGRAVITY_CONVERSATION_CLEAN_VERSION)) { return; }
  // The listing's deadline has cleared its timer, and a stopped command may still be closing:
  // bound the wait itself, and stop the command when the budget runs out.
  await withQueryDeadline("Antigravity conversation cleanup", timeoutMs, async (signal) => {
    await runExecutable(command, ["conversations", "clean", "--yes", conversation.id], { env, timeoutMs, signal });
  }).catch(() => {});
}
