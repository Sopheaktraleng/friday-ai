import { describe, it, expect, vi, afterEach } from "vitest";
import { askAiCopilot, parseReceiptImage } from "../src/services/ai.js";
import { handleAiCopilotQuery } from "../src/modules/copilot/handler.js";

const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const openAiReply = (reply) => json({ choices: [{ message: { content: JSON.stringify({ reply, actions: [] }) } }] });
const geminiReply = (reply) => json({ candidates: [{ content: { parts: [{ text: JSON.stringify({ reply, actions: [] }) }] } }] });

describe("/think backup order", () => {
    let fetchSpy;
    afterEach(() => fetchSpy?.mockRestore());

    it("tries Gemini first and stops there when it answers", async () => {
        const hosts = [];
        fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
            hosts.push(new URL(String(url)).host);
            return String(url).includes("generativelanguage") ? geminiReply("from gemini") : json({}, 503);
        });

        const result = await askAiCopilot({ GROQ_API_KEY: "g", GEMINI_API_KEY: "k", OPENROUTER_API_KEY: "o" }, "plan my runway", { isThinking: true, chatHistory: [] });

        expect(result.reply).toBe("from gemini");
        expect(hosts.every(h => h === "generativelanguage.googleapis.com")).toBe(true);
    });

    it("falls back to Groq 120B when Gemini fails, before OpenRouter", async () => {
        const hosts = [];
        fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
            const host = new URL(String(url)).host;
            hosts.push(host);
            return host === "api.groq.com" ? openAiReply("from groq") : json({}, 503);
        });

        const result = await askAiCopilot({ GROQ_API_KEY: "g", GEMINI_API_KEY: "k", OPENROUTER_API_KEY: "o" }, "plan my runway", { isThinking: true, chatHistory: [] });

        expect(result.engine).toBe("groq_reasoning");
        expect(hosts[0]).toBe("generativelanguage.googleapis.com");
        expect(hosts).not.toContain("openrouter.ai");
    });

    it("uses OpenRouter only after Gemini and Groq fail", async () => {
        fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) =>
            String(url).includes("openrouter.ai") ? openAiReply("from openrouter") : json({}, 503));

        const result = await askAiCopilot({ GROQ_API_KEY: "g", GEMINI_API_KEY: "k", OPENROUTER_API_KEY: "o" }, "plan my runway", { isThinking: true, chatHistory: [] });

        expect(result.engine).toBe("openrouter");
    });
});

describe("Receipt scanning backup", () => {
    let fetchSpy;
    afterEach(() => fetchSpy?.mockRestore());

    it("falls back to Groq Qwen vision before Workers AI Llama", async () => {
        let groqBody = null;
        fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
            if (!String(url).includes("groq.com")) return json({}, 503);
            groqBody = JSON.parse(init.body);
            return json({ choices: [{ message: { content: JSON.stringify({ is_slip: true, amount: 3.5, currency: "USD", category: "Coffee", type: "expense" }) } }] });
        });
        const AI = { run: vi.fn() };

        const result = await parseReceiptImage({ GEMINI_API_KEY: "k", GROQ_API_KEY: "g", AI }, "AQID", "image/jpeg");

        expect(result.amount).toBe(3.5);
        expect(AI.run).not.toHaveBeenCalled();
        expect(groqBody.model).toBe("qwen/qwen3.8-27b");
        expect(groqBody.messages[0].content[1].image_url.url).toBe("data:image/jpeg;base64,AQID");
    });
});

describe("Thinking placeholder", () => {
    let fetchSpy;
    afterEach(() => fetchSpy?.mockRestore());

    it("sends 'Thinking…' first, then edits that message into the answer", async () => {
        const calls = [];
        fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
            const method = String(url).split("/").pop();
            calls.push({ method, body: JSON.parse(init?.body || "{}") });
            return json({ ok: true, result: { message_id: 77 } });
        });
        const db = {
            batch: vi.fn().mockResolvedValue([]),
            prepare: vi.fn().mockReturnValue({
                bind: vi.fn().mockReturnValue({
                    run: vi.fn().mockResolvedValue({ meta: { changes: 1 } }),
                    first: vi.fn().mockResolvedValue(null),
                    all: vi.fn().mockResolvedValue({ results: [] })
                })
            })
        };

        await handleAiCopilotQuery({ DB: db, TELEGRAM_BOT_TOKEN: "t" }, 1, "849550186", "hi", { id: 849550186, first_name: "Boss" });

        const texts = calls.filter(c => c.body.text);
        expect(texts[0].method).toBe("sendMessage");
        expect(texts[0].body.text).toContain("Thinking");
        expect(texts.at(-1).method).toBe("editMessageText");
        expect(texts.at(-1).body.message_id).toBe(77);
        expect(texts.at(-1).body.text).not.toContain("Thinking");
    });
});
