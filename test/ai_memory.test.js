import { describe, it, expect, vi, afterEach } from "vitest";
import { refreshConversationSummary } from "../src/modules/copilot/handler.js";
import { buildCopilotPrompt } from "../src/services/ai.js";

function mockDb(olderMessages) {
    const runs = [];
    const db = {
        prepare: vi.fn().mockImplementation((sql) => ({
            bind: (...args) => ({
                all: async () => ({ results: sql.includes("FROM chat_history") ? olderMessages : [] }),
                run: async () => { runs.push({ sql, args }); return {}; }
            })
        }))
    };
    return { db, runs };
}

const messages = (n, startId = 1) =>
    Array.from({ length: n }, (_, i) => ({ id: startId + i, role: i % 2 ? "model" : "user", content: `msg ${startId + i}` }));

describe("Conversation summary", () => {
    let fetchSpy;
    afterEach(() => fetchSpy?.mockRestore());

    it("does nothing until enough messages have left the history window", async () => {
        fetchSpy = vi.spyOn(globalThis, "fetch");
        const { db, runs } = mockDb(messages(9));

        await refreshConversationSummary({ GROQ_API_KEY: "k", DB: db }, "u1", null);

        expect(fetchSpy).not.toHaveBeenCalled();
        expect(runs).toHaveLength(0);
    });

    it("merges the previous summary with older messages and records where it stopped", async () => {
        let sentPrompt = "";
        fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
            sentPrompt = JSON.parse(init.body).messages[1].content;
            return new Response(JSON.stringify({ choices: [{ message: { content: "- Planning a laptop purchase in January" } }] }), { status: 200 });
        });
        const { db, runs } = mockDb(messages(12, 31));

        await refreshConversationSummary({ GROQ_API_KEY: "k", DB: db }, "u1", { upToId: 30, text: "- Rent is $300" });

        expect(sentPrompt).toContain("- Rent is $300");
        expect(sentPrompt).toContain("msg 42");
        expect(runs).toHaveLength(1);
        expect(runs[0].args[0]).toBe("chat_summary:u1");
        expect(JSON.parse(runs[0].args[1])).toEqual({ upToId: 42, text: "- Planning a laptop purchase in January" });
    });

    it("puts the summary and the automatic-memory rule into the prompt", () => {
        const prompt = buildCopilotPrompt("hi", { conversationSummary: "- Saving for a laptop" });
        expect(prompt).toContain("<earlier_conversation_summary>\n- Saving for a laptop");
        expect(prompt).toContain("Automatic Memory");
    });
});
