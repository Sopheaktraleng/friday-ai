import { describe, it, expect, vi, afterEach } from "vitest";
import { handleMessage } from "../src/handlers/message.js";
import { handleCallback } from "../src/handlers/callback.js";
import { lessonToHtml, parseLearnRequest, parseLesson } from "../src/modules/learn/handler.js";

const OWNER = "849550186";
const LESSON = {
    summary: "**Pods** run containers.", points: ["`my_pod`: a name", "- **Node**: a machine"], why: "Uptime.",
    code: "```bash\nkubectl get pods\n```", example: "Lists pods.", mistake: "Bare pods. Use a Deployment.",
    question: "Which one?", correct: "right", wrong: ["w1", "w2", "w3"], explanation: "Because."
};

afterEach(() => vi.restoreAllMocks());

/** D1 stand-in that really stores system_config, plus fake Telegram and Groq endpoints. */
function setup({ aiText = JSON.stringify(LESSON) } = {}) {
    const config = new Map();
    const DB = {
        prepare: (sql) => {
            let args = [];
            const stmt = {
                bind: (...a) => { args = a; return stmt; },
                first: async () => sql.includes("FROM system_config") && config.has(args[0]) ? { value: config.get(args[0]) } : null,
                run: async () => {
                    if (sql.startsWith("INSERT INTO system_config")) config.set(args[0], args[1]);
                    return { meta: { changes: 1 } };
                },
                all: async () => ({ results: [] })
            };
            return stmt;
        }
    };
    const sent = [];
    const ai = { text: aiText };
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
        const body = JSON.parse(init.body);
        if (String(url).includes("api.telegram.org")) {
            sent.push(body);
            return Response.json({ ok: true, result: { message_id: 1 } });
        }
        return Response.json({ choices: [{ message: { content: ai.text } }] });
    });
    const env = { DB, TELEGRAM_BOT_TOKEN: "t", GROQ_API_KEY: "g" };
    return {
        ai,
        state: () => JSON.parse(config.get(`learn:${OWNER}`) || "{}"),
        last: () => sent.filter(m => m.text).at(-1),
        say: (text) => handleMessage({ text, chat: { id: 1, type: "private" }, from: { id: Number(OWNER) } }, env, ""),
        tap: (data) => handleCallback({ id: "c", data, from: { id: Number(OWNER) }, message: { chat: { id: 1 }, message_id: 1 } }, env, "")
    };
}

describe("Learning mode", () => {
    it("recognises learning requests without catching other chat", () => {
        expect(parseLearnRequest("learning mode")).toBe("");
        expect(parseLearnRequest("Friday, teach me something new")).toBe("");
        expect(parseLearnRequest("teach me about Docker networking?")).toBe("Docker networking");
        expect(parseLearnRequest("teach me about my spending")).toBeNull();
        expect(parseLearnRequest("5 learning course")).toBeNull();
    });

    it("escapes HTML and keeps code intact", () => {
        expect(lessonToHtml("**a** <b> `x_y **z**`\n```bash\nls && pwd\n```"))
            .toBe("<b>a</b> &lt;b&gt; <code>x_y **z**</code>\n<pre>ls &amp;&amp; pwd</pre>\n");
    });

    it("rejects malformed lessons and tracks the correct option after shuffling", () => {
        expect(parseLesson("not json")).toBeNull();
        expect(parseLesson(JSON.stringify({ ...LESSON, wrong: ["w1", "w2"] }))).toBeNull();
        expect(parseLesson(JSON.stringify({ ...LESSON, wrong: ["right", "w2", "w3"] }))).toBeNull();
        const parsed = parseLesson(JSON.stringify(LESSON));
        expect(parsed.options[parsed.answer]).toBe("right");
    });

    it("lays the lesson out in sections, with or without code", () => {
        expect(lessonToHtml(parseLesson(JSON.stringify(LESSON)).lesson)).toBe([
            "💡 <b>In short</b>\n<b>Pods</b> run containers.",
            "🔑 <b>Key points</b>\n• <code>my_pod</code>: a name\n• <b>Node</b>: a machine",
            "🎯 <b>Why it matters</b>\nUptime.",
            "🧪 <b>Example</b>\n<pre>kubectl get pods</pre>\nLists pods.",
            "⚠️ <b>Common mistake</b>\nBare pods. Use a Deployment."
        ].join("\n\n"));
        expect(parseLesson(JSON.stringify({ ...LESSON, code: "" })).lesson).toContain("🧪 **Example**\nLists pods.");
    });

    it("advances a track only after a correct answer", async () => {
        const t = setup();
        await t.say("learning mode");
        expect(t.last().reply_markup.inline_keyboard).toHaveLength(3);

        await t.tap("learn_t:devops");
        let { quiz } = t.state();
        await t.tap(`learn_a:${quiz.id}:${(quiz.answer + 1) % 4}`);
        expect(t.last().text).toContain("Not quite");
        expect(t.state().steps?.devops).toBeUndefined();

        await t.tap("learn_t:devops");
        ({ quiz } = t.state());
        await t.tap(`learn_a:${quiz.id}:${quiz.answer}`);
        expect(t.last().text).toContain("Correct!");
        expect(t.state()).toMatchObject({ steps: { devops: 1 }, correct: 1, answered: 2 });

        await t.tap(`learn_a:${quiz.id}:${quiz.answer}`); // second tap on the same quiz
        expect(t.last().text).toContain("already closed");
        expect(t.state().answered).toBe(2);
    });

    it("skipping twice from the same button moves one step", async () => {
        const t = setup();
        await t.tap("learn_skip:it:0");
        await t.tap("learn_skip:it:0");
        expect(t.state().steps.it).toBe(1);
    });

    it("retries a custom topic after the AI fails", async () => {
        const t = setup({ aiText: "broken" });
        await t.say("teach me Redis");
        expect(t.last().text).toContain("couldn't prepare");
        t.ai.text = JSON.stringify(LESSON);
        await t.tap("learn_retry");
        expect(t.last().text).toContain("Redis");
        expect(t.state().quiz.track).toBeNull();
    });
});
