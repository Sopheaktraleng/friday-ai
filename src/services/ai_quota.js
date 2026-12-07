import { isOwner } from "../config/constants.js";
import { today } from "../utils/time.js";
import { sendMessage } from "./telegram.js";

export const DEFAULT_GUEST_AI_DAILY_LIMIT = 30;

export function getGuestAiDailyLimit(env = {}) {
    const n = parseInt(env?.GUEST_AI_DAILY_LIMIT, 10);
    return Number.isFinite(n) && n > 0 ? n : DEFAULT_GUEST_AI_DAILY_LIMIT;
}

/**
 * Counts one AI request against a guest's daily allowance. The owner is never limited.
 * The counter lives in system_config under `ai_quota:<user>:<date>` (pruned by the daily
 * cleanup) and is incremented atomically. Fails open: if D1 is unavailable the request is allowed.
 *
 * @returns {Promise<{allowed: boolean, used: number, limit: number}>}
 */
export async function consumeAiQuota(env, userId) {
    const limit = getGuestAiDailyLimit(env);
    if (!userId || isOwner(userId, env) || !env?.DB) {
        return { allowed: true, used: 0, limit };
    }

    try {
        const row = await env.DB.prepare(
            `INSERT INTO system_config (key, value, updated_at)
             VALUES (?, '1', CURRENT_TIMESTAMP)
             ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1, updated_at = CURRENT_TIMESTAMP
             RETURNING value`
        ).bind(`ai_quota:${userId}:${today()}`).first();

        const used = parseInt(row?.value, 10);
        if (!Number.isFinite(used)) return { allowed: true, used: 0, limit };
        return { allowed: used <= limit, used, limit };
    } catch (e) {
        console.warn("consumeAiQuota warning (allowing request):", e?.message);
        return { allowed: true, used: 0, limit };
    }
}

/**
 * Checks the quota and, when it is used up, tells the guest. Returns true if the AI request may go ahead.
 */
export async function enforceAiQuota(env, chatId, userId) {
    const { allowed, limit } = await consumeAiQuota(env, userId);
    if (allowed) return true;

    await sendMessage(
        env,
        chatId,
        `⏳ *Daily AI limit reached*\n\nYou've used all ${limit} AI requests for today. The limit resets at midnight (Cambodia time).\n\nLogging expenses, tasks and reminders with normal commands still works.`,
        {
            parse_mode: "Markdown",
            reply_markup: { inline_keyboard: [[{ text: "🏠 Main Hub", callback_data: "hub" }]] }
        }
    ).catch(() => {});
    return false;
}
