// Build-time shim for `@earendil-works/pi-coding-agent`, used only by esbuild when bundling
// pi-hermes-memory into dist/index.js (see index.js).
//
// Why a shim: the real package is ESM and pulls in `@earendil-works/pi-ai/*` subpaths that pi's
// runtime alias map does not cover, so esbuild cannot bundle it into the CJS artifact. hermes only
// imports a handful of *value* exports from it — everything else is `import type` and erased — so
// this file provides that surface and nothing more.
//
// Keep this in sync with upstream when the exports it mirrors change:
//   * formatKeyText / keyText / keyHint  <- pi-coding-agent core keybinding helpers (over pi-tui)
//   * convertToLlm                       <- pi-coding-agent/dist/core/messages.ts
import { getKeybindings, theme } from "@earendil-works/pi-tui";

function formatKeyPart(part, options) {
	const displayPart = process.platform === "darwin" && part.toLowerCase() === "alt" ? "option" : part;
	return options.capitalize ? displayPart.charAt(0).toUpperCase() + displayPart.slice(1) : displayPart;
}

export function formatKeyText(key, options = {}) {
	return key.split("/").map((k) => k.split("+").map((part) => formatKeyPart(part, options)).join("+")).join("/");
}

function formatKeys(keys, options = {}) {
	return keys.length === 0 ? "" : formatKeyText(keys.join("/"), options);
}

export function keyText(keybinding) {
	return formatKeys(getKeybindings().getKeys(keybinding));
}

export function keyHint(keybinding, description) {
	return theme.fg("dim", keyText(keybinding)) + theme.fg("muted", " " + description);
}

// --- convertToLlm ---------------------------------------------------------
// Ported verbatim from pi-coding-agent/dist/core/messages.ts. hermes calls it on a single
// `custom` message (see src/user-message.ts), but all AgentMessage roles are handled so the shim
// stays a faithful stand-in if more of the module is imported later.

export const COMPACTION_SUMMARY_PREFIX = `The conversation history before this point was compacted into the following summary:

<summary>
`;
export const COMPACTION_SUMMARY_SUFFIX = `
</summary>`;
export const BRANCH_SUMMARY_PREFIX = `The following is a summary of a branch that this conversation came back from:

<summary>
`;
export const BRANCH_SUMMARY_SUFFIX = `</summary>`;

/** What a truncated bash execution says about its full output: where it is, or why it could not be saved. */
export function bashTruncationNote(msg) {
	if (msg.fullOutputPath) return `Output truncated. Full output: ${msg.fullOutputPath}`;
	if (msg.fullOutputError) return `Output truncated. Could not save the full output: ${msg.fullOutputError}`;
	return "Output truncated";
}

/** Convert a BashExecutionMessage to user message text for LLM context. */
export function bashExecutionToText(msg) {
	let text = `Ran \`${msg.command}\`\n`;
	if (msg.output) {
		text += `\`\`\`\n${msg.output}\n\`\`\``;
	} else {
		text += "(no output)";
	}
	if (msg.cancelled) {
		text += "\n\n(command cancelled)";
	} else if (msg.exitCode !== null && msg.exitCode !== undefined && msg.exitCode !== 0) {
		text += `\n\nCommand exited with code ${msg.exitCode}`;
	}
	if (msg.truncated) {
		text += `\n\n[${bashTruncationNote(msg)}]`;
	}
	return text;
}

/** Transform AgentMessages (including custom types) to LLM-compatible Messages. */
export function convertToLlm(messages) {
	return messages
		.map((m) => {
			switch (m.role) {
				case "bashExecution":
					// Skip messages excluded from context (!! prefix)
					if (m.excludeFromContext) {
						return undefined;
					}
					return {
						role: "user",
						content: [{ type: "text", text: bashExecutionToText(m) }],
						timestamp: m.timestamp,
					};
				case "custom": {
					const content = typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content;
					return {
						role: "user",
						content,
						timestamp: m.timestamp,
					};
				}
				case "branchSummary":
					return {
						role: "user",
						content: [{ type: "text", text: BRANCH_SUMMARY_PREFIX + m.summary + BRANCH_SUMMARY_SUFFIX }],
						timestamp: m.timestamp,
					};
				case "compactionSummary":
					return {
						role: "user",
						content: [{ type: "text", text: COMPACTION_SUMMARY_PREFIX + m.summary + COMPACTION_SUMMARY_SUFFIX }],
						timestamp: m.timestamp,
					};
				case "system":
				case "user":
				case "assistant":
				case "toolResult":
					return m;
				default:
					return undefined;
			}
		})
		.filter((m) => m !== undefined);
}
