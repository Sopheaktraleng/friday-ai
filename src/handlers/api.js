import { isUserAuthorizedAsync, isOwner, hasUserPermission, DEFAULT_GUEST_PERMISSIONS } from "../config/constants.js";
import { getExchangeRate, getExchangeRateSync } from "../services/exchange_rate.js";
import { today, currentTime, monthPrefix, monthRange, monthLabel, dateDaysAgo, getPreviousWorkdayDate } from "../utils/time.js";
import { capitalize, json } from "../utils/format.js";
import { validateTelegramInitData } from "../utils/crypto.js";
import { ensureTables } from "../db/schema.js";
import { getAuthorizedUser, runQueryBatch, summarizeLedgerRows } from "../db/queries.js";

export async function authenticateApiRequest(request, env) {
    const url = new URL(request.url);
    const requestedUserId = url.searchParams.get("user_id");
    const initDataHeader = request.headers.get("X-Telegram-Init-Data") || url.searchParams.get("init_data");

    if (initDataHeader) {
        const validated = await validateTelegramInitData(initDataHeader, env.TELEGRAM_BOT_TOKEN);
        if (!validated || !validated.userId) {
            return { error: "Invalid or expired Telegram WebApp session", status: 401 };
        }
        if (requestedUserId && requestedUserId !== validated.userId) {
            return { error: "Forbidden: user_id does not match Telegram session", status: 403 };
        }
        if (!(await isUserAuthorizedAsync(env.DB, validated.userId, env))) {
            return { error: "Forbidden: User not authorized", status: 403 };
        }
        return { userId: validated.userId, user: validated.user };
    }

    // Dev bypass: only on localhost and only outside production
    const isLocalhost = url.hostname === "localhost" || url.hostname === "127.0.0.1";
    const isDevEnv = env.ENVIRONMENT !== "production";
    if (isLocalhost && isDevEnv) {
        if (!requestedUserId) {
            return { error: "Missing user_id parameter", status: 400 };
        }
        if (!(await isUserAuthorizedAsync(env.DB, requestedUserId, env))) {
            return { error: "Forbidden: User not authorized", status: 403 };
        }
        return { userId: requestedUserId, user: { id: requestedUserId } };
    }

    return { error: "Unauthorized: Telegram WebApp authentication required", status: 401 };
}

export async function handleApiRequest(request, env) {
    const url = new URL(request.url);
    const auth = await authenticateApiRequest(request, env);
    if (auth.error) {
        return json({ error: auth.error }, auth.status || 401);
    }
    const userId = auth.userId;

    // Load the current exchange rate (memory-cached, re-read from D1 hourly)
    if (env.DB) {
        await getExchangeRate(env.DB).catch(() => {});
    }

    const isBoss = isOwner(userId, env);
    let guestUser = null;
    let permissionsStr = DEFAULT_GUEST_PERMISSIONS;
    if (!isBoss && env.DB) {
        guestUser = await getAuthorizedUser(env.DB, userId);
        permissionsStr = guestUser?.permissions || DEFAULT_GUEST_PERMISSIONS;
    }

    const hasFinance = isBoss || hasUserPermission("finance", permissionsStr, isBoss);
    const hasTasks = isBoss || hasUserPermission("tasks", permissionsStr, isBoss);
    const hasReminders = isBoss || hasUserPermission("reminders", permissionsStr, isBoss);

    if (request.method === "GET" || request.method === "HEAD") {
        if (url.pathname === "/api/data") {
            await ensureTables(env.DB);
            const exchangeRate = getExchangeRateSync();

            let summary = { balanceKhr: 0, totalIncomeInKhr: 0, totalExpenseInKhr: 0 };
            let categories = [];
            let daily = [];
            let recentRows = { results: [] };
            let budgetKhr = 0;
            let monthExpenseKhr = 0;
            let activeReminder = null;

            const past7Days = [];
            for (let i = 6; i >= 0; i--) {
                past7Days.push(dateDaysAgo(i));
            }
            const [monthStart, monthEnd] = monthRange();

            // All dashboard reads go to D1 in a single batched round-trip
            const statements = [];
            const slot = {};
            if (hasFinance) {
                slot.all = statements.push(env.DB.prepare(
                    "SELECT type, currency, SUM(amount) AS total FROM expenses WHERE user_id = ? GROUP BY type, currency"
                ).bind(userId)) - 1;
                slot.month = statements.push(env.DB.prepare(
                    "SELECT type, currency, SUM(amount) AS total FROM expenses WHERE user_id = ? AND date >= ? AND date < ? GROUP BY type, currency"
                ).bind(userId, monthStart, monthEnd)) - 1;
                slot.categories = statements.push(env.DB.prepare(
                    `SELECT category,
                            SUM(CASE WHEN currency = 'USD' THEN amount * ${exchangeRate} ELSE amount END) AS total,
                            COUNT(*) AS count
                     FROM expenses
                     WHERE user_id = ? AND type = 'expense' AND date >= ? AND date < ?
                     GROUP BY LOWER(category)
                     ORDER BY total DESC
                     LIMIT 10`
                ).bind(userId, monthStart, monthEnd)) - 1;
                slot.daily = statements.push(env.DB.prepare(
                    `SELECT date, COALESCE(SUM(CASE WHEN currency = 'USD' THEN amount * ${exchangeRate} ELSE amount END), 0) AS total
                     FROM expenses
                     WHERE user_id = ? AND type = 'expense' AND date >= ? AND date <= ?
                     GROUP BY date`
                ).bind(userId, past7Days[0], past7Days[past7Days.length - 1])) - 1;
                slot.recent = statements.push(env.DB.prepare(
                    `SELECT id, amount, category, type, currency, date, created_at
                     FROM expenses
                     WHERE user_id = ?
                     ORDER BY date DESC, id DESC
                     LIMIT 10`
                ).bind(userId)) - 1;
                slot.settings = statements.push(env.DB.prepare(
                    "SELECT monthly_budget FROM user_settings WHERE user_id = ?"
                ).bind(userId)) - 1;
            }
            if (hasReminders) {
                slot.reminder = statements.push(env.DB.prepare(
                    "SELECT id, title, reminder_time, frequency, type, is_active FROM reminders WHERE user_id = ? AND is_active = 1 ORDER BY (CASE WHEN type = 'lunchbox' THEN 0 ELSE 1 END), id ASC LIMIT 1"
                ).bind(userId)) - 1;
            }

            const results = statements.length > 0 ? await runQueryBatch(env.DB, statements) : [];

            if (hasFinance) {
                summary = summarizeLedgerRows(results[slot.all].results);
                monthExpenseKhr = summarizeLedgerRows(results[slot.month].results).totalExpenseInKhr || 0;
                categories = results[slot.categories].results;
                const totalsMap = new Map(results[slot.daily].results.map(r => [r.date, Number(r.total || 0)]));
                daily = past7Days.map(d => ({ date: d, total: totalsMap.get(d) || 0 }));
                recentRows = results[slot.recent];
                budgetKhr = results[slot.settings].results[0]?.monthly_budget || 0;
            }
            if (hasReminders) {
                activeReminder = results[slot.reminder].results[0] || null;
            }

        return json({
            summary,
            categories,
            daily,
            recent: recentRows.results || [],
            budgetKhr,
            monthExpenseKhr,
            exchange_rate: exchangeRate,
            activeReminder: activeReminder || null,
            lunchboxReminder: activeReminder || null,
            permissions: {
                finance: hasFinance,
                tasks: hasTasks,
                reminders: hasReminders
            }
        });
        }

        if (url.pathname === "/api/history") {
            if (!hasFinance) return json({ error: "Forbidden: Finance module disabled" }, 403);
            const page = Math.max(1, parseInt(url.searchParams.get("page") || "1", 10));
            const limit = Math.max(1, Math.min(100, parseInt(url.searchParams.get("limit") || "20", 10)));
            const offset = (page - 1) * limit;

            const type = url.searchParams.get("type");
            const search = url.searchParams.get("search")?.trim();

            let query = "SELECT id, amount, category, type, currency, date, created_at FROM expenses WHERE user_id = ?";
            let countQuery = "SELECT COUNT(*) as count FROM expenses WHERE user_id = ?";
            const params = [userId];
            const countParams = [userId];

            if (type && (type === "income" || type === "expense")) {
                query += " AND type = ?";
                countQuery += " AND type = ?";
                params.push(type);
                countParams.push(type);
            }

            if (search) {
                query += " AND (category LIKE ? OR CAST(amount AS TEXT) LIKE ?)";
                countQuery += " AND (category LIKE ? OR CAST(amount AS TEXT) LIKE ?)";
                const searchPattern = `%${search}%`;
                params.push(searchPattern, searchPattern);
                countParams.push(searchPattern, searchPattern);
            }

            query += " ORDER BY date DESC, id DESC LIMIT ? OFFSET ?";
            params.push(limit, offset);

            const [countRes, pageRes] = await runQueryBatch(env.DB, [
                env.DB.prepare(countQuery).bind(...countParams),
                env.DB.prepare(query).bind(...params)
            ]);
            const total = Number(countRes.results[0]?.count || 0);
            const results = pageRes.results;

            return json({
                transactions: results || [],
                total,
                page,
                limit,
                totalPages: Math.ceil(total / limit)
            });
        }

        if (url.pathname === "/api/work") {
            if (!hasTasks) return json({ error: "Forbidden: Work & Tasks module disabled" }, 403);
            await ensureTables(env.DB);
            const curDate = today();
            const mPrefix = monthPrefix();
            const prevDate = getPreviousWorkdayDate();

            const [monthStart, monthEnd] = monthRange(mPrefix);
            const workSql = "SELECT id, date, time, content, category FROM work_logs WHERE user_id = ? AND date = ? ORDER BY id ASC";

            // One round-trip for month stats, today, previous workday, fallback date and recent logs
            const [monthRes, todayRes, prevRes, fallbackRes, recentRes] = await runQueryBatch(env.DB, [
                env.DB.prepare(
                    "SELECT date, category FROM work_logs WHERE user_id = ? AND date >= ? AND date < ? ORDER BY date DESC, id DESC"
                ).bind(userId, monthStart, monthEnd),
                env.DB.prepare(
                    "SELECT id, date, time, content, category, created_at FROM work_logs WHERE user_id = ? AND date = ? ORDER BY id DESC"
                ).bind(userId, curDate),
                env.DB.prepare(workSql).bind(userId, prevDate),
                env.DB.prepare(
                    "SELECT DISTINCT date FROM work_logs WHERE user_id = ? AND date < ? ORDER BY date DESC LIMIT 1"
                ).bind(userId, curDate),
                env.DB.prepare(
                    "SELECT id, date, time, content, category, created_at FROM work_logs WHERE user_id = ? ORDER BY date DESC, time DESC, id DESC LIMIT 50"
                ).bind(userId)
            ]);

            const monthLogs = monthRes.results;
            const activeDays = new Set(monthLogs.map(r => r.date)).size;

            const catCounts = {};
            for (const l of monthLogs) {
                catCounts[l.category] = (catCounts[l.category] || 0) + 1;
            }

            const todayRows = todayRes;
            let prevRows = prevRes;
            let effectivePrevDate = prevDate;
            const fallbackDate = fallbackRes.results[0]?.date;
            if (prevRows.results.length === 0 && fallbackDate) {
                // Rare path: no logs on the previous workday, so load the most recent earlier day
                effectivePrevDate = fallbackDate;
                prevRows = await env.DB.prepare(workSql).bind(userId, effectivePrevDate).all();
            }

            const recentRows = recentRes;

            return json({
                stats: {
                    monthCount: monthLogs.length,
                    todayCount: (todayRows.results || []).length,
                    activeDays,
                    monthLabel: monthLabel(),
                    currentDate: curDate,
                    previousDate: effectivePrevDate
                },
                categories: catCounts,
                today: todayRows.results || [],
                previous: prevRows.results || [],
                recent: recentRows.results || []
            });
        }

        if (url.pathname === "/api/reminders") {
            if (!hasReminders) return json({ error: "Forbidden: Reminders module disabled" }, 403);
            await ensureTables(env.DB);
            const { results } = await env.DB.prepare(
                "SELECT id, chat_id, title, reminder_time, frequency, type, is_active, last_sent_date FROM reminders WHERE user_id = ? ORDER BY reminder_time ASC, id ASC"
            ).bind(userId).all();

            return json({
                reminders: results || []
            });
        }

        if (url.pathname === "/api/export") {
            if (!hasFinance) return json({ error: "Forbidden: Finance module disabled" }, 403);
            await ensureTables(env.DB);
            const { results } = await env.DB.prepare(
                "SELECT date, category, amount, currency, type, created_at FROM expenses WHERE user_id = ? ORDER BY date ASC, id ASC"
            )
            .bind(userId)
            .all();

            let csv = "Date,Type,Category,Amount,Currency,Created At\n";
            for (const r of (results || [])) {
                const escapedCat = String(r.category || "").replace(/"/g, '""');
                csv += `"${r.date}","${r.type}","${escapedCat}",${r.amount},"${r.currency}","${r.created_at}"\n`;
            }

            return new Response(csv, {
                headers: {
                    "Content-Type": "text/csv; charset=utf-8",
                    "Content-Disposition": `attachment; filename="cashflow_${today()}.csv"`
                }
            });
        }
    }

    if (request.method === "POST") {
        if (url.pathname === "/api/delete") {
            if (!hasFinance) return json({ error: "Forbidden: Finance module disabled" }, 403);
            const txId = url.searchParams.get("id");
            if (!txId) {
                return json({ error: "Missing parameters" }, 400);
            }

            const result = await env.DB.prepare("DELETE FROM expenses WHERE user_id = ? AND id = ?")
                .bind(userId, txId)
                .run();

            return json({ ok: true, changes: result.meta?.changes || 0 });
        }

        if (url.pathname === "/api/work/add") {
            if (!hasTasks) return json({ error: "Forbidden: Work & Tasks module disabled" }, 403);
            const body = await request.json().catch(() => ({}));
            const content = (body.content || "").trim();
            let category = (body.category || "General").trim();

            if (!content) {
                return json({ error: "Content is required" }, 400);
            }

            const bracketMatch = content.match(/^\[(.*?)\]\s*(.*)$/);
            let finalContent = content;
            if (bracketMatch) {
                category = capitalize(bracketMatch[1].trim());
                finalContent = bracketMatch[2].trim() || content;
            }

            await ensureTables(env.DB);
            const curDate = today();
            const curTime = currentTime();

            const result = await env.DB.prepare(
                "INSERT INTO work_logs (user_id, date, time, content, category) VALUES (?, ?, ?, ?, ?)"
            ).bind(userId, curDate, curTime, finalContent, category).run();

            return json({
                ok: true,
                task: {
                    id: result.meta?.last_row_id,
                    date: curDate,
                    time: curTime,
                    content: finalContent,
                    category
                }
            });
        }

        if (url.pathname === "/api/work/delete") {
            if (!hasTasks) return json({ error: "Forbidden: Work & Tasks module disabled" }, 403);
            const taskId = url.searchParams.get("id");
            if (!taskId) {
                return json({ error: "Missing parameters" }, 400);
            }

            await ensureTables(env.DB);
            const result = await env.DB.prepare("DELETE FROM work_logs WHERE user_id = ? AND id = ?")
                .bind(userId, taskId)
                .run();

            return json({ ok: true, changes: result.meta?.changes || 0 });
        }

        if (url.pathname === "/api/reminders/toggle") {
            if (!hasReminders) return json({ error: "Forbidden: Reminders module disabled" }, 403);
            const reminderId = url.searchParams.get("id");
            if (!reminderId) {
                return json({ error: "Missing parameters" }, 400);
            }

            await ensureTables(env.DB);
            const r = await env.DB.prepare(
                "SELECT is_active FROM reminders WHERE user_id = ? AND id = ?"
            ).bind(userId, reminderId).first();

            if (!r) {
                return json({ error: "Reminder not found" }, 404);
            }

            const newActive = r.is_active ? 0 : 1;
            await env.DB.prepare(
                "UPDATE reminders SET is_active = ? WHERE user_id = ? AND id = ?"
            ).bind(newActive, userId, reminderId).run();

            return json({ ok: true, is_active: newActive });
        }

        if (url.pathname === "/api/reminders/add") {
            if (!hasReminders) return json({ error: "Forbidden: Reminders module disabled" }, 403);
            const body = await request.json().catch(() => ({}));
            const title = (body.title || "").trim();
            const reminderTime = (body.reminder_time || "").trim();
            const frequency = body.frequency || "weekdays";
            const type = body.type || (title.toLowerCase().includes("standup") ? "standup" : title.toLowerCase().includes("lunch") ? "lunchbox" : "custom");

            if (!title || !reminderTime) {
                return json({ error: "Title and reminder_time are required" }, 400);
            }

            await ensureTables(env.DB);
            const chatId = body.chat_id || userId;

            const result = await env.DB.prepare(
                "INSERT INTO reminders (user_id, chat_id, title, reminder_time, frequency, type, is_active) VALUES (?, ?, ?, ?, ?, ?, 1)"
            ).bind(userId, String(chatId), title, reminderTime, frequency, type).run();

            return json({
                ok: true,
                reminder: {
                    id: result.meta?.last_row_id,
                    title,
                    reminder_time: reminderTime,
                    frequency,
                    type,
                    is_active: 1
                }
            });
        }

        if (url.pathname === "/api/reminders/delete") {
            if (!hasReminders) return json({ error: "Forbidden: Reminders module disabled" }, 403);
            const reminderId = url.searchParams.get("id");
            if (!reminderId) {
                return json({ error: "Missing parameters" }, 400);
            }

            await ensureTables(env.DB);
            const result = await env.DB.prepare("DELETE FROM reminders WHERE user_id = ? AND id = ?")
                .bind(userId, reminderId)
                .run();

            return json({ ok: true, changes: result.meta?.changes || 0 });
        }
    }

    return json({ ok: false, error: "Not found" }, 404);
}
