import { today, currentTime, normalizeReminderTime } from "../../utils/time.js";
import { 
    addExpenseRecord, 
    deleteLastTransaction,
    deleteExpenseById,
    setDisplayCurrency,
    setMonthlyBudget,
    saveChatMessage, 
    saveUserMemory,
    getBudgetWarningText,
    getChatSummary,
    saveChatSummary,
    getChatMessagesBeforeWindow
} from "../../db/queries.js";
import { isOwner } from "../../config/constants.js";
import { getExchangeRateSync } from "../../services/exchange_rate.js";
import { ensureTables } from "../../db/schema.js";
import { telegram, sendMessage, safeEditOrSendMessage, sendTelegramVoice } from "../../services/telegram.js";
import { buildAiUserContext, askAiCopilot, reflectOnThinkingAnswer, generateSpeechAudio, callOpenAiCompatibleApi } from "../../services/ai.js";
import { GROQ_MODELS } from "../../config/constants.js";
import { enforceAiQuota } from "../../services/ai_quota.js";
import { askClearConfirmation } from "../finance/commands.js";
export { sendFridayTacticalBriefing } from "./briefing.js";

/**
 * Intelligent deterministic fallback when AI APIs are unreachable or timing out.
 * Computes exact answers and supports full system actions from onboard database tables.
 */
export function buildSmartLocalFallback(query, context = {}) {
    const q = (query || "").toLowerCase();
    const curr = context.displayCurrency || "USD";
    const symbol = curr === "USD" ? "$" : "";
    const suffix = curr === "KHR" ? " ៛" : "";
    const isUsd = curr === "USD";
    const isOwnerUser = context?.isOwner !== false;
    const title = isOwnerUser ? "Boss" : (context?.userName || "there");

    const totalInc = (context.totals ? (isUsd ? context.totals.thisMonthIncomeUsd : context.totals.thisMonthIncomeKhr) : null) ?? (context.summary?.totalIncome || 0);
    const totalExp = (context.totals ? (isUsd ? context.totals.thisMonthExpenseUsd : context.totals.thisMonthExpenseKhr) : null) ?? (context.summary?.totalExpenses || 0);
    const netBal = (context.totals ? (isUsd ? context.totals.allTimeNetBalanceUsd : context.totals.allTimeNetBalanceKhr) : null) ?? (totalInc - totalExp);

    let todayBurn = 0;
    if (context.totals) {
        todayBurn = isUsd ? (context.totals.todayExpenseUsd || 0) : (context.totals.todayExpenseKhr || 0);
    }
    if (todayBurn === 0 && Array.isArray(context.todayExpenses)) {
        todayBurn = context.todayExpenses.reduce((acc, r) => acc + (r.amount || 0), 0);
    }
    const netSign = netBal >= 0 ? "+" : "-";

    const tasks = context.todayWorkTasks || [];
    const rems = context.activeReminders || [];

    const localActions = [];
    const confirmedSummaries = [];

    // Parse compound commands: expense
    const expMatch = query.match(/(?:paid|spent|bought)\s+(\$?[0-9]+(?:\.[0-9]+)?)\s*(usd|khr|\$|dollars|riel)?\s*(?:for|on)?\s*([^,\.]+?)(?=\s*,\s*|\s+and\s+|\s+remind|\s+note|\s+remember|\s*$)/i);
    if (expMatch) {
        const amt = parseFloat(expMatch[1].replace("$", ""));
        if (!isNaN(amt) && amt > 0) {
            let cur = expMatch[2] || (expMatch[1].includes("$") ? "USD" : (context?.displayCurrency || "USD"));
            if (cur === "$" || cur.toLowerCase() === "dollars") cur = "USD";
            else if (cur.toLowerCase() === "riel") cur = "KHR";
            const rawCat = (expMatch[3] || "").trim();
            let cat = "Other";
            if (/lunch|dinner|breakfast|food|meal|eat/i.test(rawCat)) cat = "Food";
            else if (/coffee|tea|cafe/i.test(rawCat)) cat = "Coffee";
            else if (/grab|taxi|passapp|ride|transport/i.test(rawCat)) cat = "Transport";
            else if (rawCat) cat = rawCat;

            localActions.push({
                type: "add_expense",
                amount: amt,
                currency: cur.toUpperCase(),
                category: cat
            });
            confirmedSummaries.push(`logged ${cur.toUpperCase() === "USD" ? "$" : ""}${amt}${cur.toUpperCase() === "KHR" ? " ៛" : ""} for ${cat.toLowerCase()}`);
        }
    }

    // Parse compound commands: reminder
    const remMatch = query.match(/\bremind(?:\s+me)?\s+(?:at\s+|in\s+)?(\d{1,2}(?::\d{2})?\s*(?:am|pm)?|\d+\s*(?:m|min|mins|minutes|h|hr|hrs|hours))\s*(?:to\s+|for\s+)?([^,\.]+?)(?=\s*,\s*|\s+and\s+|\s+note|\s+remember|\s*$)/i);
    if (remMatch) {
        const rawTime = remMatch[1].trim();
        const normTime = normalizeReminderTime(rawTime);
        const remTitle = (remMatch[2] || "Reminder").trim();
        if (normTime) {
            localActions.push({
                type: "add_reminder",
                time: normTime,
                title: remTitle,
                frequency: "once"
            });
            confirmedSummaries.push(`scheduled reminder for ${normTime} (${remTitle})`);
        }
    }

    // Parse compound commands: personal memory
    const memMatch = query.match(/\b(?:note\s+down|remember(?:\s+that)?|keep\s+in\s+mind)\s+(?:that\s+)?([^,\.]+)/i);
    if (memMatch) {
        const fact = memMatch[1].trim();
        if (fact) {
            localActions.push({
                type: "add_memory",
                fact,
                category: "preference"
            });
            confirmedSummaries.push(`saved personal memory: "${fact}"`);
        }
    }

    // Parse compound commands: work log
    const workMatch = query.match(/\b(?:done|completed|finished)\s+([^,\.]+?)(?=\s*,\s*|\s+and\s+|\s+remind|\s+note|\s+remember|\s*$)/i);
    if (workMatch) {
        const taskText = workMatch[1].trim();
        if (taskText && !/lunch|dinner|review the design/i.test(taskText)) {
            localActions.push({
                type: "add_work",
                content: taskText,
                category: "General"
            });
            confirmedSummaries.push(`logged work task: "${taskText}"`);
        }
    }

    if (localActions.length >= 2) {
        const countWord = localActions.length === 2 ? "Both" : (localActions.length === 3 ? "All three" : `All ${localActions.length}`);
        const replyText = `${countWord} taken care of, Boss! ${confirmedSummaries.map(s => s.charAt(0).toUpperCase() + s.slice(1)).join(", ")}.`;
        return {
            reply: replyText,
            voice_summary: `${countWord} taken care of Boss.`,
            actions: localActions
        };
    }

    // Ledger correction handling
    if (q.includes("income not expense") || q.includes("is my income") || q.includes("was income")) {
        const numMatch = q.match(/\$?([0-9]+(?:\.[0-9]+)?)/);
        const amount = numMatch ? parseFloat(numMatch[1]) : 40;
        const curHint = q.includes("khr") || q.includes("riel") ? "KHR" : (q.includes("$") || q.includes("usd") || amount < 500 ? "USD" : "KHR");
        return {
            reply: [
                `⚡ *F.R.I.D.A.Y. • Ledger Correction*`,
                ``,
                `Understood, Boss! My apologies for the misclassification.`,
                `• *Reversed:* Last wrongful expense entry deleted.`,
                `• *Logged:* \`${curHint === "USD" ? "$" : ""}${amount}${curHint === "KHR" ? " ៛" : ""}\` credited to *Income*.`,
                ``,
                `_Net cashflow telemetry recalibrated._`
            ].join("\n"),
            voice_summary: `Understood Boss. I removed the wrongful expense and credited ${amount} dollars to your income.`,
            actions: [
                { type: "delete_last_transaction", filter: "expense" },
                { type: "add_income", amount, currency: curHint, category: "Income" }
            ]
        };
    }

    // Transaction reversal / undo
    if (q === "undo" || q.includes("delete last") || q.includes("undo that") || q.includes("cancel last") || q.includes("remove last") || q.startsWith("undo ") || q.startsWith("delete ")) {
        let filter = "any";
        if (q.includes("income")) filter = "income";
        else if (q.includes("expense")) filter = "expense";
        else {
            const m = q.match(/(?:undo|delete|remove|cancel)\s+(?:my\s+)?(?:last\s+)?([a-zA-Z0-9$៛\s.'-]+)/i);
            if (m && !["last", "transaction", "tx", "entry", "that", "it", "item"].includes(m[1].toLowerCase().trim())) {
                filter = m[1].trim();
            }
        }
        return {
            reply: [
                `🗑️ *F.R.I.D.A.Y. • Ledger Operation*`,
                ``,
                `The transaction has been purged from your ledger, ${title}.`,
                ``,
                `_Balances have been updated._`
            ].join("\n"),
            voice_summary: `Transaction removed from your ledger, ${title}.`,
            action: { type: "delete_last_transaction", filter }
        };
    }

    // Ledger reset
    if (q.includes("clear all") || q.includes("wipe ledger") || q.includes("reset ledger")) {
        return {
            reply: [
                `⚠️ *F.R.I.D.A.Y. • Ledger Reset*`,
                ``,
                `All transactions have been purged from your database ledger, Boss.`,
                ``,
                `_Fresh ledger initialized._`
            ].join("\n"),
            voice_summary: `All transactions purged from ledger, Boss.`,
            action: { type: "clear_all_transactions" }
        };
    }

    if (q.includes("clear today")) {
        return {
            reply: [
                `🧹 *F.R.I.D.A.Y. • Daily Reset*`,
                ``,
                `Today's transactions have been cleared from your ledger, Boss.`,
                ``,
                `_Today's burn reset to zero._`
            ].join("\n"),
            voice_summary: `Today's transactions cleared, Boss.`,
            action: { type: "clear_today_expenses" }
        };
    }

    // Currency switching
    if (q.includes("currency to usd") || q.includes("switch to usd") || q.includes("use usd") || q.includes("use dollars")) {
        return {
            reply: `💱 *Currency Updated*\n\nDisplay currency switched to **USD**, Boss.`,
            voice_summary: `Display currency switched to U S Dollars, Boss.`,
            action: { type: "set_currency", currency: "USD" }
        };
    }
    if (q.includes("currency to khr") || q.includes("switch to khr") || q.includes("use khr") || q.includes("use riel")) {
        return {
            reply: `💱 *Currency Updated*\n\nDisplay currency switched to **KHR (៛)**, Boss.`,
            voice_summary: `Display currency switched to Khmer Riel, Boss.`,
            action: { type: "set_currency", currency: "KHR" }
        };
    }

    // Monthly budget configuration
    const budgetMatch = q.match(/(?:budget\s*(?:is|to)?\s*)\$?([0-9]+(?:\.[0-9]+)?)\s*(usd|khr|\$)?/i);
    if (budgetMatch) {
        const bAmount = parseFloat(budgetMatch[1]);
        const bCurr = budgetMatch[2] === "khr" || bAmount >= 500 ? "KHR" : "USD";
        return {
            reply: `🎯 *Monthly Budget Configured*\n\nMonthly budget set to **${bCurr === "USD" ? "$" : ""}${bAmount}${bCurr === "KHR" ? " ៛" : ""}**, Boss.`,
            voice_summary: `Monthly budget configured to ${bAmount} ${bCurr === "USD" ? "dollars" : "riel"}, Boss.`,
            action: { type: "set_budget", amount: bAmount, currency: bCurr }
        };
    }

    // Affordability calculation
    const affordMatch = q.match(/(?:afford|buy|purchase|spend)\s*(?:a|an)?\s*\$?([0-9]+(?:\.[0-9]+)?)/i);
    if (affordMatch) {
        const itemCost = parseFloat(affordMatch[1]);
        const remainingBuffer = netBal - itemCost;
        const canAfford = remainingBuffer >= 0;
        return {
            reply: [
                `🛡️ *F.R.I.D.A.Y. • Local Affordability Assessment*`,
                ``,
                canAfford 
                    ? `🟢 *Affirmative, Boss.* You can safely afford this purchase.` 
                    : `🔴 *Caution, Boss.* This purchase will result in a negative cashflow buffer.`,
                ``,
                `● *Target Cost:*   \`${symbol}${itemCost}${suffix}\``,
                `● *Current Net:*   \`${netSign}${symbol}${Math.abs(netBal)}${suffix}\``,
                `● *Buffer After:*  \`${remainingBuffer >= 0 ? "+" : "-"}${symbol}${Math.abs(remainingBuffer)}${suffix}\``,
                ``,
                `_Calculated via onboard SQLite ledger telemetry._`
            ].join("\n"),
            voice_summary: canAfford
                ? `Affirmative Boss. You can safely afford ${itemCost} dollars with buffer remaining.`
                : `Caution Boss. Spending ${itemCost} dollars will put your cashflow in the red.`
        };
    }

    // Spending / Expense inquiry
    if (q.includes("spend") || q.includes("expense") || q.includes("cost") || q.includes("how much") || q.includes("ចាយ")) {
        return {
            reply: [
                `💳 *F.R.I.D.A.Y. • Local Expense Telemetry*`,
                ``,
                `● *Today's Spending:*   \`${symbol}${todayBurn}${suffix}\``,
                `● *Monthly Expenses:*  \`${symbol}${totalExp}${suffix}\``,
                `● *Net Cashflow:*      \`${netSign}${symbol}${Math.abs(netBal)}${suffix}\``,
                ``,
                `_Calculated directly from live database ledger._`
            ].join("\n"),
            voice_summary: `Today you have spent ${todayBurn} dollars. Monthly total is ${totalExp} dollars.`
        };
    }

    // Work / Tasks inquiry
    if (q.includes("task") || q.includes("work") || q.includes("standup") || q.includes("did i log")) {
        const taskLines = tasks.length > 0 
            ? tasks.map((t, i) => `${i + 1}. \`${t.time || "--:--"}\` ${t.task}`).join("\n")
            : "_No work logs recorded today yet._";
        return {
            reply: [
                `⚡ *F.R.I.D.A.Y. • Local Operations Telemetry*`,
                ``,
                `📋 *Logged Tasks Today (${tasks.length}):*`,
                taskLines,
                ``,
                `_Use \`/done <task>\` to log new accomplishments._`
            ].join("\n"),
            voice_summary: `You have ${tasks.length} tasks logged for today, Boss.`
        };
    }

    // Conversational greetings
    if (/^(hi|hello|hey|yo|sup|hiya|howdy|hell|good morning|good afternoon|good evening|សួស្តី|ជំរាបសួរ)\b/i.test(q)) {
        const hour = (new Date().getUTCHours() + 7) % 24; // ICT (UTC+7)
        let greeting = "Good day";
        if (hour >= 5 && hour < 12) greeting = "Good morning";
        else if (hour >= 12 && hour < 18) greeting = "Good afternoon";
        else greeting = "Good evening";

        return {
            reply: `${greeting}, ${title}! Ready whenever you are. Have a great day ahead! ☕`,
            voice_summary: `${greeting} ${title}! Ready whenever you are. Have a great day ahead.`
        };
    }
    if (q.includes("how are you") || q.includes("how's it going") || q.includes("how you doing")) {
        return {
            reply: `Running smoothly and ready for action, Boss! How can I assist you today?`,
            voice_summary: `Running smoothly and ready for action, Boss. How can I help you today?`
        };
    }
    if (q.includes("who are you") || q.includes("what are you") || q.includes("introduce yourself")) {
        return {
            reply: `I'm F.R.I.D.A.Y., your personal assistant for managing cashflow, work logs, and daily reminders, Boss.`,
            voice_summary: `I am Friday, your personal assistant, Boss.`
        };
    }

    return {
        reply: `I'm running in offline mode right now, Boss, but your ledger is safe. You can ask about your spending, log tasks, or check your balance anytime.`,
        voice_summary: `I am currently in offline mode, Boss, but standing by for your ledger and task updates.`
    };
}

const MEMORY_CATEGORIES = ["identity", "work", "goal", "rule", "preference"];
const SUMMARY_BATCH_MIN = 10;

/**
 * Folds messages that scrolled out of the prompt's recent-history window into a short running
 * summary, so Friday still knows what was discussed earlier. Runs after the reply is sent.
 */
export async function refreshConversationSummary(env, userId, previous) {
    if (!env?.GROQ_API_KEY || !env?.DB) return; // shortcut: Groq only; add Gemini if Groq is ever dropped
    try {
        const older = await getChatMessagesBeforeWindow(env.DB, userId, previous?.upToId || 0);
        if (older.length < SUMMARY_BATCH_MIN) return;

        const transcript = older
            .map(m => `${m.role === "model" ? "Friday" : "User"}: ${String(m.content).slice(0, 600)}`)
            .join("\n");
        const res = await callOpenAiCompatibleApi({
            apiKey: env.GROQ_API_KEY,
            models: [env.GROQ_MODEL, ...GROQ_MODELS].filter(Boolean),
            messages: [
                {
                    role: "system",
                    content: "You keep a running summary of a user's chat with their assistant Friday. Merge the previous summary with the new messages into at most 8 short bullet points: open questions, plans, decisions, numbers that were discussed, and anything the user may refer back to. Drop small talk and anything already finished. Reply with the bullets only."
                },
                { role: "user", content: `Previous summary:\n${previous?.text || "(none)"}\n\nNew messages:\n${transcript}` }
            ],
            temperature: 0.2,
            jsonMode: false,
            timeoutMs: 8000
        });
        if (res?.text) {
            await saveChatSummary(env.DB, userId, older[older.length - 1].id, res.text.slice(0, 2000));
        }
    } catch (err) {
        console.warn("Conversation summary refresh failed (non-fatal):", err.message);
    }
}

export async function handleAiCopilotQuery(env, chatId, userId, query, from, messageId = null, isVoice = false, isThinking = false) {
    // "Thinking…" message shown while the AI works, then edited into the answer
    let placeholder = null;
    const placeholderId = async () => (await placeholder)?.result?.message_id || null;
    try {
        await ensureTables(env.DB);
        const cleanQuery = (query || "").trim();

        if (!cleanQuery) {
            const text = [
                `🤖 *F.R.I.D.A.Y. Tactical Assistant*`,
                ``,
                `Tactical intelligence for your cashflow ledger, work journal, budget, and reminders.`,
                ``,
                `💡 *What you can ask Boss:*`,
                `• *"Friday, brief me"* or \`/briefing\``,
                `• *"Can I afford a $100 gadget based on my runway?"*`,
                `• *"What's my biggest spending category this month?"*`,
                `• *"What tasks did I log today?"*`,
                `• *"Friday, generate my standup report"*`,
                `• *"Remind me at 17:00 to commit code"*`,
                `• *"ថ្ងៃនេះខ្ញុំចាយអស់ប៉ុន្មាន?"* _(Khmer supported!)_`,
                ``,
                `_Type directly, hold the 🎙️ mic button, or use \`/ask <query>\`_`
            ].join("\n");

            await safeEditOrSendMessage(env, chatId, messageId, text, {
                parse_mode: "Markdown",
                reply_markup: {
                    inline_keyboard: [
                        [
                            { text: "💳 Finance Hub", callback_data: "finance_hub" },
                            { text: "📊 Summary", callback_data: "summary_today" }
                        ],
                        [
                            { text: "⚡ Work Tasks", callback_data: "work_today" },
                            { text: "🏠 Main Hub", callback_data: "hub" }
                        ]
                    ]
                }
            });
            return;
        }

        if (!(await enforceAiQuota(env, chatId, userId))) return;

        // Not awaited: the AI starts working while Telegram delivers the placeholder
        placeholder = sendMessage(env, chatId, isThinking ? "🧠 _Thinking it through…_" : "💭 _Thinking…_", { parse_mode: "Markdown" }).catch(() => null);

        const context = await buildAiUserContext(env.DB, userId, cleanQuery);
        const shouldVoice = isVoice || context.voiceMode === "on";

        // Non-blocking typing indicator to avoid blocking roundtrip delay
        telegram(env, "sendChatAction", { chat_id: chatId, action: shouldVoice ? "record_voice" : "typing" }).catch(() => {});

        const isUserOwner = isOwner(userId, env);
        const requesterName = from?.first_name || from?.username || (isUserOwner ? "Boss" : "Friend");
        context.db = env.DB;
        context.userId = userId;
        context.chatId = chatId;
        context.isOwner = isUserOwner;
        context.userName = requesterName;

        // Deep Thought runs only for an explicit /think request. It used to carry over from a
        // previous Deep Thought reply, but every such reply is saved with the 🧠 header, so the
        // mode never switched off again and plain messages kept being answered as /think.
        context.isThinking = isThinking;
        const chatSummary = await getChatSummary(env.DB, userId);
        context.conversationSummary = chatSummary?.text || null;
        let result = null;

        // Try conversational AI if keys are present
        if (env.GROQ_API_KEY || env.OPENROUTER_API_KEY || env.GEMINI_API_KEY || env.AI) {
            try {
                result = await askAiCopilot(env, cleanQuery, context);
                // /think gets a single self-critique pass to catch bad math or vague advice
                if (isThinking && result?.reply) {
                    result = await reflectOnThinkingAnswer(env, cleanQuery, result);
                }
            } catch (aiErr) {
                console.warn("askAiCopilot error, switching to smart local fallback:", aiErr.message);
            }
        }

        // Resilient deterministic fallback: Friday always answers using local database math
        // (Skipped for /think queries where user explicitly requires no fallback)
        if (!result || !result.reply) {
            if (isThinking) {
                const addressTitle = isUserOwner !== false ? "Boss" : (requesterName || "there");
                result = {
                    reply: `🧠 *F.R.I.D.A.Y. Deep Thought • Service Limit*\n\n${addressTitle}, the flagship reasoning engine is currently unavailable. As requested, no fallback model was used. Please try again shortly or use standard chat without \`/think\`.`,
                    voice_summary: "The reasoning engine is currently unavailable. No fallback was used.",
                    action: null,
                    actions: []
                };
            } else {
                const localFallback = buildSmartLocalFallback(cleanQuery, context);
                result = {
                    reply: localFallback.reply,
                    voice_summary: localFallback.voice_summary,
                    action: localFallback.action || null,
                    actions: localFallback.actions || (localFallback.action ? [localFallback.action] : [])
                };
            }
        }

        // Process all actions (supporting single action, array of actions, and corrective actions)
        const actionsToExecute = Array.isArray(result.actions) && result.actions.length > 0
            ? result.actions
            : (result.action && typeof result.action === "object" ? [result.action] : []);

        let hasLoggedExpense = false;
        const savedFacts = [];
        let needsClearConfirm = false;
        for (const act of actionsToExecute) {
            try {
                if (!act || typeof act !== "object" || act.alreadyExecuted) continue;

                if (act.type === "add_expense" && act.amount && act.amount > 0) {
                    const cat = act.category || "Other";
                    const curr = (act.currency || context.displayCurrency || "USD").toUpperCase();
                    const recordDate = (act.date && /^\d{4}-\d{2}-\d{2}$/.test(act.date)) ? act.date : today();
                    await addExpenseRecord(env.DB, userId, act.amount, cat, "expense", curr, recordDate, act.merchant || null, act.note || null);
                    hasLoggedExpense = true;
                } else if (act.type === "add_income" && act.amount && act.amount > 0) {
                    const cat = act.category || "Income";
                    const curr = (act.currency || context.displayCurrency || "USD").toUpperCase();
                    const recordDate = (act.date && /^\d{4}-\d{2}-\d{2}$/.test(act.date)) ? act.date : today();
                    await addExpenseRecord(env.DB, userId, act.amount, cat, "income", curr, recordDate, act.source || act.merchant || null, act.note || null);
                } else if (act.type === "delete_last_transaction") {
                    await deleteLastTransaction(env.DB, userId, act.filter || null);
                } else if (act.type === "delete_transaction" && act.id) {
                    await deleteExpenseById(env.DB, userId, act.id);
                } else if (act.type === "set_currency" && act.currency) {
                    await setDisplayCurrency(env.DB, userId, act.currency.toUpperCase());
                } else if (act.type === "set_budget" && act.amount && act.amount > 0) {
                    const bCurr = (act.currency || context.displayCurrency || "USD").toUpperCase();
                    const budgetKhr = bCurr === "USD" ? Math.round(act.amount * getExchangeRateSync()) : Math.round(act.amount);
                    await setMonthlyBudget(env.DB, userId, budgetKhr);
                } else if (act.type === "clear_today_expenses" || act.type === "clear_all_transactions") {
                    // Never delete on the AI's word alone: a misread message must not wipe the ledger
                    needsClearConfirm = true;
                } else if (act.type === "add_work" && act.content) {
                    const curTime = currentTime();
                    const curDate = today();
                    const cat = act.category || "General";
                    await env.DB.prepare(
                        "INSERT INTO work_logs (user_id, date, time, content, category) VALUES (?, ?, ?, ?, ?)"
                    ).bind(userId, curDate, curTime, act.content.trim(), cat).run();
                } else if (act.type === "add_reminder" && act.title) {
                    const cleanTitle = act.title.trim();
                    const cleanTime = (act.time ? normalizeReminderTime(act.time) : null) || (act.time ? act.time.trim() : "12:00");
                    const targetDate = act.target_date || act.date || null;
                    const freq = targetDate ? "once" : (act.frequency || "once");
                    await env.DB.prepare(
                        "INSERT INTO reminders (user_id, chat_id, title, reminder_time, target_date, frequency, type, is_active) VALUES (?, ?, ?, ?, ?, ?, 'custom', 1)"
                    ).bind(userId, String(chatId), cleanTitle, cleanTime, targetDate, freq).run();
                } else if (act.type === "add_memory" && act.fact) {
                    const memCat = MEMORY_CATEGORIES.includes(act.category) ? act.category : "preference";
                    await saveUserMemory(env.DB, userId, act.fact.trim(), memCat);
                    savedFacts.push(act.fact.trim());
                }
            } catch (actErr) {
                console.error("Failed to execute AI Copilot action:", actErr);
            }
        }

        if (needsClearConfirm) {
            // The AI's own reply may already claim the data is gone; nothing has been deleted yet
            result.reply = "⚠️ Clearing transactions can't be undone, so I need you to confirm it below.";
            result.voice_summary = "Please confirm on screen before I clear any transactions.";
        }

        if (savedFacts.length > 0 && result?.reply) {
            // Say what was remembered, so an unwanted auto-saved fact can be removed with /memory
            result.reply += `\n\n🧠 _Noted: ${savedFacts.map(f => f.replace(/[_*`]/g, "")).join("; ")}_`;
        }

        if (hasLoggedExpense && env.DB) {
            try {
                const warningText = await getBudgetWarningText(env.DB, userId);
                if (warningText && result?.reply) {
                    result.reply += warningText;
                }
            } catch (_) {}
        }

        if (isThinking && result?.reply && !result.reply.startsWith("🧠")) {
            result.reply = `🧠 *F.R.I.D.A.Y. Deep Thought*\n\n${result.reply}`;
        }

        // Persist conversation history turns into chat_history before delivering reply
        try {
            await Promise.all([
                saveChatMessage(env.DB, userId, "user", cleanQuery),
                result?.reply ? saveChatMessage(env.DB, userId, "model", result.reply) : Promise.resolve()
            ]);
        } catch (_) {}

        // If voice mode is active (or input was voice/speak), deliver text instantly, then send audio transmission
        if (shouldVoice) {
            // Deliver text response immediately so user reads reply with zero latency
            await safeEditOrSendMessage(env, chatId, await placeholderId(), result.reply, { parse_mode: "Markdown" });
            placeholder = null;

            try {
                const spokenText = result.voice_summary || result.reply;
                const audioBuffer = await generateSpeechAudio(spokenText);
                if (audioBuffer) {
                    await sendTelegramVoice(env, chatId, audioBuffer, "🎙️ F.R.I.D.A.Y. Transmission");
                }
            } catch (voiceErr) {
                console.warn("Spoken reply generation failed, falling back to text:", voiceErr.message);
            }
            if (needsClearConfirm) await askClearConfirmation(env, chatId);
            await refreshConversationSummary(env, userId, chatSummary);
            return;
        }

        // Telegram renders inline buttons full-width, so attaching one to every
        // reply makes short acknowledgements ("Understood, Boss.") look cluttered.
        // Only offer read-aloud when the reply is long enough to be worth hearing.
        const READ_ALOUD_MIN_CHARS = 120;
        const extra = { parse_mode: "Markdown" };
        if (result.reply.length >= READ_ALOUD_MIN_CHARS) {
            extra.reply_markup = {
                inline_keyboard: [[{ text: "🔊 Listen", callback_data: "speak_last" }]]
            };
        }
        await safeEditOrSendMessage(env, chatId, await placeholderId(), result.reply, extra);
        placeholder = null; // answer delivered: a later error must not overwrite it
        if (needsClearConfirm) await askClearConfirmation(env, chatId);
        await refreshConversationSummary(env, userId, chatSummary);
    } catch (criticalErr) {
        console.error("Critical handleAiCopilotQuery error:", criticalErr);
        await safeEditOrSendMessage(
            env,
            chatId,
            await placeholderId(),
            `🛡️ *F.R.I.D.A.Y. Diagnostics*\n\nBoss, an unexpected processing exception occurred. All ledgers remain intact.\n\nType \`/hub\` or \`/today\` to inspect your accounts.`,
            {
                parse_mode: "Markdown",
                reply_markup: {
                    inline_keyboard: [[{ text: "🏠 Main Hub", callback_data: "hub" }]]
                }
            }
        ).catch(() => {});
    }
}
