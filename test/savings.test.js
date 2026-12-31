import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { handleMessage } from "../src/handlers/message.js";
import { handleCallback } from "../src/handlers/callback.js";
import { parseSavings, sendDueSavingsPrompts } from "../src/modules/savings/handler.js";

const OWNER = "849550186";
let sqlite, env, sent;

const at = (date) => vi.setSystemTime(new Date(`${date}T01:00:00Z`)); // 8:00 AM in Cambodia
const say = (text) => handleMessage({ text, chat: { id: 1, type: "private" }, from: { id: Number(OWNER) } }, env, "");
const tap = (data, from = OWNER) => handleCallback({ id: "c", data, from: { id: Number(from) }, message: { chat: { id: 1 }, message_id: 1 } }, env, "");
const rows = (table) => sqlite.prepare(`SELECT * FROM ${table}`).all();
const last = () => sent.filter(m => m.text).at(-1);

beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    at("2026-12-15");
    // Real SQLite with the real migrations, so the SQL itself is tested
    sqlite = new DatabaseSync(":memory:");
    for (const f of ["0001_initial_schema.sql", "0002_savings.sql"]) sqlite.exec(fs.readFileSync(`migrations/${f}`, "utf8"));
    const prepare = (sql) => {
        let args = [];
        const stmt = {
            bind: (...a) => { args = a; return stmt; },
            first: async () => sqlite.prepare(sql).get(...args) ?? null,
            all: async () => ({ results: sqlite.prepare(sql).all(...args) }),
            run: async () => ({ meta: { changes: Number(sqlite.prepare(sql).run(...args).changes) } })
        };
        return stmt;
    };
    env = { DB: { prepare }, TELEGRAM_BOT_TOKEN: "t" };
    sent = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
        sent.push(JSON.parse(init.body));
        return Response.json({ ok: true, result: { message_id: 1 } });
    });
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("Savings kept by someone", () => {
    it.each([
        ["200$ mother", { person: "Mother", amount: 200, currency: "USD", date: "2026-12-15", monthly: false }],
        ["I gave my mom $200 yesterday", { person: "Mother", amount: 200, date: "2026-12-14" }],
        ["sent 200 dollars to my mother for medicine", { person: "Mother", amount: 200, currency: "USD", note: "medicine" }],
        ["gave mother 200$ on 1st nov", { person: "Mother", amount: 200, date: "2026-11-01" }],
        ["give dad 400,000 riel", { person: "Father", amount: 400000, currency: "KHR" }],
        ["save 200$ with mother", { person: "Mother", amount: 200 }],
        ["got back 100$ from my mother", { person: "Mother", amount: -100, currency: "USD" }],
        ["I got 100$ back from mom yesterday", { person: "Mother", amount: -100, date: "2026-12-14" }],
        ["mother gave me back 100$", { person: "Mother", amount: -100 }],
        ["i give my mother 200$ every month", { person: "Mother", amount: 200, monthly: true, day: 15 }],
        ["give mother 200$ every month on the 1st", { person: "Mother", amount: 200, monthly: true, day: 1 }]
    ])("reads %s", (text, expected) => expect(parseSavings(text)).toMatchObject(expected));

    it.each(["5 coffee", "mom gave me 200$", "gave the driver 5$", "remind me to give mom 200$", "5$ mom gift", "gave my brother 5$", "got 20$ back from bob", "save 500$ for laptop", "gave back 50$ to mother",
        "should I give mother 200$?", "lent 20$ to dara", "undo", "give mother 200$ monthly on the 45th"
    ])("leaves %s to other features", (text) => expect(parseSavings(text)).toBeNull());

    it("records savings without touching expenses, and shows totals", async () => {
        await say("gave my mother 200$");
        await say("/save 50 Dara");
        expect(rows("savings").map(s => [s.person, s.amount])).toEqual([["Mother", 200], ["Dara", 50]]);
        expect(rows("expenses")).toEqual([]);

        await say("how much is my mother keeping for me?");
        expect(last().text).toContain("<b>Mother</b>: $200.00");

        await tap("sav_del:1", "111"); // not an authorized user
        expect(rows("savings")).toHaveLength(2);
        await tap("sav_del:1");
        expect(rows("savings")).toHaveLength(1);
    });

    it("tracks what is left to get back and refuses to go below zero", async () => {
        await say("gave my mother 200$");
        await say("got back 50$ from mother");
        expect(last().text).toContain("To get back: <b>$150.00</b>");
        await say("/save back 500 mother");
        expect(last().text).toContain("Not recorded");
        expect(rows("savings").map(s => s.amount)).toEqual([200, -50]);
        await say("/save");
        expect(last().text).toContain("<b>Mother</b>: $150.00 (saved $200.00, took back $50.00)");
        expect(rows("expenses")).toEqual([]);
    });

    it("asks once a month and records only on confirmation, once", async () => {
        await say("give mother 200$ every month on the 1st");
        await sendDueSavingsPrompts(env); // the 1st already passed in December
        expect(sent).toHaveLength(1);

        at("2027-01-01");
        await sendDueSavingsPrompts(env);
        await sendDueSavingsPrompts(env);
        expect(sent).toHaveLength(2);
        expect(rows("savings")).toEqual([]);

        const { callback_data } = last().reply_markup.inline_keyboard[0][0];
        await tap(callback_data);
        await tap(callback_data);
        expect(rows("savings")).toMatchObject([{ person: "Mother", amount: 200, date: "2027-01-01", plan_month: "2027-01" }]);
        expect(rows("expenses")).toEqual([]);
    });

    it("asks on the last day of shorter months, and not when already logged or stopped", async () => {
        await say("give mother 200$ every month on the 31st");
        await tap("sav_log:1:2026-12");
        at("2026-12-31");
        const before = sent.length;
        await sendDueSavingsPrompts(env);
        expect(sent).toHaveLength(before);

        at("2027-02-28");
        await sendDueSavingsPrompts(env);
        expect(last().text).toContain("due");

        await tap("sav_stop:1");
        at("2027-03-31");
        const stopped = sent.length;
        await sendDueSavingsPrompts(env);
        expect(sent).toHaveLength(stopped);
        expect(rows("savings")).toHaveLength(1);
    });
});
