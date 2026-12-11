import { describe, it, expect, vi, afterEach } from "vitest";
import { askAiCopilot, transcribeAudioFile } from "../src/services/ai.js";

const geminiOk = (reply) => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ reply, actions: [] }) }] } }] }), { status: 200 });
const groqOk = (reply) => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ reply, actions: [] }) } }] }), { status: 200 });

describe("Khmer routing", () => {
    let fetchSpy;
    afterEach(() => fetchSpy?.mockRestore());

    it("sends Khmer messages to Gemini first, without a web search", async () => {
        const hosts = [];
        fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
            hosts.push(new URL(String(url)).host);
            return String(url).includes("generativelanguage") ? geminiOk("បានកត់ត្រា") : groqOk("groq");
        });

        const result = await askAiCopilot({ GROQ_API_KEY: "g", GEMINI_API_KEY: "k", TAVILY_API_KEY: "t" }, "ខ្ញុំចាយ 5$ កាហ្វេ", { chatHistory: [] });

        expect(result.reply).toBe("បានកត់ត្រា");
        expect(hosts[0]).toBe("generativelanguage.googleapis.com");
        expect(hosts).not.toContain("api.tavily.com");
        expect(hosts).not.toContain("api.groq.com");
    });

    it("falls back to Groq when Gemini fails on a Khmer message", async () => {
        fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) =>
            String(url).includes("groq.com") ? groqOk("from groq") : new Response("down", { status: 503 }));

        const result = await askAiCopilot({ GROQ_API_KEY: "g", GEMINI_API_KEY: "k" }, "សួស្តី", { chatHistory: [] });

        expect(result.engine).toBe("groq");
        expect(result.reply).toBe("from groq");
    });

    it("keeps English messages on Groq first", async () => {
        const hosts = [];
        fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
            hosts.push(new URL(String(url)).host);
            return groqOk("hi");
        });

        await askAiCopilot({ GROQ_API_KEY: "g", GEMINI_API_KEY: "k" }, "hello", { chatHistory: [] });

        expect(hosts[0]).toBe("api.groq.com");
    });
});

describe("Voice transcription", () => {
    let fetchSpy;
    afterEach(() => fetchSpy?.mockRestore());
    const audio = new Uint8Array([1, 2, 3]).buffer;

    it("uses Gemini first and skips Whisper when it succeeds", async () => {
        fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
            new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "ខ្ញុំចាយ ៥ ដុល្លារ" }] } }] }), { status: 200 }));
        const AI = { run: vi.fn() };

        const text = await transcribeAudioFile({ GEMINI_API_KEY: "k", AI }, audio);

        expect(text).toContain("ខ្ញុំចាយ");
        expect(AI.run).not.toHaveBeenCalled();
    });

    it("falls back to Whisper large-v3-turbo with base64 audio", async () => {
        fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("down", { status: 503 }));
        const AI = { run: vi.fn().mockResolvedValue({ text: " five dollars coffee " }) };

        const text = await transcribeAudioFile({ GEMINI_API_KEY: "k", AI }, audio);

        expect(text).toBe("five dollars coffee");
        expect(AI.run).toHaveBeenCalledWith("@cf/openai/whisper-large-v3-turbo", { audio: "AQID" });
    });
});
