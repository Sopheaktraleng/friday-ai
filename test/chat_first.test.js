import { describe, it, expect } from "vitest";
import { withoutNavigationButtons } from "../src/services/telegram.js";

describe("Chat-first button filter", () => {
    it("drops navigation buttons but keeps buttons that do something", () => {
        const out = withoutNavigationButtons({
            text: "x",
            reply_markup: { inline_keyboard: [
                [{ text: "✅ Settled", callback_data: "settle_debt:1" }, { text: "🏠 Main Hub", callback_data: "hub" }],
                [{ text: "💳 Finance", callback_data: "finance_hub" }],
                [{ text: "📊 Dashboard", web_app: { url: "https://x" } }]
            ] }
        });
        expect(out.reply_markup.inline_keyboard).toEqual([
            [{ text: "✅ Settled", callback_data: "settle_debt:1" }],
            [{ text: "📊 Dashboard", web_app: { url: "https://x" } }]
        ]);
    });

    it("removes the keyboard entirely when only navigation was left", () => {
        const out = withoutNavigationButtons({ text: "x", parse_mode: "Markdown", reply_markup: { inline_keyboard: [[{ text: "🏠", callback_data: "hub" }]] } });
        expect(out).toEqual({ text: "x", parse_mode: "Markdown" });
    });

    it("leaves payloads without inline keyboards untouched", () => {
        const payload = { chat_id: 1, text: "hi" };
        expect(withoutNavigationButtons(payload)).toBe(payload);
    });
});
