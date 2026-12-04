/**
 * The spoken question registry.
 *
 * A provider (any extension) hands over a question; the voice model reads it out
 * and answers with `voice_answer`, which is relayed back as data. The registry
 * owns the open prompts and their deadlines so a `/reload` cannot leave a prompt
 * answerable by a socket that no longer exists.
 *
 * Extracted from `VoiceController` as part of the feature split; the controller
 * keeps the public surface and delegates.
 */

import { log, warn } from "../util.ts";
import {
    questionNotice,
    questionWithdrawnNotice,
    waitingForInputNotice,
    type VoiceAnswerItem,
    type VoiceAnswerResult,
    type VoiceQuestionRequest,
} from "../question.ts";
import { resolveAnswers } from "../question.ts";

interface Entry {
    request: VoiceQuestionRequest;
    at: number;
    /**
     * Answers collected so far. A spoken answer usually covers one question at a
     * time ("postgres" ... "and ship it Friday"), so a prompt is only complete
     * when every question has one — and answering the same question again
     * replaces it instead of being counted twice.
     */
    answers: Map<string, VoiceAnswerItem>;
    /** The prompt's own deadline, independent of the idle tick. */
    timer?: ReturnType<typeof setTimeout>;
}

export interface QuestionRegistryOptions {
    /** Prompt lifetime; the harness uses a short one. */
    ttlMs: number;
    /** Hand a spoken/closed prompt back to the provider. */
    relay: (result: VoiceAnswerResult) => void;
    /** Speak a notice (the controller owns the notice queue). */
    notice: (build: () => string, interrupt: boolean) => boolean;
    /** Is voice able to speak right now? */
    canSpeak: () => boolean;
    /** The user just spoke: keep the mic open past the idle gate. */
    onUserSpoke: () => void;
}

export class QuestionRegistry {
    readonly #options: QuestionRegistryOptions;
    #entries = new Map<string, Entry>();
    /** Tool calls already announced read-only, so a long tool does not talk twice. */
    #announcedToolCalls = new Set<string>();

    constructor(options: QuestionRegistryOptions) {
        this.#options = options;
    }

    /** Point the relay at a new extension runtime (the controller survives `/reload`). */
    setRelay(relay: (result: VoiceAnswerResult) => void): void {
        this.#options.relay = relay;
    }

    /** Prompts still open, for `/voice status`. */
    get pending(): number {
        return this.live().length;
    }

    /** Drop prompts past their deadline and report the ones still live. */
    live(now = Date.now()): VoiceQuestionRequest[] {
        for (const [id, entry] of [...this.#entries]) {
            if (now - entry.at > this.#options.ttlMs) {
                this.#expire(id, "expired");
            }
        }

        return [...this.#entries.values()].map((entry) => entry.request);
    }

    /** Close every open prompt (teardown, restart, `/reload`). */
    cancel(reason: "voice-stopped" | "reload"): void {
        for (const id of [...this.#entries.keys()]) {
            this.#expire(id, reason);
        }
    }

    /** Is a registered prompt waiting on this tool call? (suppresses the fallback notice) */
    hasForToolCall(toolCallId: string | undefined): boolean {
        if (!toolCallId) {
            return false;
        }

        return this.live().some((request) => request.toolCallId === toolCallId);
    }

    /**
     * Announce a prompt and keep it answerable.
     *
     * Returns false when nothing could be spoken (voice off, socket down, the same id
     * already open): the provider then keeps its own UI as the only way to answer, and
     * a headless provider can fail fast instead of waiting out its timeout.
     */
    present(request: VoiceQuestionRequest): boolean {
        if (!this.#options.canSpeak()) {
            return false;
        }

        // A second live prompt under the same id would overwrite the first, and answers
        // are matched by id alone — one provider could receive another's answer.
        if (this.#entries.has(request.id)) {
            warn("controller", `voice_question id ${request.id} is already open; ignoring the duplicate`);

            return false;
        }

        if (this.#entries.size >= 8) {
            warn("controller", "too many open questions; ignoring the newest");

            return false;
        }

        const timer = setTimeout(() => this.#expire(request.id, "expired"), this.#options.ttlMs);

        // Do not hold the process open for a prompt nobody can answer.
        (timer as { unref?: () => void }).unref?.();
        this.#entries.set(request.id, { request, at: Date.now(), answers: new Map(), timer });

        // The user is being asked something: the mic must stay open, or a spoken
        // answer arrives after the idle gate has muted it.
        this.#options.onUserSpoke();

        const spoken = this.#options.notice(() => questionNotice(request), true);

        if (!spoken) {
            this.#expire(request.id, "voice-stopped");
        }

        return spoken;
    }

    /** The provider resolved the prompt on screen (or gave up). */
    withdraw(id: string): boolean {
        const entry = this.#entries.get(id);

        if (!entry) {
            return false;
        }

        if (entry.timer) {
            clearTimeout(entry.timer);
        }

        this.#entries.delete(id);

        // Tell the model to drop it too, or its next sentence asks about a
        // question that is already answered.
        this.#options.notice(() => questionWithdrawnNotice(id), false);

        return true;
    }

    /**
     * Read-only notice for a blocked tool that never adopted the protocol.
     *
     * Voice cannot answer it — the tool is waiting on its own UI — so the note only
     * tells the user where the question is.
     */
    announceWaitingForInput(toolName: string, prompts: string[], toolCallId?: string): boolean {
        if (!this.#options.canSpeak() || prompts.length === 0) {
            return false;
        }

        const key = toolCallId ?? `${toolName}:${prompts[0] ?? ""}`;

        if (this.#announcedToolCalls.has(key) || this.hasForToolCall(toolCallId)) {
            return false;
        }

        // Bounded: one entry per announcing tool call, and a long session can run
        // thousands of them. The ids are only used to avoid a second announcement, so
        // forgetting old ones is harmless.
        if (this.#announcedToolCalls.size > 64) {
            this.#announcedToolCalls.clear();
        }

        this.#announcedToolCalls.add(key);

        return this.#options.notice(() => waitingForInputNotice(toolName, prompts), false);
    }

    /**
     * The voice model answered. `undefined` means the id is unknown or expired.
     *
     * The model's strings are matched against the offered options here, so a provider
     * only ever receives an option it actually offered (or free text it allowed).
     */
    answer(
        id: string,
        raw: unknown,
        cancel = false,
    ): { status: "answered" | "cancelled" | "partial"; count: number; unknown: string[]; freeText?: boolean } | undefined {
        this.live();

        const entry = this.#entries.get(id);

        if (!entry) {
            return undefined;
        }

        if (cancel) {
            this.#expire(id, "voice-stopped");

            return { status: "cancelled", count: 0, unknown: [] };
        }

        const { answers, unknown } = resolveAnswers(entry.request.questions, raw);

        if (answers.length === 0) {
            // Nothing usable: keep the prompt live so the model can try again rather
            // than silently dropping a question the user is still waiting on. `freeText`
            // is only ever true when *some* blocked question allows it, so the tool tells
            // the model to prefer a listed option and to use free text only where the
            // question permits it (a mixed request used to suggest it for all of them).
            const blocked = entry.request.questions.filter((question) => !entry.answers.has(question.id));
            const freeText = blocked.some((question) => question.allowOther !== false);

            return { status: "partial", count: 0, unknown, freeText };
        }

        for (const answer of answers) {
            entry.answers.set(answer.questionId, answer);
        }

        const complete = entry.request.questions.every((question) => entry.answers.has(question.id));

        if (complete) {
            if (entry.timer) {
                clearTimeout(entry.timer);
            }

            this.#entries.delete(id);
        }

        // Only the new answers are relayed: the provider merges them into its own state,
        // so re-sending earlier ones would be noise (and could re-ask a question).
        this.#relay({ id, answers, cancelled: false });

        return { status: complete ? "answered" : "partial", count: answers.length, unknown };
    }

    // -----------------------------------------------------------------------

    #relay(result: VoiceAnswerResult): void {
        try {
            this.#options.relay(result);
        } catch (error) {
            warn("controller", `could not relay the answer for ${result.id}: ${String(error)}`);
        }
    }

    /**
     * Close one prompt and tell both sides.
     *
     * `expired`/`voice-stopped`/`reload` all end a prompt the provider is still
     * blocked on, so the provider is told (and can fall back to its own UI) instead of
     * waiting out its timeout.
     */
    #expire(id: string, reason: "expired" | "voice-stopped" | "reload"): void {
        const entry = this.#entries.get(id);

        if (!entry) {
            return;
        }

        if (entry.timer) {
            clearTimeout(entry.timer);
        }

        this.#entries.delete(id);
        log("controller", `question ${id} closed (${reason})`);

        if (reason === "expired") {
            // The model would otherwise keep asking about a prompt nobody can answer.
            this.#options.notice(() => questionWithdrawnNotice(id, reason), false);
        }

        this.#relay({ id, answers: [], cancelled: true, reason });
    }
}

/** The answer shape the voice tool consumes. */
export type QuestionAnswerResult = NonNullable<ReturnType<QuestionRegistry["answer"]>>;