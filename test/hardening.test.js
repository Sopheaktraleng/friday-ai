import { describe, it, expect, vi, afterEach } from "vitest";
import { csvCell, buildLedgerCsv } from "../src/utils/format.js";
import { deleteExpenseById, deleteDebt } from "../src/db/queries.js";
import { geminiHeaders } from "../src/services/ai.js";
import { consumeAiQuota, enforceAiQuota, DEFAULT_GUEST_AI_DAILY_LIMIT } from "../src/services/ai_quota.js";
import { notifyOwnerOfError } from "../src/services/alerts.js";
import { handlePdfDocument, MAX_SCAN_FILE_BYTES } from "../src/modules/finance/scanner.js";

const OWNER = "849550186";

afterEach(() => {
    vi.restoreAllMocks();
});

/** Mock D1 that records every statement and runs them through batch(). */
function recordingDb({ firstRow = null, batch = true } = {}) {
    const statements = [];
    const db = {
        prepare: vi.fn(sql => {
            const stmt = {
                sql,
                args: [],
                bind: vi.fn((...args) => { stmt.args = args; return stmt; }),
                first: vi.fn().mockResolvedValue(firstRow),
                run: vi.fn().mockResolvedValue({ meta: { changes: 1 } }),
                all: vi.fn().mockResolvedValue({ results: [] })
            };
            statements.push(stmt);
            return stmt;
        })
    };
    if (batch) {
        db.batch = vi.fn(async stmts => stmts.map(() => ({ meta: { changes: 1 } })));
    }
    return { db, statements };
}

describe("CSV export", () => {
    it("neutralises cells that spreadsheets would run as formulas", () => {
        expect(csvCell("=HYPERLINK(\"http://x\")")).toBe("\"'=HYPERLINK(\"\"http://x\"\")\"");
        expect(csvCell("+1")).toBe("\"'+1\"");
        expect(csvCell("@SUM(A1)")).toBe("\"'@SUM(A1)\"");
        expect(csvCell("Coffee")).toBe("\"Coffee\"");
        expect(csvCell(null)).toBe("\"\"");
    });

    it("includes merchant and note columns and a UTF-8 BOM for Khmer text", () => {
        const csv = buildLedgerCsv([
            { date: "2026-12-07", type: "expense", category: "ម្ហូប", amount: 5, currency: "USD", merchant: "Brown", note: "-lunch", created_at: "x" }
        ]);
        expect(csv.startsWith("﻿Date,Type,Category,Amount,Currency,Merchant,Note,Created At\n")).toBe(true);
        expect(csv).toContain("\"ម្ហូប\",5,\"USD\",\"Brown\",\"'-lunch\"");
    });
});

describe("Deleting ledger entries keeps loans consistent", () => {
    it("deleteExpenseById cancels/unlinks loans and deletes the entry in one atomic batch", async () => {
        const { db } = recordingDb({ firstRow: { id: 77, amount: 25, category: "Loan", type: "expense", currency: "USD", date: "2026-12-07" } });

        const deleted = await deleteExpenseById(db, "u1", 77);

        expect(deleted.id).toBe(77);
        expect(db.batch).toHaveBeenCalledTimes(1);
        const sqls = db.batch.mock.calls[0][0].map(s => s.sql);
        expect(sqls[0]).toContain("DELETE FROM debts WHERE user_id = ? AND status = 'unpaid' AND expense_id = ?");
        expect(sqls[1]).toContain("UPDATE debts SET expense_id = NULL");
        expect(sqls[2]).toContain("SET status = 'unpaid', settled_at = NULL, repayment_id = NULL");
        expect(sqls[3]).toContain("DELETE FROM expenses");
        expect(db.batch.mock.calls[0][0][0].args).toEqual(["u1", 77]);
    });

    it("deleteDebt removes the loan and both linked ledger entries atomically", async () => {
        const { db } = recordingDb({ firstRow: { id: 5, user_id: "u1", expense_id: 10, repayment_id: 11 } });

        expect(await deleteDebt(db, "u1", 5)).toBe(true);

        expect(db.batch).toHaveBeenCalledTimes(1);
        const stmts = db.batch.mock.calls[0][0];
        expect(stmts.map(s => s.sql)).toEqual([
            "DELETE FROM debts WHERE id = ? AND user_id = ?",
            "DELETE FROM expenses WHERE user_id = ? AND id = ?",
            "DELETE FROM expenses WHERE user_id = ? AND id = ?"
        ]);
        expect(stmts.slice(1).map(s => s.args[1])).toEqual([10, 11]);
    });
});

describe("Gemini API key", () => {
    it("is sent as a header, not in the URL", () => {
        expect(geminiHeaders("k123")).toEqual({ "Content-Type": "application/json", "x-goog-api-key": "k123" });
    });
});

describe("Guest AI daily limit", () => {
    const quotaDb = value => ({
        prepare: vi.fn(() => ({ bind: vi.fn(() => ({ first: vi.fn().mockResolvedValue({ value: String(value) }) })) }))
    });

    it("never limits the owner and does not touch D1 for them", async () => {
        const db = quotaDb(999);
        const res = await consumeAiQuota({ DB: db }, OWNER);
        expect(res.allowed).toBe(true);
        expect(db.prepare).not.toHaveBeenCalled();
    });

    it("allows a guest up to the limit and blocks after it", async () => {
        expect((await consumeAiQuota({ DB: quotaDb(DEFAULT_GUEST_AI_DAILY_LIMIT) }, "guest")).allowed).toBe(true);
        expect((await consumeAiQuota({ DB: quotaDb(DEFAULT_GUEST_AI_DAILY_LIMIT + 1) }, "guest")).allowed).toBe(false);
    });

    it("respects GUEST_AI_DAILY_LIMIT from env", async () => {
        const res = await consumeAiQuota({ DB: quotaDb(6), GUEST_AI_DAILY_LIMIT: "5" }, "guest");
        expect(res).toEqual({ allowed: false, used: 6, limit: 5 });
    });

    it("fails open when D1 errors", async () => {
        const db = { prepare: vi.fn(() => { throw new Error("D1 down"); }) };
        expect((await consumeAiQuota({ DB: db }, "guest")).allowed).toBe(true);
    });

    it("tells the guest when the limit is reached", async () => {
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ ok: true })));
        const ok = await enforceAiQuota({ DB: quotaDb(31), TELEGRAM_BOT_TOKEN: "t" }, 42, "guest");
        expect(ok).toBe(false);
        expect(JSON.parse(fetchSpy.mock.calls[0][1].body).text).toContain("Daily AI limit reached");
    });
});

describe("Owner error alerts", () => {
    const alertDb = changes => ({
        prepare: vi.fn(() => ({ bind: vi.fn(() => ({ run: vi.fn().mockResolvedValue({ meta: { changes } }) })) }))
    });

    it("messages the owner when the alert slot is free", async () => {
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ ok: true })));
        const sent = await notifyOwnerOfError({ DB: alertDb(1), TELEGRAM_BOT_TOKEN: "t" }, "webhook", new Error("boom"), { kind: "message", userId: 7 });

        expect(sent).toBe(true);
        const payload = JSON.parse(fetchSpy.mock.calls[0][1].body);
        expect(payload.chat_id).toBe(OWNER);
        expect(payload.text).toContain("Where: webhook");
        expect(payload.text).toContain("Error: boom");
    });

    it("stays quiet when an alert was already sent in the window", async () => {
        const fetchSpy = vi.spyOn(globalThis, "fetch");
        const sent = await notifyOwnerOfError({ DB: alertDb(0), TELEGRAM_BOT_TOKEN: "t" }, "webhook", new Error("boom"));
        expect(sent).toBe(false);
        expect(fetchSpy).not.toHaveBeenCalled();
    });
});

describe("Scanner file size limit", () => {
    it("rejects an oversized PDF before downloading it", async () => {
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ ok: true, result: {} })));
        const message = {
            chat: { id: 1 },
            from: { id: Number(OWNER) },
            document: { file_id: "f", file_name: "big.pdf", file_size: MAX_SCAN_FILE_BYTES + 1 }
        };

        await handlePdfDocument(message, { TELEGRAM_BOT_TOKEN: "t" }, "https://x");

        const urls = fetchSpy.mock.calls.map(c => String(c[0]));
        expect(urls.some(u => u.includes("getFile"))).toBe(false);
        expect(JSON.parse(fetchSpy.mock.calls[0][1].body).text).toContain("File too large");
    });
});

describe("Deep Thought only on /think", () => {
    // D1 batch result order used by buildAiUserContext; slot 10 is recent chat history
    const contextDbWithHistory = history => ({
        batch: vi.fn().mockResolvedValue(
            Array.from({ length: 12 }, (_, i) => ({ results: i === 10 ? history : [] }))
        ),
        prepare: vi.fn(() => ({
            bind: vi.fn(() => ({
                run: vi.fn().mockResolvedValue({ meta: { changes: 1 } }),
                first: vi.fn().mockResolvedValue(null),
                all: vi.fn().mockResolvedValue({ results: [] })
            }))
        }))
    });

    const sentTexts = fetchSpy => fetchSpy.mock.calls
        .map(c => { try { return JSON.parse(c[1]?.body || "{}").text; } catch { return undefined; } })
        .filter(Boolean);

    it("answers a plain message normally right after a Deep Thought reply", async () => {
        const { handleAiCopilotQuery } = await import("../src/modules/copilot/handler.js");
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ ok: true, result: {} })));
        const db = contextDbWithHistory([
            { id: 1, role: "user", content: "/think plan my month" },
            { id: 2, role: "model", content: "🧠 *F.R.I.D.A.Y. Deep Thought*\n\nHere is the plan, Boss." }
        ]);

        await handleAiCopilotQuery({ DB: db, TELEGRAM_BOT_TOKEN: "t" }, 1, OWNER, "hi", { id: Number(OWNER), first_name: "Boss" });

        const texts = sentTexts(fetchSpy);
        expect(texts.length).toBeGreaterThan(0);
        expect(texts.some(t => t.includes("Deep Thought"))).toBe(false);
    });

    it("still uses Deep Thought when /think is requested", async () => {
        const { handleAiCopilotQuery } = await import("../src/modules/copilot/handler.js");
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ ok: true, result: {} })));

        await handleAiCopilotQuery({ DB: contextDbWithHistory([]), TELEGRAM_BOT_TOKEN: "t" }, 1, OWNER, "plan my month", { id: Number(OWNER), first_name: "Boss" }, null, false, true);

        expect(sentTexts(fetchSpy).some(t => t.includes("Deep Thought"))).toBe(true);
    });
});
