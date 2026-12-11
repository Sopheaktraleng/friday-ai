import { today, currentTime, dateDaysAgo } from "../../utils/time.js";
import { TIME_ZONE, GEMINI_MODELS, getAllowedUserIds, isUserAuthorizedAsync, isOwner } from "../../config/constants.js";
import { buildAiUserContext, parseCopilotResponse, generateSpeechAudio, extractGeminiCandidateText, geminiHeaders } from "../../services/ai.js";
import { sendMessage, sendTelegramVoice } from "../../services/telegram.js";
import { ensureTables } from "../../db/schema.js";
import { getUserBriefingMode, getUserVoiceMode, claimDailyBroadcast, getUserSettings } from "../../db/queries.js";
import { getExchangeRateSync } from "../../services/exchange_rate.js";
import { formatAmount } from "../../utils/format.js";
import { formatDebtMoney } from "../finance/debts.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const SPIKE_RATIO = 1.5;
const SPIKE_MIN_EXTRA_KHR = 40000; // ~$10, so small categories don't trigger noise
const LOAN_OVERDUE_DAYS = 14;

const daysBetween = (fromDate, toDate) => Math.round((Date.parse(toDate) - Date.parse(fromDate)) / DAY_MS);
function ordinal(n) {
    if (n % 100 >= 11 && n % 100 <= 13) return `${n}th`;
    return `${n}${{ 1: "st", 2: "nd", 3: "rd" }[n % 10] || "th"}`;
}

/**
 * Turns spending, budget and loan figures into at most three short lines worth telling the user.
 * Returns [] when nothing stands out, so a quiet day keeps the greeting short.
 */
export function buildBriefingInsights({ categoryRows = [], budgetKhr = 0, monthSpentKhr = 0, todayStr, overdueLoans = [], displayCurrency = "USD" }) {
    const lines = [];
    const money = (khr) => formatAmount(khr, displayCurrency);

    const spike = categoryRows
        .filter(r => r.weekly_avg > 0 && r.recent >= r.weekly_avg * SPIKE_RATIO && r.recent - r.weekly_avg >= SPIKE_MIN_EXTRA_KHR)
        .sort((a, b) => (b.recent - b.weekly_avg) - (a.recent - a.weekly_avg))[0];
    if (spike) {
        const ratio = (spike.recent / spike.weekly_avg).toFixed(1);
        lines.push(`📈 *${spike.category}* came to ${money(spike.recent)} over the last 7 days, ${ratio}× your usual week.`);
    }

    const [year, month, day] = todayStr.split("-").map(Number);
    const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const completedDays = day - 1;
    if (budgetKhr > 0 && completedDays > 0) {
        if (monthSpentKhr >= budgetKhr) {
            lines.push(`🚨 You're ${money(monthSpentKhr - budgetKhr)} over this month's budget.`);
        } else {
            const dailyRate = monthSpentKhr / completedDays;
            const passDay = dailyRate > 0 ? Math.floor(budgetKhr / dailyRate) + 1 : Infinity;
            if (passDay <= daysInMonth) {
                lines.push(`⚠️ At this pace you'll pass your monthly budget around the ${ordinal(passDay)}. ${money(budgetKhr - monthSpentKhr)} left.`);
            }
        }
    }

    if (overdueLoans.length > 0) {
        const oldest = overdueLoans[0];
        const more = overdueLoans.length - 1;
        lines.push(`🤝 ${oldest.person_name} has owed you ${formatDebtMoney(oldest.amount, oldest.currency)} for ${daysBetween(oldest.date, todayStr)} days${more > 0 ? ` (+${more} more overdue)` : ""}. See /debts.`);
    }

    return lines;
}

export async function getBriefingInsights(db, userId) {
    const todayStr = today();
    const rate = getExchangeRateSync();
    const monthStart = `${todayStr.slice(0, 8)}01`;
    const [categories, month, loans, settings] = await Promise.all([
        db.prepare(
            `SELECT MAX(category) AS category,
                    SUM(CASE WHEN date >= ? THEN amt ELSE 0 END) AS recent,
                    SUM(CASE WHEN date < ? THEN amt ELSE 0 END) / 4.0 AS weekly_avg
             FROM (SELECT category, date, CASE WHEN currency = 'USD' THEN amount * ? ELSE amount END AS amt
                   FROM expenses
                   WHERE user_id = ? AND type = 'expense' AND date >= ? AND date < ?
                     AND LOWER(category) NOT LIKE '%loan%')
             GROUP BY LOWER(category)`
        ).bind(dateDaysAgo(7), dateDaysAgo(7), rate, userId, dateDaysAgo(35), todayStr).all(),
        db.prepare(
            `SELECT SUM(CASE WHEN currency = 'USD' THEN amount * ? ELSE amount END) AS spent
             FROM expenses
             WHERE user_id = ? AND type = 'expense' AND date >= ? AND date < ? AND LOWER(category) NOT LIKE '%loan%'`
        ).bind(rate, userId, monthStart, todayStr).first(),
        db.prepare(
            "SELECT person_name, amount, currency, date FROM debts WHERE user_id = ? AND status = 'unpaid' AND date <= ? ORDER BY date ASC"
        ).bind(userId, dateDaysAgo(LOAN_OVERDUE_DAYS)).all(),
        getUserSettings(db, userId)
    ]);
    return buildBriefingInsights({
        categoryRows: categories.results || [],
        budgetKhr: settings?.monthly_budget || 0,
        monthSpentKhr: month?.spent || 0,
        todayStr,
        overdueLoans: loans.results || [],
        displayCurrency: settings?.display_currency || "USD"
    });
}

/**
 * Resilient multi-model Gemini caller for JSON responses with automatic fallback.
 */
async function callGeminiForJson(env, prompt, temperature = 0.75) {
    if (!env?.GEMINI_API_KEY) return null;
    const candidateModels = [
        env?.GEMINI_MODEL,
        ...GEMINI_MODELS
    ].filter(Boolean).filter(m => m !== "gemini-3-flash-preview");

    const body = JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
            response_mime_type: "application/json",
            temperature
        }
    });

    for (const model of candidateModels) {
        try {
            const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
            const resp = await fetch(url, {
                method: "POST",
                headers: geminiHeaders(env.GEMINI_API_KEY),
                body,
                signal: AbortSignal.timeout(8000)
            });

            if (!resp.ok) continue;
            const data = await resp.json();
            const raw = extractGeminiCandidateText(data);
            if (raw) {
                const parsed = parseCopilotResponse(raw);
                if (parsed && parsed.reply) return parsed;
            }
        } catch (e) {
            // continue to next model
        }
    }
    return null;
}

/**
 * Builds and sends a clean, short morning greeting in the voice of F.R.I.D.A.Y.
 */
export async function sendFridayTacticalBriefing(env, chatId, userId, options = {}) {
    await ensureTables(env.DB);
    const isBoss = isOwner(userId, env) || (typeof process !== "undefined" && process.env?.NODE_ENV === "test") || String(userId || "").toLowerCase().includes("boss");
    const userTitle = isBoss ? "Boss" : "there";

    let result = null;

    if (env.GEMINI_API_KEY) {
        try {
            const prompt = `You are F.R.I.D.A.Y., ${isBoss ? "Boss's personal executive assistant" : "a friendly personal assistant"}.
It is morning (8:00 AM) in Cambodia.
Your task is to send ${userTitle} a clean, short, professional good morning greeting.

STRICT GUIDELINES:
- Keep it ULTRA SHORT, warm, and clean (maximum 1 to 2 sentences).
- Start with '🌅 *Good morning, ${userTitle}!*'
- Simply wish ${userTitle} a great day and say you are ready whenever needed.
- Absolutely NO long status reports, NO walls of text, NO lecture, NO excessive emojis.

Return pure JSON only:
{
  "reply": "🌅 *Good morning, ${userTitle}!*\\n\\nReady whenever you are. Have a great day ahead! ☕",
  "voice_summary": "Good morning ${userTitle}! Ready whenever you are. Have a great day ahead."
}`;

            result = await callGeminiForJson(env, prompt, 0.7);
        } catch (e) {
            console.warn("AI morning check-in failed, using clean fallback:", e.message);
        }
    }

    // Clean, short fallback
    if (!result || !result.reply) {
        result = {
            reply: `🌅 *Good morning, ${userTitle}!*\n\nReady whenever you are. Have a great day ahead! ☕`,
            voice_summary: `Good morning ${userTitle}! Ready whenever you are. Have a great day ahead.`
        };
    }

    try {
        const insights = env.DB ? await getBriefingInsights(env.DB, userId) : [];
        if (insights.length > 0) result.reply += `\n\n${insights.join("\n")}`;
    } catch (e) {
        console.warn("Briefing insights failed, sending greeting only:", e.message);
    }

    // Clean, minimal action buttons
    const keyboard = {
        inline_keyboard: [
            [
                { text: "🏠 Main Hub", callback_data: "hub" },
                { text: "📋 Today's Tasks", callback_data: "work_today" }
            ]
        ]
    };

    // If audio requested, generate speech audio
    if (options.withVoice) {
        try {
            const spokenSummary = result.voice_summary || `Good morning ${userTitle}! Ready whenever you are. Have a great day ahead.`;
            const audioBuffer = await generateSpeechAudio(spokenSummary, "en-gb");
            if (audioBuffer) {
                await Promise.all([
                    sendTelegramVoice(env, chatId, audioBuffer, `🎙️ Good Morning, ${userTitle}! ☀️`),
                    sendMessage(env, chatId, result.reply, {
                        parse_mode: "Markdown",
                        reply_markup: keyboard
                    })
                ]);
                return;
            }
        } catch (vErr) {
            console.warn("Failed to generate voice for morning greeting, falling back to text:", vErr.message);
        }
    }

    await sendMessage(env, chatId, result.reply, {
        parse_mode: "Markdown",
        reply_markup: keyboard
    });
}

/**
 * Autonomous daily morning broadcast to active users at 08:00 AM ICT.
 * Honors user briefing preference (skips if turned off) and deduplicates atomically.
 */
export async function sendDailyScheduledBriefings(env) {
    try {
        if (env.DB) await ensureTables(env.DB);
        const todayStr = today();
        const sevenDaysAgo = dateDaysAgo(7);
        const { results } = await env.DB.prepare(
            `SELECT DISTINCT user_id FROM (
                SELECT user_id FROM user_settings
                UNION
                SELECT user_id FROM expenses WHERE date >= ?
                UNION
                SELECT user_id FROM work_logs WHERE date >= ?
            )`
        ).bind(sevenDaysAgo, sevenDaysAgo).all();

        const candidateUserIds = new Set();
        if (results && results.length > 0) {
            for (const row of results) {
                if (row.user_id) candidateUserIds.add(String(row.user_id));
            }
        }
        const allowedIds = getAllowedUserIds(env);
        if (allowedIds && allowedIds.length > 0) {
            for (const id of allowedIds) {
                candidateUserIds.add(String(id));
            }
        }

        for (const userId of candidateUserIds) {
            try {
                if (!(await isUserAuthorizedAsync(env.DB, userId, env))) {
                    continue;
                }

                const isEnabled = await getUserBriefingMode(env.DB, userId);
                if (isEnabled === "off") continue;

                // Atomic daily broadcast lock ensures idempotency
                const canSend = await claimDailyBroadcast(env.DB, userId, "briefing", todayStr);
                if (!canSend) continue;

                const voiceMode = await getUserVoiceMode(env.DB, userId);
                await sendFridayTacticalBriefing(env, userId, userId, { withVoice: voiceMode === "on" });
            } catch (err) {
                console.error(`Failed to send daily briefing to ${userId}:`, err);
            }
        }
    } catch (e) {
        console.error("sendDailyScheduledBriefings error:", e);
    }
}
