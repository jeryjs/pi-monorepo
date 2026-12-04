/**
 * The functions the voice model may call to drive Pi (and to control its own
 * listening behaviour). Declarations are filtered by model capability.
 */

import type { ModelCapabilities } from "../capabilities.ts";
import type { VoiceConfig } from "../config.ts";
import type { FunctionDeclaration, FunctionResponse } from "../live/protocol.ts";
import type { ToolCall } from "../live/session.ts";
import type { AgentBridge } from "./agent.ts";
import { redactSecrets } from "../util.ts";

export interface VoiceControl {
    /** Stop streaming/responding until the wake phrase (or an explicit wake). */
    sleep(reason?: string): void;
    /** Resume listening immediately. */
    wake(): void;
    /** Enable/disable the always-on wake listener. */
    setAlwaysOn(value: boolean): void;
    /** Interrupt the main Pi agent. */
    interruptAgent(): void;
    /** Resolve a pending voice approval. */
    answerApproval(id: string, allow: boolean, reason?: string): boolean;
    /**
     * Relay a spoken answer back to the extension that asked the question.
     * `undefined` when the id is unknown or expired (the user answered on screen).
     */
    answerQuestion(
        id: string,
        answers: unknown,
        cancel?: boolean,
    ): {
        status: "answered" | "cancelled" | "partial";
        count: number;
        unknown: string[];
        /** False when nothing matched and no question accepts free text. */
        freeText?: boolean;
    } | undefined;
}

export interface ToolDeps {
    config: VoiceConfig;
    capabilities: ModelCapabilities;
    bridge: AgentBridge;
    control: VoiceControl;
}

const obj = (properties: Record<string, unknown>, required: string[] = []): Record<string, unknown> => ({
    type: "object",
    properties,
    ...(required.length > 0 ? { required } : {}),
});

export function functionDeclarations(capabilities: ModelCapabilities): FunctionDeclaration[] {
    const ask: FunctionDeclaration = {
        name: "pi_ask",
        description:
            "Hand a request to the main Pi agent — it is a general agent, not only a coding tool: files, "
            + "shell, the web, and the user's own CLI tools (mail, WhatsApp, GitHub, calendars). Use it for "
            + "anything you cannot do yourself, which is everything except talking. Pass the user's request "
            + "whole, in their words. You keep talking while Pi works; you will be told when Pi replies.",
        parameters: obj(
            {
                message: { type: "string", description: "What Pi should do, phrased as the user would phrase it." },
                mode: {
                    type: "string",
                    enum: ["steer", "queue"],
                    description:
                        "steer (default) puts it into the run Pi is already doing, so it is picked up now; "
                        + "queue waits until the current turn ends. Use queue only for something that must not "
                        + "disturb the work in progress.",
                },
            },
            ["message"],
        ),
    };

    if (capabilities.asyncTools) {
        ask.behavior = "NON_BLOCKING";
    }

    const declarations: FunctionDeclaration[] = [
        {
            name: "pi_status",
            description:
                "Check what the main Pi agent is doing right now (idle, working, which tool, latest result). "
                + "Call this before answering questions about Pi's progress.",
            parameters: obj({}),
        },
        {
            name: "pi_recent",
            description: "Read the most recent messages between the user and the main Pi agent, each with its role.",
            parameters: obj({ count: { type: "integer", minimum: 1, maximum: 10, description: "How many recent messages." } }),
        },
        ask,
        {
            name: "pi_stop",
            description:
                "Stop the main Pi agent's current work immediately. "
                + "Unavailable at the concierge autonomy level.",
            parameters: obj({}),
        },
        {
            name: "voice_sleep",
            description:
                "Mute the microphone (the model stops hearing the user) until the wake phrase fires. "
                + "Call this when the user signals they are done talking "
                + "(finished, leaving, goodnight, “we can stop”, “that's all”), after one short goodbye.",
            parameters: obj({ reason: { type: "string" } }),
        },
        {
            name: "voice_always_on",
            description: "Turn the always-on wake-word listener on or off.",
            parameters: obj({ enabled: { type: "boolean" } }, ["enabled"]),
        },
        {
            name: "voice_approve",
            description:
                "Answer a pending tool-approval request from Pi. Only use the id you were given when asking "
                + "the user to approve or deny. Only available when voice approvals are enabled.",
            parameters: obj(
                {
                    id: { type: "string", description: "The approval request id." },
                    allow: { type: "boolean", description: "true to allow, false to deny." },
                    reason: { type: "string" },
                },
                ["id", "allow"],
            ),
        },
        {
            name: "voice_answer",
            description:
                "Answer a question Pi is waiting on. Only use the id from a \"Pi is waiting for the user's "
                + "answer\" note, and only after the user has said what they want. Pass the option's value "
                + "when they picked one; pass text when they answered in their own words.",
            parameters: obj(
                {
                    id: { type: "string", description: "The prompt id from the note." },
                    answers: {
                        type: "array",
                        description: "One entry per question in the note.",
                        items: {
                            type: "object",
                            properties: {
                                questionId: { type: "string", description: "The questionId from the note." },
                                value: {
                                    type: "string",
                                    description: "The chosen option's value (or its label, or its 1-based number).",
                                },
                                text: { type: "string", description: "The user's own words, when they did not pick an option." },
                            },
                        },
                    },
                    cancel: {
                        type: "boolean",
                        description: "true when the user would rather answer on screen; closes the prompt.",
                    },
                },
                ["id"],
            ),
        },
        {
            name: "voice_note",
            description: "Save a short note into the Pi session so it is not lost.",
            parameters: obj({ text: { type: "string" } }, ["text"]),
        },
    ];

    return declarations;
}

function stringArg(args: Record<string, unknown>, key: string): string | undefined {
    const value = args[key];

    return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function booleanArg(args: Record<string, unknown>, key: string): boolean | undefined {
    const value = args[key];

    return typeof value === "boolean" ? value : undefined;
}

export async function dispatchTool(call: ToolCall, deps: ToolDeps): Promise<FunctionResponse> {
    const { bridge, control, config } = deps;
    const respond = (response: Record<string, unknown>): FunctionResponse => ({ id: call.id, name: call.name, response });

    switch (call.name) {
        case "pi_status": {
            const status = bridge.status;
            const digest = bridge.digest({ turns: config.digestTurns, chars: config.digestChars });

            return respond({
                state: status.busy ? "working" : "idle",
                active_tool: status.activeTool ?? null,
                turn: status.turnIndex,
                last_assistant: status.lastAssistant ? redactSecrets(status.lastAssistant).slice(0, 600) : null,
                digest,
            });
        }

        case "pi_recent": {
            const count = typeof call.args.count === "number" ? Math.min(10, Math.max(1, call.args.count)) : 3;
            // The description promises "messages between the user and Pi", but this only
            // ever returned assistant text — asking about what the *user* last said
            // produced assistant lines presented as the answer.
            const text = bridge.recentMessages(count);

            return respond({ messages: text.map((entry) => ({ role: entry.role, text: entry.text.slice(0, 600) })) });
        }

        case "pi_ask": {
            const message = stringArg(call.args, "message");

            if (!message) {
                return respond({ error: "message is required" });
            }

            // Default is steer: the user is talking to Pi *now*, and routing every
            // spoken request to `followUp` meant "stop doing that, do this instead"
            // landed only after the run it was meant to redirect had finished.
            //
            // Concierge is queue-only by contract (see README): a requested steer is
            // downgraded rather than silently honoured, which used to let the model
            // interrupt work the user had asked it not to interrupt.
            const requested = stringArg(call.args, "mode") === "queue" ? "queue" : "steer";
            const mode = config.autonomy === "concierge" ? "queue" : requested;

            if (!(await bridge.ask(message, mode))) {
                return respond({ error: "could not hand the message to Pi; tell the user it did not go through" });
            }

            return respond({
                status: mode === "steer" ? "steering" : "sent",
                ...(mode === requested ? {} : { note: "concierge mode queues requests instead of steering" }),
            });
        }

        case "pi_stop": {
            if (config.autonomy === "concierge") {
                return respond({ error: "stopping Pi is disabled at the current autonomy level" });
            }

            // Really aborts the running turn (ctx.abort) plus a steering message;
            // `control.interruptAgent()` owns both, so it is not repeated here.
            control.interruptAgent();

            return respond({ status: "stopping" });
        }

        case "voice_sleep": {
            control.sleep(stringArg(call.args, "reason"));

            return respond({ status: "asleep", note: "the microphone is muted until the wake phrase or voice_listen" });
        }

        case "voice_always_on": {
            const enabled = booleanArg(call.args, "enabled");

            if (enabled === undefined) {
                return respond({ error: "enabled is required" });
            }

            control.setAlwaysOn(enabled);

            return respond({ always_on: enabled });
        }

        case "voice_approve": {
            const id = stringArg(call.args, "id");
            const allow = booleanArg(call.args, "allow");

            if (!id || allow === undefined) {
                return respond({ error: "id and allow are required" });
            }

            const known = control.answerApproval(id, allow, stringArg(call.args, "reason"));

            return respond({ status: known ? "recorded" : "unknown_id" });
        }

        case "voice_answer": {
            const id = stringArg(call.args, "id");

            if (!id) {
                return respond({ error: "id is required" });
            }

            const result = control.answerQuestion(id, call.args.answers, call.args.cancel === true);

            if (!result) {
                // The usual cause is the user answering on screen first: saying "sent"
                // here would have the model repeat a question nobody is waiting on.
                return respond({
                    error: "no question with that id is open (the user may have already answered on screen); do not ask again",
                });
            }

            if (result.status === "partial" && result.count === 0) {
                return respond({
                    error: result.freeText === false
                        ? "nothing matched an option for that question and it accepts no free text; ask the user to pick one of the listed option values"
                        : "no answer was usable; ask again using one of the listed option values, and use the user's own words as text only for a question that allows it",
                    unknown: result.unknown,
                });
            }

            return respond({
                status: result.status,
                answered: result.count,
                ...(result.unknown.length > 0 ? { unrecognised: result.unknown } : {}),
                ...(result.status === "partial" ? { note: "some questions are still waiting for an answer" } : {}),
            });
        }

        case "voice_note": {
            const text = stringArg(call.args, "text");

            if (!text) {
                return respond({ error: "text is required" });
            }

            if (!bridge.note(text)) {
                return respond({ error: "the note could not be saved to the session; tell the user" });
            }

            return respond({ status: "saved" });
        }

        default:
            return respond({ error: `unknown function: ${call.name}` });
    }
}
