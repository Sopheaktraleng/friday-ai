import dashboardHtml from "./dashboard_html.js";
import { json } from "./utils/format.js";
import { timingSafeEqual } from "./utils/crypto.js";
import { wasUpdateProcessed, cleanupExpiredDatabaseRecords, claimDailyBroadcast } from "./db/queries.js";
import { today } from "./utils/time.js";
import { handleApiRequest } from "./handlers/api.js";
import { handleMessage } from "./handlers/message.js";
import { handleCallback } from "./handlers/callback.js";
import { sendDueSavingsPrompts } from "./modules/savings/handler.js";
import { processDueReminders } from "./modules/reminders/cron.js";
import { sendWeeklyScheduledReports } from "./modules/finance/views.js";
import { sendDailyScheduledBriefings } from "./modules/copilot/briefing.js";
import { sendMessage, answerCallback, syncBotCommands } from "./services/telegram.js";
import { isUserAuthorizedAsync } from "./config/constants.js";
import { getExchangeRate, syncExchangeRate } from "./services/exchange_rate.js";
import { extractAndSaveDailyFacts } from "./services/ai.js";
import { notifyOwnerOfError } from "./services/alerts.js";

let dashboardEtag = null;

/** Content hash of the bundled dashboard HTML, computed once per isolate. */
async function getDashboardEtag() {
    if (!dashboardEtag) {
        const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(dashboardHtml));
        const hex = Array.from(new Uint8Array(digest).slice(0, 12), b => b.toString(16).padStart(2, "0")).join("");
        // Weak validator: Cloudflare strips strong ETags from Worker responses
        dashboardEtag = `W/"${hex}"`;
    }
    return dashboardEtag;
}

/**
 * Safely processes Telegram updates with idempotency check against duplicate deliveries.
 */
async function handleUpdateSafely(update, env, origin) {
    try {
        const isDuplicate = await wasUpdateProcessed(env.DB, update.update_id);
        if (isDuplicate) {
            return;
        }

        // Prime active exchange rate cache from D1 (<1ms cold start, 0ms warm)
        if (env.DB) {
            await getExchangeRate(env.DB).catch(() => {});
        }

        // Authorization check: ensure only the owner/authorized users can use this assistant
        const userId = String(
            update.message?.from?.id ||
            update.message?.chat?.id ||
            update.callback_query?.from?.id ||
            update.callback_query?.message?.chat?.id ||
            ""
        );

        const isAuth = await isUserAuthorizedAsync(env.DB, userId, env);
        if (userId && !isAuth) {
            // Allow unauthenticated users to trigger the request_access callback
            if (update.callback_query?.data?.startsWith("request_access")) {
                await handleCallback(update.callback_query, env, origin);
                return;
            }

            console.warn(`Unauthorized access attempt by user ${userId}`);
            const chatType = update.message?.chat?.type || "private";
            if (update.message?.chat?.id && chatType === "private") {
                const requesterName = update.message?.from?.first_name || "Friend";
                await sendMessage(
                    env,
                    update.message.chat.id,
                    `🔒 *F.R.I.D.A.Y. • Access Restricted*\n\nHello ${requesterName}! This personal assistant is currently private and managed by Boss.\n\nWould you like to request guest access?`,
                    {
                        parse_mode: "Markdown",
                        reply_markup: {
                            inline_keyboard: [
                                [{ text: "📩 Request Access from Boss", callback_data: `request_access:${userId}` }]
                            ]
                        }
                    }
                ).catch(() => {});
            } else if (update.callback_query?.id) {
                await answerCallback(env, update.callback_query.id, {
                    text: "⛔ Access denied: This assistant is private.",
                    show_alert: true
                }).catch(() => {});
            }
            return;
        }

        if (update.message) {
            await handleMessage(update.message, env, origin);
            return;
        }

        if (update.callback_query) {
            await handleCallback(update.callback_query, env, origin);
        }
    } catch (error) {
        console.error("Failed to handle Telegram update:", error);
        await notifyOwnerOfError(env, "webhook", error, {
            kind: update.message ? "message" : update.callback_query ? `button ${String(update.callback_query.data || "").split(":")[0]}` : "other",
            userId: update.message?.from?.id || update.callback_query?.from?.id
        });
        const chatId = update.message?.chat?.id || update.callback_query?.message?.chat?.id;
        if (chatId) {
            await sendMessage(
                env,
                chatId,
                `🛡️ *F.R.I.D.A.Y. Diagnostic Status*\n\nBoss, an unexpected anomaly occurred while processing your request. All ledgers and settings remain safe.\n\nQuick Recovery:\n• View Ledgers: \`/today\` or \`/summary\`\n• Open Command Center: \`/start\` or \`/hub\``,
                {
                    parse_mode: "Markdown",
                    reply_markup: {
                        inline_keyboard: [[{ text: "🏠 Main Hub", callback_data: "hub" }]]
                    }
                }
            ).catch(() => {});
        }
    }
}

export default {
    async fetch(request, env, ctx) {
        const url = new URL(request.url);

        if (request.method === "GET" || request.method === "HEAD") {
            if (url.pathname === "/dashboard") {
                // ETag + no-cache: browsers revalidate each visit (so deploys show up at once)
                // but get a body-less 304 when the page hasn't changed.
                const etag = await getDashboardEtag();
                const headers = {
                    "Content-Type": "text/html; charset=utf-8",
                    "Cache-Control": "no-cache",
                    "ETag": etag,
                };
                if (request.headers.get("If-None-Match") === etag) {
                    return new Response(null, { status: 304, headers });
                }
                return new Response(request.method === "HEAD" ? null : dashboardHtml, { headers });
            }
        }

        if (url.pathname.startsWith("/api/")) {
            return handleApiRequest(request, env);
        }

        if (request.method === "POST" && url.pathname === "/webhook") {
            if (!env.TELEGRAM_BOT_TOKEN) {
                return json({ ok: false, error: "Missing TELEGRAM_BOT_TOKEN" }, 500);
            }

            if (env.WEBHOOK_SECRET) {
                const secret = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
                const expectedSecret = env.WEBHOOK_SECRET.trim();
                if (!secret || !timingSafeEqual(secret, expectedSecret)) {
                    console.warn("Unauthorized webhook request: secret token mismatch.");
                    return json({ ok: false, error: "Unauthorized" }, 401);
                }
            }

            const bodyText = await request.text();
            let update;
            try {
                update = JSON.parse(bodyText);
            } catch (e) {
                console.error("Failed to parse update JSON:", e);
                return json({ ok: false, error: "Invalid JSON" }, 400);
            }

            if (ctx && typeof ctx.waitUntil === "function") {
                ctx.waitUntil(handleUpdateSafely(update, env, url.origin));
                return json({ ok: true });
            }

            await handleUpdateSafely(update, env, url.origin);
            return json({ ok: true });
        }

        if (request.method === "GET") {
            if (url.pathname === "/sync-rate") {
                const secret = request.headers.get("X-Telegram-Bot-Api-Secret-Token") || url.searchParams.get("secret");
                if (env.WEBHOOK_SECRET && (!secret || !timingSafeEqual(secret, env.WEBHOOK_SECRET.trim()))) {
                    return json({ ok: false, error: "Unauthorized" }, 401);
                }
                const res = await syncExchangeRate(env);
                return json({ ok: true, result: res });
            }

            if (url.pathname === "/init-commands" || url.pathname === "/set-commands") {
                const secret = request.headers.get("X-Telegram-Bot-Api-Secret-Token") || url.searchParams.get("secret");
                if (env.WEBHOOK_SECRET && (!secret || !timingSafeEqual(secret, env.WEBHOOK_SECRET.trim()))) {
                    return json({ ok: false, error: "Unauthorized" }, 401);
                }
                const res = await syncBotCommands(env);
                return json({ ok: true, result: res });
            }

            return json({ ok: true, service: "cashflow-bot" });
        }

        return json({ ok: false, error: "Not found" }, 404);
    },

    async scheduled(event, env) {
        try {
            await processDueReminders(env);
        } catch (error) {
            console.error("Scheduled reminder check failed:", error);
            await notifyOwnerOfError(env, "cron: reminders", error);
        }

        try {
            const now = new Date();
            const utcHours = now.getUTCHours();
            const utcMinutes = now.getUTCMinutes();

            // Cloudflare cron dispatch checks
            const isDedicatedBriefing = event.cron === "0 1 * * *";
            const isGeneralMinuteCron = event.cron === "* * * * *" || !event.cron;

            // Daily at 01:00 UTC (8:00 AM ICT) - Morning Greeting, Weekly Report & Database Hygiene.
            // Accept a 15-minute window so a skipped or late cron tick doesn't drop the day's jobs;
            // a once-per-day claim in daily_broadcast_logs keeps the jobs from running twice.
            const isBriefingWindow = isDedicatedBriefing || (isGeneralMinuteCron && utcHours === 1 && utcMinutes < 15);
            if (isBriefingWindow && env.DB) {
                const claimed = await claimDailyBroadcast(env.DB, "system", "daily_jobs", today());
                if (claimed) {
                    // Daily NBC official exchange rate auto-sync
                    await syncExchangeRate(env).catch(e => console.error("Exchange rate sync failed:", e));

                    await sendDailyScheduledBriefings(env);

                    await sendDueSavingsPrompts(env).catch(async e => {
                        console.error("Savings prompts failed:", e);
                        await notifyOwnerOfError(env, "cron: savings", e);
                    });

                    // Monday Weekly Spending Report
                    if (now.getUTCDay() === 1) {
                        await sendWeeklyScheduledReports(env);
                    }

                    // Nightly long-term memory sweep: extract durable facts from recent chat
                    try {
                        const sevenDaysAgo = new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10);
                        const { results: activeUsers } = await env.DB.prepare(
                            `SELECT DISTINCT user_id FROM chat_history WHERE created_at >= ?`
                        ).bind(sevenDaysAgo).all();
                        for (const row of activeUsers || []) {
                            if (row?.user_id) {
                                await extractAndSaveDailyFacts(env, String(row.user_id)).catch(() => {});
                            }
                        }
                    } catch (factErr) {
                        console.warn("Daily fact sweep non-fatal error:", factErr.message);
                    }

                    // Daily automated database hygiene & TTL pruning
                    await cleanupExpiredDatabaseRecords(env.DB).catch(() => {});
                }
            }
        } catch (error) {
            console.error("Scheduled report/briefing failed:", error);
            await notifyOwnerOfError(env, "cron: daily jobs", error);
        }
    },
};
