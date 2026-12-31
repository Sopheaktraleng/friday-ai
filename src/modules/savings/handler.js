import { isUserAuthorizedAsync } from "../../config/constants.js";
import { sendMessage, safeEditOrSendMessage } from "../../services/telegram.js";
import { capitalize } from "../../utils/format.js";
import { today, monthPrefix } from "../../utils/time.js";
import { parseDateAndNote, formatDebtMoney, formatDebtDisplayDate } from "../finance/debts.js";

// Plain chat only recognises parents, so "gave my brother 5$" stays a normal expense; /save accepts any name
const KEEPERS = {
    mom: "Mother", mum: "Mother", mama: "Mother", mommy: "Mother", mother: "Mother",
    dad: "Father", papa: "Father", daddy: "Father", father: "Father", parents: "Parents"
};
const KEEPER_WORDS = Object.keys(KEEPERS).join("|");

const esc = (text) => String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const ordinal = (n) => `${n}${n >= 11 && n <= 13 ? "th" : { 1: "st", 2: "nd", 3: "rd" }[n % 10] || "th"}`;
const button = (text, callback_data) => [{ text, callback_data }];
const html = (rows = []) => ({ parse_mode: "HTML", reply_markup: { inline_keyboard: rows } });

/**
 * Parses "gave my mother 200$ yesterday", "give mother 200$ every month on the 5th" or "got back 100$ from mother".
 * Returns null, { show: true }, or { person, amount, currency, date, note, monthly, day }; amount is negative when taken back.
 */
export function parseSavings(input, isCommand = false) {
    let text = input.replace(/^(?:hey\s+)?friday[,:]?\s+/i, "").trim();
    if (/^(?:my\s+)?savings$/i.test(text)) return { show: true };
    if (/^how much\b/i.test(text) && /\b(?:sav(?:e|ed|ing|ings)|ke(?:ep|eps|eping|pt)|hold(?:s|ing)?|g[ia]ven?|back)\b/i.test(text)
        && new RegExp(`\\b(?:${KEEPER_WORDS})\\b`, "i").test(text)) return { show: true };
    if (text.endsWith("?")) return null;
    text = text.replace(/[.!]+$/, "");

    const monthlyPattern = /\b(?:(?:every|each|per)\s+month|monthly)\b/i;
    const monthly = monthlyPattern.test(text);
    let day = Number(today().slice(8));
    let date = today();
    if (monthly) {
        text = text.replace(monthlyPattern, " ");
        const dayMatch = text.match(/\b(?:on\s+)?(?:the\s+)?(\d{1,2})(?:st|nd|rd|th)\b|\bon\s+(?:the\s+)?(\d{1,2})\b/i);
        if (dayMatch) {
            day = Number(dayMatch[1] || dayMatch[2]);
            if (day < 1 || day > 31) return null;
            text = text.replace(dayMatch[0], " ");
        }
    } else {
        const parsed = parseDateAndNote(text);
        date = parsed.date || date;
        text = parsed.date ? parsed.note || "" : text;
    }

    const amounts = [...text.matchAll(/(\$)?(\d[\d,]*(?:\.\d+)?)(k\b)?\s*(\$|usd\b|dollars?\b|៛|khr\b|riels?\b)?/gi)];
    if (amounts.length !== 1) return null;
    const [whole, prefix, digits, thousands, unit = ""] = amounts[0];
    const amount = Number(digits.replace(/,/g, "")) * (thousands ? 1000 : 1);
    if (!(amount > 0)) return null;
    const isUsd = prefix || /^(\$|usd|dollar)/i.test(unit);
    const currency = isUsd || (!unit && amount < 500) ? "USD" : "KHR";

    let rest = text.replace(whole, " ").replace(/\s+/g, " ").trim().replace(/^(?:i\s+)?(?:just\s+)?/i, "");
    // "got back … from mother", "mother gave me back …"; without "back" it could be ordinary income
    const takenBack = /\bback\b/i.test(rest) && /^(?:got|get|take|took|received|back)\b|\b(?:gave|returned|paid)\s+me\b/i.test(rest);
    rest = takenBack
        ? rest.replace(/\b(?:got|get|take|took|received|gave|returned|paid|me|back|from|my)\b/gi, " ").replace(/\s+/g, " ").trim()
        : rest.replace(/^(?:give|gave|send|sent|save|saved)\s+/i, "").replace(/^(?:(?:to|with)\s+)?(?:my\s+)?/i, "");
    if (takenBack && monthly) return null;
    const [, name, note] = rest.match(/^(.+?)(?:\s+for\s+(.+))?$/i) || [];
    const person = name && (KEEPERS[name.toLowerCase()] || (isCommand && /^[\p{L}\p{M}][\p{L}\p{M}' .-]{0,39}$/u.test(name) ? capitalize(name) : null));
    if (!person) return null;
    return { person, amount: takenBack ? -amount : amount, currency, date, note: note?.slice(0, 100) || null, monthly, day };
}

async function sendSavingsOverview(env, chatId, userId) {
    const [totals, recent, plans] = await Promise.all([
        env.DB.prepare(
            `SELECT person, currency, SUM(amount) AS total, SUM(MAX(amount, 0)) AS saved, SUM(MIN(amount, 0)) AS taken
             FROM savings WHERE user_id = ? GROUP BY person, currency ORDER BY person`
        ).bind(userId).all(),
        env.DB.prepare("SELECT person, amount, currency, date, note FROM savings WHERE user_id = ? ORDER BY date DESC, id DESC LIMIT 10").bind(userId).all(),
        env.DB.prepare("SELECT id, person, amount, currency, day FROM savings_plans WHERE user_id = ? ORDER BY day").bind(userId).all()
    ]);

    const sections = ["🏦 <b>Savings kept for you</b>\n<i>Separate from your expenses and balance</i>"];
    if (totals.results.length > 0) {
        sections.push("<b>To get back</b>\n" + totals.results.map(t =>
            `• <b>${esc(t.person)}</b>: ${formatDebtMoney(t.total, t.currency)}${t.taken < 0 ? ` (saved ${formatDebtMoney(t.saved, t.currency)}, took back ${formatDebtMoney(-t.taken, t.currency)})` : ""}`).join("\n"));
        sections.push("<b>Latest</b>\n" + recent.results.map(g =>
            `• ${formatDebtDisplayDate(g.date)}: ${esc(g.person)} ${g.amount < 0 ? "−" : "+"}${formatDebtMoney(Math.abs(g.amount), g.currency)}${g.note ? ` (${esc(g.note)})` : ""}`).join("\n"));
    } else {
        sections.push("Nothing recorded yet.");
    }
    if (plans.results.length > 0) {
        sections.push("<b>Every month</b>\n" + plans.results.map(p =>
            `• ${esc(p.person)} ${formatDebtMoney(p.amount, p.currency)} on the ${ordinal(p.day)}`).join("\n"));
    }
    sections.push("Save: <code>gave mother 200$</code>\nTake back: <code>got back 100$ from mother</code>\nMonthly: <code>give mother 200$ every month on the 1st</code>\nAnyone else: <code>/save 50 Dara</code>");
    await sendMessage(env, chatId, sections.join("\n\n"),
        html(plans.results.map(p => button(`🛑 Stop monthly ${p.person}`, `sav_stop:${p.id}`))));
}

/** Handles a parsed saving; null (an unreadable /save command) and { show } open the overview. */
export async function handleSavings(env, chatId, userId, saving) {
    if (!saving || saving.show) return sendSavingsOverview(env, chatId, userId);
    const { person, amount, currency, date, note, monthly, day } = saving;
    const money = formatDebtMoney(Math.abs(amount), currency);

    if (monthly) {
        // A due day that already passed this month starts next month; "Log this month" covers the current one
        const lastPrompt = day <= Number(today().slice(8)) ? monthPrefix() : "";
        const plan = await env.DB.prepare(
            `INSERT INTO savings_plans (user_id, person, amount, currency, day, last_prompt_month) VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(user_id, person) DO UPDATE SET amount = excluded.amount, currency = excluded.currency,
                 day = excluded.day, last_prompt_month = excluded.last_prompt_month
             RETURNING id`
        ).bind(userId, person, amount, currency, day, lastPrompt).first();
        await sendMessage(env, chatId,
            `🔁 <b>${esc(person)}: ${money} every month</b>\n\nI'll ask you on the ${ordinal(day)} at 8:00 AM. It's only recorded when you confirm.`,
            html([
                button("✅ Log this month now", `sav_log:${plan.id}:${monthPrefix()}`),
                button("🛑 Stop monthly", `sav_stop:${plan.id}`)
            ]));
        return;
    }

    const { held } = await env.DB.prepare(
        "SELECT COALESCE(SUM(amount), 0) AS held FROM savings WHERE user_id = ? AND person = ? AND currency = ?"
    ).bind(userId, person, currency).first();
    const newTotal = Math.round((held + amount) * 100) / 100;
    if (amount < 0 && newTotal < 0) {
        await sendMessage(env, chatId,
            `⚠️ Not recorded. ${esc(person)} is keeping ${formatDebtMoney(held, currency)}, so you can't take back ${money}.\n\nIf an earlier payment is missing, add it first: <code>/save 200 ${esc(person)} on 1st nov</code>`,
            html([button("📋 All savings", "sav_list")]));
        return;
    }

    const row = await env.DB.prepare(
        "INSERT INTO savings (user_id, person, amount, currency, date, note) VALUES (?, ?, ?, ?, ?, ?) RETURNING id"
    ).bind(userId, person, amount, currency, date, note).first();
    await sendMessage(env, chatId,
        `${amount < 0 ? `💵 <b>Took back ${money} from ${esc(person)}</b>` : `🏦 <b>Saved ${money} with ${esc(person)}</b>`}\n${formatDebtDisplayDate(date)}${note ? ` • ${esc(note)}` : ""}\n\nTo get back: <b>${formatDebtMoney(newTotal, currency)}</b>\n<i>Not counted in your expenses.</i>`,
        html([[...button("🗑 Remove", `sav_del:${row.id}`), ...button("📋 All savings", "sav_list")]]));
}

export async function handleSavingsCallback(env, chatId, userId, data, messageId) {
    const [action, id, month] = data.split(":");
    const reply = (text, rows) => safeEditOrSendMessage(env, chatId, messageId, text, html(rows));
    const listRow = button("📋 All savings", "sav_list");

    if (action === "sav_list") return sendSavingsOverview(env, chatId, userId);
    if (action === "sav_skip") return reply("⏭ Skipped this month. Nothing was recorded.", [listRow]);
    if (action === "sav_del") {
        await env.DB.prepare("DELETE FROM savings WHERE id = ? AND user_id = ?").bind(id, userId).run();
        return reply("🗑 Removed from your savings record.", [listRow]);
    }
    if (action === "sav_stop") {
        await env.DB.prepare("DELETE FROM savings_plans WHERE id = ? AND user_id = ?").bind(id, userId).run();
        return reply("🛑 Monthly saving stopped. Past records are kept.", [listRow]);
    }
    if (action === "sav_log") {
        // UNIQUE(plan_id, plan_month) makes a second tap a no-op
        const result = await env.DB.prepare(
            `INSERT OR IGNORE INTO savings (user_id, person, amount, currency, date, plan_id, plan_month)
             SELECT user_id, person, amount, currency, ?, id, ? FROM savings_plans WHERE id = ? AND user_id = ?`
        ).bind(today(), month, id, userId).run();
        return reply(result.meta.changes > 0
            ? "🏦 <b>Saved for this month.</b>\n<i>Not counted in your expenses.</i>"
            : "Nothing new recorded: this month is already logged, or the monthly plan was stopped.", [listRow]);
    }
}

/** Daily 8:00 AM job: asks about monthly saving that is due and not yet recorded this month. */
export async function sendDueSavingsPrompts(env) {
    const [year, month, day] = today().split("-").map(Number);
    const isLastDay = day === new Date(Date.UTC(year, month, 0)).getUTCDate();
    const thisMonth = monthPrefix();
    const { results } = await env.DB.prepare(
        `SELECT id, user_id, person, amount, currency FROM savings_plans p
         WHERE day <= ? AND last_prompt_month < ?
           AND NOT EXISTS (SELECT 1 FROM savings s WHERE s.plan_id = p.id AND s.plan_month = ?)`
    ).bind(isLastDay ? 31 : day, thisMonth, thisMonth).all(); // day 31 falls on the last day of shorter months

    for (const plan of results) {
        try {
            if (!(await isUserAuthorizedAsync(env.DB, plan.user_id, env))) continue;
            await sendMessage(env, plan.user_id,
                `🏦 <b>${esc(plan.person)}: ${formatDebtMoney(plan.amount, plan.currency)}</b>\n\nYour monthly saving is due. Did you hand it over?`,
                html([[...button("✅ Yes, log it", `sav_log:${plan.id}:${thisMonth}`), ...button("⏭ Skip", "sav_skip")]]));
            // Marked only after sending, so a failed message is retried the next day
            await env.DB.prepare("UPDATE savings_plans SET last_prompt_month = ? WHERE id = ?").bind(thisMonth, plan.id).run();
        } catch (err) {
            console.error(`Savings prompt failed for plan ${plan.id}:`, err);
        }
    }
}
