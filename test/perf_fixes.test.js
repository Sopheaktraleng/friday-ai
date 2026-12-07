import { describe, it, expect, vi, afterEach } from "vitest";
import { monthRange } from "../src/utils/time.js";
import { runQueryBatch, summarizeLedgerRows } from "../src/db/queries.js";
import {
    getExchangeRate,
    setExchangeRateInMemory,
    resetExchangeRateCacheForTest,
    EXCHANGE_RATE_CACHE_TTL_MS
} from "../src/services/exchange_rate.js";
import { callOpenAiCompatibleApi } from "../src/services/ai.js";
import worker from "../src/worker.js";

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetExchangeRateCacheForTest();
});

describe("monthRange", () => {
    it("returns [first day, first day of next month)", () => {
        expect(monthRange("2026-11")).toEqual(["2026-11-01", "2026-12-01"]);
    });

    it("rolls December over into the next year", () => {
        expect(monthRange("2026-12")).toEqual(["2026-12-01", "2027-01-01"]);
    });

    it("covers the same dates as the old LIKE 'YYYY-MM%' filter", () => {
        const [start, end] = monthRange("2026-02");
        const inMonth = d => d >= start && d < end;
        expect(inMonth("2026-02-01")).toBe(true);
        expect(inMonth("2026-02-28")).toBe(true);
        expect(inMonth("2026-01-31")).toBe(false);
        expect(inMonth("2026-03-01")).toBe(false);
    });
});

describe("runQueryBatch", () => {
    it("uses a single db.batch round-trip when available", async () => {
        const batch = vi.fn().mockResolvedValue([{ results: [{ a: 1 }] }, { results: [] }]);
        const out = await runQueryBatch({ batch }, [{}, {}]);
        expect(batch).toHaveBeenCalledTimes(1);
        expect(out).toEqual([{ results: [{ a: 1 }] }, { results: [] }]);
    });

    it("falls back to parallel .all() when batch is missing", async () => {
        const stmt = rows => ({ all: vi.fn().mockResolvedValue({ results: rows }) });
        const out = await runQueryBatch({}, [stmt([{ x: 1 }]), stmt(undefined)]);
        expect(out).toEqual([{ results: [{ x: 1 }] }, { results: [] }]);
    });
});

describe("summarizeLedgerRows", () => {
    it("converts USD to KHR with the active rate", () => {
        setExchangeRateInMemory(4100);
        const s = summarizeLedgerRows([
            { type: "income", currency: "USD", total: 10 },
            { type: "expense", currency: "KHR", total: 4100 }
        ]);
        expect(s.totalIncomeInKhr).toBe(41000);
        expect(s.balanceKhr).toBe(36900);
    });
});

describe("exchange rate cache TTL", () => {
    const dbWithRate = rate => ({
        prepare: vi.fn(() => ({
            first: vi.fn().mockResolvedValue({ value: JSON.stringify({ rate, source: "NBC" }) })
        }))
    });

    it("serves the cached rate inside the TTL without touching D1", async () => {
        setExchangeRateInMemory(4050);
        const db = dbWithRate(4200);
        expect(await getExchangeRate(db)).toBe(4050);
        expect(db.prepare).not.toHaveBeenCalled();
    });

    it("re-reads D1 once the cached rate is older than the TTL", async () => {
        vi.useFakeTimers();
        setExchangeRateInMemory(4050);
        vi.advanceTimersByTime(EXCHANGE_RATE_CACHE_TTL_MS + 1);
        expect(await getExchangeRate(dbWithRate(4200))).toBe(4200);
    });
});

describe("AI deadline", () => {
    it("callOpenAiCompatibleApi makes no request once the deadline has passed", async () => {
        const fetchSpy = vi.spyOn(globalThis, "fetch");
        const res = await callOpenAiCompatibleApi({
            apiKey: "k",
            models: ["a", "b", "c"],
            messages: [],
            deadlineAt: Date.now() - 1
        });
        expect(res).toBeNull();
        expect(fetchSpy).not.toHaveBeenCalled();
    });
});

describe("scheduled daily jobs window", () => {
    const makeDb = ({ alreadyClaimed }) => {
        const runs = [];
        const db = {
            batch: vi.fn().mockResolvedValue([]),
            prepare: vi.fn(sql => ({
                bind: vi.fn((...args) => ({
                    all: vi.fn().mockResolvedValue({ results: [] }),
                    first: vi.fn().mockImplementation(async () => {
                        if (sql.includes("FROM daily_broadcast_logs")) {
                            return alreadyClaimed && args[0] === "system" ? { 1: 1 } : null;
                        }
                        return null;
                    }),
                    run: vi.fn().mockImplementation(async () => {
                        runs.push({ sql, args });
                        return { meta: { changes: 1 } };
                    })
                })),
                all: vi.fn().mockResolvedValue({ results: [] }),
                first: vi.fn().mockResolvedValue(null)
            }))
        };
        return { db, runs };
    };

    it("runs the daily jobs on a late minute tick inside the 01:00–01:14 UTC window", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-12-08T01:07:00Z"));
        vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ ok: true, result: {} })));
        const { db, runs } = makeDb({ alreadyClaimed: false });

        await worker.scheduled({ cron: "* * * * *" }, { DB: db, TELEGRAM_BOT_TOKEN: "t", ALLOWED_USER_IDS: "1" });

        const claim = runs.find(r => r.sql.includes("INSERT OR IGNORE INTO daily_broadcast_logs") && r.args[0] === "system");
        expect(claim?.args.slice(1)).toEqual(["daily_jobs", "2026-12-08"]);
        expect(db.batch).toHaveBeenCalled(); // TTL cleanup batch ran
    });

    it("skips the daily jobs when they already ran today", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-12-08T01:08:00Z"));
        vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ ok: true, result: {} })));
        const { db } = makeDb({ alreadyClaimed: true });

        await worker.scheduled({ cron: "* * * * *" }, { DB: db, TELEGRAM_BOT_TOKEN: "t", ALLOWED_USER_IDS: "1" });

        expect(db.batch).not.toHaveBeenCalled();
    });

    it("does nothing daily outside the window", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-12-08T01:20:00Z"));
        const { db, runs } = makeDb({ alreadyClaimed: false });

        await worker.scheduled({ cron: "* * * * *" }, { DB: db, TELEGRAM_BOT_TOKEN: "t", ALLOWED_USER_IDS: "1" });

        expect(runs.some(r => r.args[0] === "system")).toBe(false);
    });
});

describe("dashboard caching", () => {
    it("returns 304 when the browser already has the current page", async () => {
        const first = await worker.fetch(new Request("https://x.dev/dashboard"), {}, {});
        const etag = first.headers.get("ETag");
        expect(etag).toMatch(/^W\/"[0-9a-f]+"$/);

        const second = await worker.fetch(new Request("https://x.dev/dashboard", { headers: { "If-None-Match": etag } }), {}, {});
        expect(second.status).toBe(304);
    });
});
