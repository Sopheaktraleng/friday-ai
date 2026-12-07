import { OWNER_USER_ID } from "../config/constants.js";
import { sendMessage } from "./telegram.js";

// At most one alert per window, shared across all isolates through D1
export const ERROR_ALERT_WINDOW_MINUTES = 10;

/**
 * Atomically claims the alert slot: succeeds only if no alert was sent in the last window.
 * Without a DB it allows the alert (and relies on the caller's rarity).
 */
async function claimAlertSlot(db) {
    if (!db) return true;
    try {
        const res = await db.prepare(
            `INSERT INTO system_config (key, value, updated_at)
             VALUES ('last_error_alert', ?, CURRENT_TIMESTAMP)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
             WHERE system_config.updated_at < datetime('now', '-${ERROR_ALERT_WINDOW_MINUTES} minutes')`
        ).bind(new Date().toISOString()).run();
        return (res?.meta?.changes ?? 0) > 0;
    } catch (_) {
        return false;
    }
}

/**
 * Sends the owner a short Telegram notice that something failed, throttled to one per
 * ERROR_ALERT_WINDOW_MINUTES. Never throws, and never includes what the user typed.
 *
 * @param {object} env - Worker env
 * @param {string} where - Short label of the failing path, e.g. "webhook" or "cron:reminders"
 * @param {unknown} error - The caught error
 * @param {object} [details] - Optional { userId, kind } to help find the failing request in logs
 */
export async function notifyOwnerOfError(env, where, error, details = {}) {
    try {
        if (!env?.TELEGRAM_BOT_TOKEN) return false;
        if (!(await claimAlertSlot(env.DB))) return false;

        const ownerChatId = String(env.OWNER_ID || env.OWNER_TELEGRAM_ID || OWNER_USER_ID).trim();
        const message = String(error?.message || error || "Unknown error").slice(0, 300);
        const lines = [
            "⚠️ F.R.I.D.A.Y. error alert",
            "",
            `Where: ${where}`,
            `Error: ${message}`
        ];
        if (details.kind) lines.push(`Update: ${details.kind}`);
        if (details.userId) lines.push(`User: ${details.userId}`);
        lines.push("", `Further errors are muted for ${ERROR_ALERT_WINDOW_MINUTES} min. Full details: Cloudflare dashboard → Workers → cashflow-bot → Logs.`);

        await sendMessage(env, ownerChatId, lines.join("\n"));
        return true;
    } catch (e) {
        console.warn("notifyOwnerOfError failed:", e?.message);
        return false;
    }
}
