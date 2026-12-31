import { today, dateDaysAgo } from "../utils/time.js";
import { formatAmount, formatMoney, cleanMd, capitalize } from "../utils/format.js";
import { isUserAuthorizedAsync, isOwner, hasUserPermission, formatUserPermissionsSummary } from "../config/constants.js";
import { telegram, sendMessage, sendTelegramVoice, syncBotCommands, syncUserBotCommands } from "../services/telegram.js";
import { generateSpeechAudio, askGeminiWithGoogleSearch } from "../services/ai.js";
import {
    getDisplayCurrency,
    getTotalExpenses,
    addExpenseRecord,
    deleteLastTransaction,
    getUserMemories,
    saveUserMemory,
    saveChatMessage,
    deleteUserMemory,
    clearUserMemories,
    clearChatHistory,
    getUserVoiceMode,
    setUserVoiceMode,
    setUserBriefingMode,
    getLastModelChatMessage,
    addOrUpdateAuthorizedUser,
    setAuthorizedUserStatus,
    getAuthorizedUser,
    updateUserPermissions
} from "../db/queries.js";
import { isConversationalOrCorrection, isCompoundOrMultiAction, isRealTimeSearchQuery, parseNaturalIncome, parseNaturalExpense } from "../utils/natural.js";

import { sendMainHub, sendHelpMessage, sendSettingsMenu, sendUserManagementMenu } from "../modules/hub/views.js";
import {
    sendFinanceHub,
    sendTransactions,
    sendSummary,
    sendCategoryBreakdown,
    sendHistory,
    sendCategoryPicker,
    sendTransactionReceipt,
    sendWeeklyReportForUser
} from "../modules/finance/views.js";
import {
    addTransactionFromCommand,
    handleBudgetCommand,
    askClearConfirmation,
    handleExportLedgerCommand,
    handleSearchExpensesCommand,
    handleRateCommand
} from "../modules/finance/commands.js";
import {
    handleImageReceipt,
    handlePdfDocument,
    sendScanHelp
} from "../modules/finance/scanner.js";
import {
    handleLendCommand,
    sendDebtsDashboard,
    parseNaturalLend,
    recordLoanAndSendCard
} from "../modules/finance/debts.js";
import {
    handleAddWorkLogCommand,
    handleListTodayTasksCommand,
    handleListTasksHistoryCommand,
    handleTasksMonthStatsCommand
} from "../modules/work/commands.js";
import {
    sendRemindersMenu,
    sendFocusMenu
} from "../modules/reminders/views.js";
import {
    handleRemindCommand
} from "../modules/reminders/commands.js";
import { handleVoiceMessage } from "../modules/voice/handler.js";
import { handleAiCopilotQuery, sendFridayTacticalBriefing } from "../modules/copilot/handler.js";
import { handleLearnCommand, parseLearnRequest } from "../modules/learn/handler.js";
import { handleSavings, parseSavings } from "../modules/savings/handler.js";
import { enforceAiQuota } from "../services/ai_quota.js";

export async function handleUndoLastTransaction(env, chatId, userId, filter = null, message = null) {
    const isBoss = isOwner(userId, env);
    const addressName = isBoss ? "Boss" : (message?.from?.first_name || "there");

    const deleted = await deleteLastTransaction(env.DB, userId, filter);
    if (!deleted) {
        const targetDesc = filter ? ` matching "${cleanMd(filter)}"` : "";
        await sendMessage(
            env,
            chatId,
            `ℹ️ *No Transactions Found*\n\n${addressName}, there are no recorded transactions${targetDesc} in your ledger to undo.`,
            { parse_mode: "Markdown" }
        );
        return;
    }

    const curr = deleted.currency || "USD";
    const symbol = curr === "USD" ? "$" : "";
    const suffix = curr === "KHR" ? " ៛" : "";
    const formattedVal = `${symbol}${formatMoney(deleted.amount, curr === "USD" ? 2 : 0)}${suffix}`;
    const typeLabel = deleted.type === "income" ? "Income" : "Expense";
    const typeEmoji = deleted.type === "income" ? "🟢" : "💸";

    await sendMessage(
        env,
        chatId,
        [
            `🗑️ *Transaction Undone*`,
            ``,
            `${typeEmoji} *Type:* ${typeLabel}`,
            `💵 *Amount:* \`${formattedVal}\``,
            `🏷️ *Category:* *${cleanMd(capitalize(deleted.category))}*`,
            `📅 *Date:* \`${deleted.date}\``,
            ``,
            `_Successfully removed from your ledger, ${addressName}._`
        ].join("\n"),
        {
            parse_mode: "Markdown",
            reply_markup: {
                inline_keyboard: [
                    [
                        { text: "📋 Today's Ledger", callback_data: "view_transactions" },
                        { text: "‹ Back to Finance", callback_data: "finance_hub" }
                    ]
                ]
            }
        }
    );
}

export async function handleRealTimeSearchCommand(env, chatId, userId, query, message) {
    const cleanQuery = (query || "").trim();
    if (!cleanQuery) return;
    if (!(await enforceAiQuota(env, chatId, userId))) return;

    const userVoicePref = await getUserVoiceMode(env.DB, userId);
    const wantsVoice = message?.isFromVoice || userVoicePref === "on" || /\b(speak to me|talk to me|in voice|by voice|voice note|say it)\b/i.test(cleanQuery);

    try {
        await telegram(env, "sendChatAction", { chat_id: chatId, action: wantsVoice ? "record_voice" : "typing" });
    } catch (_) {}

    const isUserOwner = isOwner(userId, env);
    const requesterName = message?.from?.first_name || (isUserOwner ? "Boss" : "Friend");
    const result = await askGeminiWithGoogleSearch(env, cleanQuery, { 
        currentDate: today(),
        isOwner: isUserOwner,
        userName: requesterName
    });
    if (!result || !result.reply) {
        await sendMessage(
            env,
            chatId,
            `⚠️ *Search Error*\n\n${isUserOwner ? "Boss" : requesterName}, I couldn't reach the search service right now. Please try again in a moment.`,
            { parse_mode: "Markdown" }
        );
        return;
    }

    // Persist into chat_history
    if (env.DB) {
        saveChatMessage(env.DB, userId, "user", cleanQuery).catch(() => {});
        saveChatMessage(env.DB, userId, "model", result.reply).catch(() => {});
    }

    const keyboard = {
        inline_keyboard: [
            [
                { text: "🔊 Listen", callback_data: "speak_last" },
                { text: "🏠 Main Hub", callback_data: "hub" }
            ]
        ]
    };

    if (wantsVoice) {
        try {
            const spokenText = result.voice_summary || result.reply;
            const audioBuffer = await generateSpeechAudio(spokenText);
            if (audioBuffer) {
                await Promise.all([
                    sendTelegramVoice(env, chatId, audioBuffer, "🎙️ F.R.I.D.A.Y. Live Web Transmission"),
                    sendMessage(env, chatId, result.reply, { parse_mode: "Markdown", reply_markup: keyboard })
                ]);
                return;
            }
        } catch (vErr) {
            console.warn("Real-time search voice error:", vErr.message);
        }
    }

    await sendMessage(env, chatId, result.reply, {
        parse_mode: "Markdown",
        reply_markup: keyboard
    });
}

export async function sendFeatureRestricted(env, chatId, featureName, from) {
    const name = from?.first_name || "there";
    await sendMessage(
        env,
        chatId,
        `🔒 *Feature Restricted*\n\nSorry ${cleanMd(name)}, the *${featureName}* feature is currently disabled for your guest account.\n\nPlease contact Boss to request access to this feature.`,
        {
            parse_mode: "Markdown",
            reply_markup: {
                inline_keyboard: [
                    [{ text: "🏠 Main Hub", callback_data: "hub" }]
                ]
            }
        }
    );
}

export async function handleMessage(message, env, origin) {
    const rawText = (message.text || "").trim();
    // Normalize command by stripping bot username suffix if present (e.g., /today@my_bot -> /today)
    const text = rawText.startsWith("/")
        ? rawText.replace(/^(\/[a-zA-Z0-9_]+)@[a-zA-Z0-9_]+/, "$1")
        : rawText;
    const chatId = message.chat.id;
    const userId = String(message.from?.id || chatId);
    const chatType = message.chat?.type || "private";
    const isGroup = chatType === "group" || chatType === "supergroup";

    // Enforce dynamic personal assistant access control
    const isAuth = await isUserAuthorizedAsync(env.DB, userId, env);
    if (userId && !isAuth) {
        if (!isGroup) {
            const requesterName = message.from?.first_name || "Friend";
            await sendMessage(
                env,
                chatId,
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
        }
        return;
    }

    // In group chats, ignore arbitrary conversational text unless directly replying to the bot
    if (!text.startsWith("/") && !message.photo && !message.voice && !message.document) {
        if (isGroup && !message.reply_to_message?.from?.is_bot) {
            return;
        }
    }

    const isBoss = isOwner(userId, env);
    let guestUser = null;
    if (!isBoss) {
        guestUser = await getAuthorizedUser(env.DB, userId);
    }

    const checkFeature = (name, key) => {
        if (isBoss) return true;
        return hasUserPermission(key, guestUser?.permissions, isBoss);
    };

    // Receipt and slip image scanning
    if (message.photo || (message.document && message.document.mime_type && message.document.mime_type.startsWith("image/"))) {
        if (!checkFeature("Finance & Receipts", "finance")) {
            await sendFeatureRestricted(env, chatId, "Finance Hub & Receipt Scanning", message.from);
            return;
        }
        await handleImageReceipt(message, env, origin);
        return;
    }

    // PDF bank statement and invoice OCR
    if (message.document && (
        message.document.mime_type === "application/pdf" ||
        (message.document.file_name && message.document.file_name.toLowerCase().endsWith(".pdf"))
    )) {
        if (!checkFeature("Finance & PDF Statements", "finance")) {
            await sendFeatureRestricted(env, chatId, "Finance Hub & PDF Statements", message.from);
            return;
        }
        await handlePdfDocument(message, env, origin);
        return;
    }

    // Voice note audio transcription
    if (message.voice || message.audio || (message.document && message.document.mime_type && message.document.mime_type.startsWith("audio/"))) {
        await handleVoiceMessage(message, env, origin, handleMessage);
        return;
    }

    if (
        text === "/voice on" || 
        text === "/speak on" || 
        text === "/audio on" ||
        text.startsWith("/voice on") ||
        text.startsWith("/speak on")
    ) {
        await setUserVoiceMode(env.DB, userId, "on");
        await sendMessage(
            env,
            chatId,
            `🎙️ *Auto-Voice Mode: ENABLED*\n\nBoss, I will now speak back with neural audio notes for every response. You won't have to read long texts anymore!\n\n_Type \`/voice off\` anytime to return to standard text mode._`,
            {
                parse_mode: "Markdown",
                reply_markup: {
                    inline_keyboard: [[{ text: "🏠 Main Hub", callback_data: "hub" }]]
                }
            }
        );
        return;
    }

    if (
        text === "/voice off" || 
        text === "/speak off" || 
        text === "/audio off" ||
        text.startsWith("/voice off") ||
        text.startsWith("/speak off")
    ) {
        await setUserVoiceMode(env.DB, userId, "off");
        await sendMessage(
            env,
            chatId,
            `📝 *Auto-Voice Mode: DISABLED*\n\nSwitched back to standard text. Each message will still have a \`🔊 Read Aloud\` button if you're lazy to read!`,
            {
                parse_mode: "Markdown",
                reply_markup: {
                    inline_keyboard: [[{ text: "🏠 Main Hub", callback_data: "hub" }]]
                }
            }
        );
        return;
    }

    if (text === "/voice" || text === "/mic" || text === "/audio") {
        const mode = await getUserVoiceMode(env.DB, userId);
        const modeStatus = mode === "on" ? "🟢 *ENABLED* (Always Speaking)" : "⚪ *DISABLED* (Text + On-demand Voice)";
        await sendMessage(
            env,
            chatId,
            `🎙️ *F.R.I.D.A.Y. • Voice Synthesis & Hearing*\n\nCurrent Mode: ${modeStatus}\n\n💡 *Voice Shortcuts:*\n• \`/voice on\` — Speak back automatically to every query\n• \`/voice off\` — Standard text mode with on-demand voice buttons\n• \`/speak\` — Read aloud my last response\n• \`/speak <query>\` — Ask a question and hear the answer\n• Hold 🎙️ mic button — Speak in English or Khmer (*អក្សរខ្មែរ*)`,
            {
                parse_mode: "Markdown",
                reply_markup: {
                    inline_keyboard: [
                        [
                            { text: "🔊 Read Aloud Last Msg", callback_data: "speak_last" },
                            { text: "⚙️ System Settings", callback_data: "settings" }
                        ],
                        [
                            { text: "🏠 Main Hub", callback_data: "hub" }
                        ]
                    ]
                }
            }
        );
        return;
    }

    if (text === "/scan" || text === "/receipt" || text === "/ocr" || text === "/slip") {
        await sendScanHelp(env, chatId);
        return;
    }

    // Tactical briefings
    if (
        text === "/friday" || 
        text === "/briefing" || 
        text === "/brief" || 
        text === "/status" || 
        text.startsWith("/friday ") || 
        text.startsWith("/briefing ")
    ) {
        if (!checkFeature("AI Briefing", "ai_dialog")) {
            await sendFeatureRestricted(env, chatId, "Tactical Briefings & Status", message.from);
            return;
        }
        const sub = text.replace(/^\/(friday|briefing|brief|status)(@\w+)?\s*/i, "").trim().toLowerCase();
        if (sub === "on") {
            await setUserBriefingMode(env.DB, userId, "on");
            await sendMessage(
                env,
                chatId,
                `🟢 *Morning Briefing: ENABLED*\n\nFriday will broadcast your daily tactical briefing at 08:00 AM ICT with audio transmission.`,
                { parse_mode: "Markdown" }
            );
            return;
        }
        if (sub === "off") {
            await setUserBriefingMode(env.DB, userId, "off");
            await sendMessage(
                env,
                chatId,
                `🔕 *Morning Briefing: DISABLED*\n\nAutomated 08:00 AM broadcasts are paused. You can still ask for a briefing anytime with \`/briefing\`.`,
                { parse_mode: "Markdown" }
            );
            return;
        }

        const wantsVoice = message.isFromVoice || /\b(voice|audio|speak|talk)\b/i.test(sub);
        if (sub && !/^(voice|audio)$/i.test(sub)) {
            await handleAiCopilotQuery(env, chatId, userId, sub, message.from, null, wantsVoice);
        } else {
            await sendFridayTacticalBriefing(env, chatId, userId, { withVoice: wantsVoice });
        }
        return;
    }

    // Real-time search grounding
    if (
        text.startsWith("/search") || 
        text.startsWith("/web") || 
        text.startsWith("/google") ||
        text.startsWith("/weather") ||
        text === "/search" ||
        text === "/web" ||
        text === "/google" ||
        text === "/weather"
    ) {
        if (!checkFeature("Live Search", "ai_dialog")) {
            await sendFeatureRestricted(env, chatId, "Live Google Search Grounding", message.from);
            return;
        }
        let q = text.replace(/^\/(search|web|google|weather)(@\w+)?\s*/i, "").trim();
        if (text.startsWith("/weather") && !q) {
            q = "weather in Phnom Penh today";
        }

        if (!q) {
            await sendMessage(
                env,
                chatId,
                `🌐 *F.R.I.D.A.Y. • Real-Time Web Grounding*\n\nAsk me anything in real-time across the live web:\n\n• ☀️ *Weather:* \`/weather\` or \`/search weather in Phnom Penh\`\n• 📈 *Markets:* \`/search Bitcoin and gold price today\`\n• ⚽ *Sports:* \`/search Premier League match results\`\n• 🎬 *Cinema:* \`/search Legend Cinema showtimes Phnom Penh\`\n\n_You can also just ask directly in normal conversation or voice notes!_`,
                { parse_mode: "Markdown" }
            );
            return;
        }

        await handleRealTimeSearchCommand(env, chatId, userId, q, message);
        return;
    }

    // Speech command
    if (
        text.startsWith("/speak") || 
        text.startsWith("/say") || 
        text.startsWith("/talk") ||
        text === "/speak" ||
        text === "/say" ||
        text === "/talk"
    ) {
        if (!checkFeature("AI Voice", "ai_dialog")) {
            await sendFeatureRestricted(env, chatId, "Voice & Audio Generation", message.from);
            return;
        }
        const query = text.replace(/^\/(speak|say|talk)(@\w+)?\s*/i, "").trim();

        const repliedText = message.reply_to_message?.text;
        if (repliedText) {
            try {
                const audioBuffer = await generateSpeechAudio(repliedText);
                if (audioBuffer) {
                    await sendTelegramVoice(env, chatId, audioBuffer, "🎙️ F.R.I.D.A.Y. Transmission");
                    return;
                }
            } catch (e) {
                console.warn("Failed to speak replied message:", e);
            }
        }

        if (!query) {
            const lastMessage = await getLastModelChatMessage(env.DB, userId);
            if (lastMessage) {
                try {
                    const audioBuffer = await generateSpeechAudio(lastMessage);
                    if (audioBuffer) {
                        await sendTelegramVoice(env, chatId, audioBuffer, "🎙️ F.R.I.D.A.Y. Transmission");
                        return;
                    }
                } catch (e) {
                    console.warn("Failed to speak last model message:", e);
                }
            }

            // Fallback: If no chat history exists, speak tactical briefing
            await sendFridayTacticalBriefing(env, chatId, userId, { withVoice: true });
            return;
        }

        await handleAiCopilotQuery(env, chatId, userId, query, message.from, null, true);
        return;
    }

    // AI Copilot
    if (
        text.startsWith("/ask") || 
        text.startsWith("/ai") || 
        text.startsWith("/copilot") ||
        text === "/ask" ||
        text === "/ai" ||
        text === "/copilot"
    ) {
        if (!checkFeature("AI Assistant", "ai_dialog")) {
            await sendFeatureRestricted(env, chatId, "AI Assistant & Copilot", message.from);
            return;
        }
        const query = text.replace(/^\/(ask|ai|copilot)(@\w+)?\s*/i, "").trim();
        await handleAiCopilotQuery(env, chatId, userId, query, message.from, null, message.isFromVoice || false);
        return;
    }

    // Savings someone keeps for the user (/save, "gave my mother 200$"): kept apart from expenses, so it runs before expense parsing
    const isSaveCommand = /^\/save(\s|$)/.test(text);
    const saving = isSaveCommand ? parseSavings(text.slice(5), true) : text.startsWith("/") ? null : parseSavings(text);
    if (isSaveCommand || saving) {
        if (!checkFeature("Finance", "finance")) {
            await sendFeatureRestricted(env, chatId, "Savings", message.from);
            return;
        }
        await handleSavings(env, chatId, userId, saving);
        return;
    }

    // Learning mode (/learn, "learning mode", "teach me <topic>")
    const learnTopic = /^\/learn(\s|$)/.test(text) ? text.slice(6) : text.startsWith("/") ? null : parseLearnRequest(text);
    if (learnTopic !== null) {
        if (!checkFeature("AI Assistant", "ai_dialog")) {
            await sendFeatureRestricted(env, chatId, "Learning Mode", message.from);
            return;
        }
        await handleLearnCommand(env, chatId, userId, learnTopic);
        return;
    }

    // Deep Thought & Reasoning (/think)
    if (
        text.startsWith("/think") || 
        text.startsWith("/reason") || 
        text === "/think" || 
        text === "/reason"
    ) {
        if (!checkFeature("AI Assistant", "ai_dialog")) {
            await sendFeatureRestricted(env, chatId, "AI Assistant & Copilot", message.from);
            return;
        }
        const query = text.replace(/^\/(think|reason)(@\w+)?\s*/i, "").trim();
        if (!query) {
            const isBoss = isOwner(userId, env);
            const addressTitle = isBoss ? "Boss" : (message.from?.first_name || "there");
            await sendMessage(
                env,
                chatId,
                [
                    `🧠 *F.R.I.D.A.Y. • Deep Thought Mode*`,
                    ``,
                    `Engage my flagship deep reasoning engine for complex problem solving, strategic financial runway planning, system architecture, or in-depth analysis.`,
                    ``,
                    `💡 *Usage Examples:*`,
                    `• \`/think How can I cut discretionary expenses by 30% without impacting productivity?\``,
                    `• \`/think Analyze my spending runway and design an aggressive 6-month investment plan\``,
                    `• \`/think Compare PostgreSQL vs SQLite with D1 for high-write financial apps\``,
                    `• \`/think Solve this logic problem: ...\``,
                    ``,
                    `_Type \`/think <your question>\` to activate deep reasoning, ${addressTitle}!_`
                ].join("\n"),
                { parse_mode: "Markdown" }
            );
            return;
        }
        await handleAiCopilotQuery(env, chatId, userId, query, message.from, null, message.isFromVoice || false, true);
        return;
    }

    // Long-Term Memory
    if (text.startsWith("/remember") || text.startsWith("/memorize")) {
        const fact = text.replace(/^\/(remember|memorize)(@\w+)?\s*/i, "").trim();
        if (!fact) {
            await sendMessage(
                env,
                chatId,
                `🧠 *F.R.I.D.A.Y. • Memory Matrix*\n\nTeach me preferences, work rules, or facts about you!\n\n💡 *Usage Examples:*\n• \`/remember I only drink iced Americano with no sugar\`\n• \`/remember My work hours are 08:30 to 17:30\`\n• \`/remember My manager is Alex\`\n\n_I will remember this across all our conversations!_`,
                { parse_mode: "Markdown" }
            );
            return;
        }

        let category = "preference";
        if (/\b(work|job|boss|standup|company|office|team|client|project|manager)\b/i.test(fact)) {
            category = "work";
        } else if (/\b(name|call me|live in|birthday|age|identity)\b/i.test(fact)) {
            category = "identity";
        } else if (/\b(goal|target|plan|aim|aspire|saving for)\b/i.test(fact)) {
            category = "goal";
        } else if (/\b(rule|never|always|do not|don't|must)\b/i.test(fact)) {
            category = "rule";
        }

        await saveUserMemory(env.DB, userId, fact, category);
        await sendMessage(
            env,
            chatId,
            `🧠 *Memory Matrix Updated*\n\nCommitted to long-term memory, Boss:\n\n🏷️ *Category:* \`${category.toUpperCase()}\`\n📝 *Fact:* _"${fact}"_\n\n_Type \`/memory\` anytime to inspect what I remember about you._`,
            {
                parse_mode: "Markdown",
                reply_markup: {
                    inline_keyboard: [
                        [
                            { text: "🧠 View All Memories", callback_data: "view_memories" },
                            { text: "🏠 Main Hub", callback_data: "hub" }
                        ]
                    ]
                }
            }
        );
        return;
    }

    if (text === "/memory" || text === "/memories" || text.startsWith("/memory ") || text.startsWith("/memories ")) {
        const memories = await getUserMemories(env.DB, userId, 25);
        if (!memories || memories.length === 0) {
            await sendMessage(
                env,
                chatId,
                `🧠 *F.R.I.D.A.Y. • Long-Term Memory*\n\nNo personal memories stored yet, Boss.\n\nTeach me by typing:\n• \`/remember <fact>\`\n• Or tell me in chat: _"Friday, remember that I prefer black coffee"_\n\nI adapt my tone and suggestions based on what you share!`,
                {
                    parse_mode: "Markdown",
                    reply_markup: {
                        inline_keyboard: [[{ text: "🏠 Main Hub", callback_data: "hub" }]]
                    }
                }
            );
            return;
        }

        const lines = memories.map(m => {
            const catEmoji = m.category === "work" ? "💼" :
                             m.category === "identity" ? "👤" :
                             m.category === "goal" ? "🎯" :
                             m.category === "rule" ? "⚠️" : "✨";
            return `${catEmoji} *#${m.id}* [${(m.category || "pref").toUpperCase()}]: ${m.fact}`;
        });

        const card = [
            `🧠 *F.R.I.D.A.Y. • Long-Term Memory Matrix*`,
            ``,
            `Here are the personal facts and directives I keep on record:`,
            ``,
            ...lines,
            ``,
            `💡 *Management Controls:*`,
            `• Delete single: \`/forget <id>\` (e.g. \`/forget ${memories[0].id}\`)`,
            `• Wipe all: \`/forget all\``,
            `• Add new: \`/remember <fact>\``
        ].join("\n");

        await sendMessage(env, chatId, card, {
            parse_mode: "Markdown",
            reply_markup: {
                inline_keyboard: [
                    [
                        { text: "🗑️ Wipe Memories", callback_data: "clear_memories_warn" },
                        { text: "🏠 Main Hub", callback_data: "hub" }
                    ]
                ]
            }
        });
        return;
    }

    if (text.startsWith("/forget")) {
        const arg = text.replace(/^\/forget(@\w+)?\s*/i, "").trim().toLowerCase();
        if (!arg) {
            await sendMessage(
                env,
                chatId,
                `💡 *Forget Command Usage:*\n• \`/forget <id>\` — Remove a specific memory (see \`/memory\` for IDs)\n• \`/forget all\` — Wipe all stored memories`,
                { parse_mode: "Markdown" }
            );
            return;
        }

        if (arg === "all" || arg === "clear") {
            await clearUserMemories(env.DB, userId);
            await sendMessage(
                env,
                chatId,
                `🗑️ *Memory Matrix Wiped*\n\nAll personal preferences and remembered facts have been erased, Boss. Starting with a clean slate.`,
                {
                    parse_mode: "Markdown",
                    reply_markup: {
                        inline_keyboard: [[{ text: "🏠 Main Hub", callback_data: "hub" }]]
                    }
                }
            );
            return;
        }

        const memId = parseInt(arg.replace("#", ""), 10);
        if (isNaN(memId) || memId <= 0) {
            await sendMessage(env, chatId, "⚠️ Please provide a valid memory ID number, e.g. `/forget 3` (check `/memory` to view IDs).", { parse_mode: "Markdown" });
            return;
        }

        const success = await deleteUserMemory(env.DB, userId, memId);
        if (success) {
            await sendMessage(
                env,
                chatId,
                `✅ Memory *#${memId}* erased from memory matrix, Boss.`,
                { parse_mode: "Markdown" }
            );
        } else {
            await sendMessage(
                env,
                chatId,
                `⚠️ Memory *#${memId}* not found. Check \`/memory\` for current IDs.`,
                { parse_mode: "Markdown" }
            );
        }
        return;
    }

    if (text === "/reset" || text === "/newchat" || text === "/clearhistory") {
        await clearChatHistory(env.DB, userId);
        await sendMessage(
            env,
            chatId,
            `🧹 *Conversation Buffer Flushed*\n\nActive multi-turn context has been reset, Boss.\n\n_(Note: Your long-term \`/memory\` and financial ledgers remain completely safe and intact.)_\n\nReady for your next command.`,
            {
                parse_mode: "Markdown",
                reply_markup: {
                    inline_keyboard: [
                        [
                            { text: "💳 Finance Hub", callback_data: "finance_hub" },
                            { text: "🏠 Main Hub", callback_data: "hub" }
                        ]
                    ]
                }
            }
        );
        return;
    }

    // Main navigation
    if (text.startsWith("/start") || text === "/menu" || text.startsWith("/menu@") || text === "/hub" || text.startsWith("/hub@") || text === "/s" || text === "/m") {
        await sendMainHub(env, chatId, userId, message.from, origin);
        return;
    }

    if (text === "/finance" || text === "/cashflow" || text === "/money" || text === "/f") {
        if (!checkFeature("Finance", "finance")) {
            await sendFeatureRestricted(env, chatId, "Finance Hub", message.from);
            return;
        }
        await sendFinanceHub(env, chatId, userId);
        return;
    }

    // Work & tasks
    if (text.startsWith("/tasks") || text.startsWith("/task") || text.startsWith("/work") || text.startsWith("/worklog") || text === "/w") {
        if (!checkFeature("Tasks", "tasks")) {
            await sendFeatureRestricted(env, chatId, "Task & Work Logging", message.from);
            return;
        }
        const lower = text.toLowerCase().trim();
        if (lower.includes("history") || lower.includes("past") || lower.includes("all")) {
            await handleListTasksHistoryCommand(env, chatId, userId, 1);
            return;
        }
        if (lower.includes("stats") || lower.includes("summary") || lower.includes("month")) {
            await handleTasksMonthStatsCommand(env, chatId, userId);
            return;
        }
        await handleListTodayTasksCommand(env, chatId, userId);
        return;
    }

    if (text.startsWith("/done") || text.startsWith("/did") || text.startsWith("/log")) {
        if (!checkFeature("Tasks", "tasks")) {
            await sendFeatureRestricted(env, chatId, "Task & Work Logging", message.from);
            return;
        }
        const parts = text.split(/\s+/);
        if (parts.length === 1) {
            await handleListTodayTasksCommand(env, chatId, userId);
            return;
        }
        await handleAddWorkLogCommand(env, chatId, userId, text, message.from);
        return;
    }

    // Reminders & alarms
    if (text.startsWith("/remind") || text.startsWith("/alarm")) {
        if (!checkFeature("Reminders", "reminders")) {
            await sendFeatureRestricted(env, chatId, "Reminders & Alarms", message.from);
            return;
        }
        await handleRemindCommand(env, chatId, userId, text);
        return;
    }

    if (text === "/reminders" || text === "/reminder" || text === "/r") {
        if (!checkFeature("Reminders", "reminders")) {
            await sendFeatureRestricted(env, chatId, "Reminders Hub", message.from);
            return;
        }
        await sendRemindersMenu(env, chatId, userId);
        return;
    }

    if (text === "/focus" || text === "/pomodoro" || text === "/sprint") {
        if (!checkFeature("Reminders", "reminders")) {
            await sendFeatureRestricted(env, chatId, "Focus & Pomodoro Sprints", message.from);
            return;
        }
        await sendFocusMenu(env, chatId);
        return;
    }

    // Legacy watchlist redirect
    if (text.startsWith("/watch") || text.startsWith("/movie") || text.startsWith("/film") || text.startsWith("/watchlist")) {
        await sendMainHub(env, chatId, userId, message.from, origin);
        return;
    }

    // Expense & income commands
    if (text.startsWith("/add") || text.startsWith("/a ") || text === "/a") {
        if (!checkFeature("Finance", "finance")) {
            await sendFeatureRestricted(env, chatId, "Finance Hub & Expense Logging", message.from);
            return;
        }
        if (text === "/add" || text === "/a") {
            await sendCategoryPicker(env, chatId, "expense");
            return;
        }
        await addTransactionFromCommand(env, chatId, userId, text);
        return;
    }

    if (text.startsWith("/income") || text.startsWith("/i ") || text === "/i") {
        if (!checkFeature("Finance", "finance")) {
            await sendFeatureRestricted(env, chatId, "Finance Hub & Income Logging", message.from);
            return;
        }
        if (text === "/income" || text === "/i") {
            await sendCategoryPicker(env, chatId, "income");
            return;
        }
        await addTransactionFromCommand(env, chatId, userId, text);
        return;
    }

    // Ledger & summaries
    if (text === "/transactions" || text === "/today" || text === "/t" || text === "/td") {
        if (!checkFeature("Finance", "finance")) {
            await sendFeatureRestricted(env, chatId, "Finance Hub & Ledger", message.from);
            return;
        }
        await sendTransactions(env, chatId, userId);
        return;
    }

    if (text === "/summary" || text === "/month") {
        if (!checkFeature("Finance", "finance")) {
            await sendFeatureRestricted(env, chatId, "Finance Hub & Summary", message.from);
            return;
        }
        await sendSummary(env, chatId, userId, "month");
        return;
    }

    if (text === "/week") {
        if (!checkFeature("Finance", "finance")) {
            await sendFeatureRestricted(env, chatId, "Finance Hub & Weekly Report", message.from);
            return;
        }
        const startDate = dateDaysAgo(6);
        const endDate = today();
        await sendWeeklyReportForUser(env, chatId, userId, startDate, endDate, "Weekly Spending Report (Rolling 7 Days)");
        return;
    }

    if (text === "/categories") {
        if (!checkFeature("Finance", "finance")) {
            await sendFeatureRestricted(env, chatId, "Finance Hub & Categories", message.from);
            return;
        }
        await sendCategoryBreakdown(env, chatId, userId, "month");
        return;
    }

    if (text === "/transactions all" || text.startsWith("/history") || text === "/all") {
        if (!checkFeature("Finance", "finance")) {
            await sendFeatureRestricted(env, chatId, "Finance Hub & History", message.from);
            return;
        }
        const parts = text.split(/\s+/);
        let page = 1;
        if (parts.length > 1) {
            const parsedPage = parseInt(parts[1], 10);
            if (Number.isInteger(parsedPage) && parsedPage > 0) {
                page = parsedPage;
            }
        }
        await sendHistory(env, chatId, userId, page);
        return;
    }

    // Settings & budget
    if (text.startsWith("/budget") || text.startsWith("/b ") || text === "/b") {
        if (!checkFeature("Finance", "finance")) {
            await sendFeatureRestricted(env, chatId, "Budget Settings", message.from);
            return;
        }
        await handleBudgetCommand(env, chatId, userId, text);
        return;
    }

    // Exchange rate
    if (text === "/rate" || text.startsWith("/rate ") || text === "/exchange") {
        if (!checkFeature("Finance", "finance")) {
            await sendFeatureRestricted(env, chatId, "Exchange Rate", message.from);
            return;
        }
        await handleRateCommand(env, chatId, userId, text);
        return;
    }

    // Lending & IOU tracking (/lend, /debts)
    if (text === "/lend" || text.startsWith("/lend ")) {
        if (!checkFeature("Finance", "finance")) {
            await sendFeatureRestricted(env, chatId, "Lending & IOU Tracker", message.from);
            return;
        }
        await handleLendCommand(env, chatId, userId, text);
        return;
    }

    if (text === "/debts" || text === "/debt" || text === "/iou" || text === "/ious" || text === "/loans") {
        if (!checkFeature("Finance", "finance")) {
            await sendFeatureRestricted(env, chatId, "Lending & IOU Tracker", message.from);
            return;
        }
        await sendDebtsDashboard(env, chatId, userId);
        return;
    }

    if (text === "/settings") {
        await sendSettingsMenu(env, chatId, userId);
        return;
    }

    if (text === "/synccommands" || text === "/setcommands") {
        if (!isOwner(userId, env)) {
            await sendMessage(
                env,
                chatId,
                `⛔ *Access Denied*\n\nBot command synchronization is restricted to Boss.`,
                { parse_mode: "Markdown" }
            );
            return;
        }
        await syncBotCommands(env);
        await sendMessage(
            env,
            chatId,
            `✅ *Telegram Bot Commands Synchronized*\n\n` +
            `• *Default & Guests:* 9 commands (excludes /users)\n` +
            `• *Boss (${userId}):* 10 commands (includes /users)\n\n` +
            `_Updated successfully across Telegram clients._`,
            { parse_mode: "Markdown" }
        );
        return;
    }

    // Access management (/users, /share, /whitelist)
    if (text === "/users" || text.startsWith("/users ") || text === "/share" || text.startsWith("/share ") || text.startsWith("/whitelist")) {
        if (!isOwner(userId, env)) {
            await sendMessage(
                env,
                chatId,
                `⛔ *Access Denied*\n\nUser access management is restricted to Boss.`,
                { parse_mode: "Markdown" }
            );
            return;
        }

        const parts = text.split(/\s+/);
        const sub = (parts[1] || "").toLowerCase();
        const targetId = (parts[2] || "").trim();

        if ((sub === "perm" || sub === "perms" || sub === "permission" || sub === "permissions") && targetId) {
            let perms = (parts.slice(3).join(",") || "").trim().toLowerCase();
            if (!perms) perms = "finance";
            if (perms === "all") perms = "finance,tasks,reminders,ai_dialog";
            if (perms === "none") perms = "";

            await updateUserPermissions(env.DB, targetId, perms);
            await syncUserBotCommands(env, targetId, perms, "guest");
            const userObj = await getAuthorizedUser(env.DB, targetId);
            const targetName = userObj?.first_name || targetId;
            const summary = formatUserPermissionsSummary(perms);

            await sendMessage(
                env,
                chatId,
                `✅ *Updated Feature Permissions*\n\n👤 *User:* ${cleanMd(targetName)} (\`${targetId}\`)\n🛡️ *Active Features:* \`${summary}\``,
                {
                    parse_mode: "Markdown",
                    reply_markup: {
                        inline_keyboard: [
                            [{ text: `⚙️ Configure ${targetName}`, callback_data: `manage_guest:${targetId}` }],
                            [{ text: "👥 User Access Matrix", callback_data: "manage_users" }]
                        ]
                    }
                }
            );
            return;
        }

        if (sub === "add" && targetId) {
            await addOrUpdateAuthorizedUser(env.DB, {
                userId: targetId,
                role: "guest",
                status: "active",
                approvedBy: userId
            });
            await sendMessage(
                env,
                chatId,
                `✅ *User Authorized*\n\nUser ID \`${targetId}\` has been authorized as an active Guest.`,
                { parse_mode: "Markdown" }
            );
            return;
        }

        if ((sub === "remove" || sub === "revoke" || sub === "del") && targetId) {
            await setAuthorizedUserStatus(env.DB, targetId, "revoked");
            await sendMessage(
                env,
                chatId,
                `🚫 *User Access Revoked*\n\nUser ID \`${targetId}\` access has been revoked.`,
                { parse_mode: "Markdown" }
            );
            return;
        }

        await sendUserManagementMenu(env, chatId, userId);
        return;
    }

    if (text === "/total") {
        const total = await getTotalExpenses(env.DB, userId);
        const displayCurrency = await getDisplayCurrency(env.DB, userId);
        await sendMessage(env, chatId, `💰 Total all-time expenses: \`${formatAmount(total, displayCurrency)}\``, {
            parse_mode: "Markdown",
            reply_markup: {
                inline_keyboard: [
                    [
                        { text: "💰 Finance Hub", callback_data: "finance_hub" },
                        { text: "🏠 Main Hub", callback_data: "hub" }
                    ]
                ]
            }
        });
        return;
    }

    if (text === "/export" || text.startsWith("/export ") || text === "/backup") {
        await handleExportLedgerCommand(env, chatId, userId);
        return;
    }

    if (text.startsWith("/find") || text.startsWith("/search")) {
        await handleSearchExpensesCommand(env, chatId, userId, text);
        return;
    }

    if (text === "/undo" || text === "/cancel") {
        await handleUndoLastTransaction(env, chatId, userId, null, message);
        return;
    }

    if (text.startsWith("/undo ") || text.startsWith("/cancel ")) {
        const filter = text.split(/\s+/).slice(1).join(" ");
        await handleUndoLastTransaction(env, chatId, userId, filter, message);
        return;
    }

    if (text === "/clear") {
        await askClearConfirmation(env, chatId);
        return;
    }

    if (text === "/help" || text === "/h") {
        await sendHelpMessage(env, chatId, null, userId);
        return;
    }

    // Natural conversational text detection
    if (!text.startsWith("/")) {
        // In group chats, ignore arbitrary conversational text unless directly replying to the bot
        if (isGroup && !message.reply_to_message?.from?.is_bot) {
            return;
        }

        const lower = text.toLowerCase();

        // Compound multi-action intent
        if (isCompoundOrMultiAction(text)) {
            if (env.GROQ_API_KEY || env.OPENROUTER_API_KEY || env.GEMINI_API_KEY || env.AI) {
                let queryText = text;
                if (/^(?:hey\s+)?friday[,:]?\s+/i.test(queryText)) {
                    queryText = queryText.replace(/^(?:hey\s+)?friday[,:]?\s+/i, "");
                }
                const wantsVoice = message.isFromVoice || /\b(speak to me|talk to me|in voice|by voice|voice note|say it)\b/i.test(text);
                await handleAiCopilotQuery(env, chatId, userId, queryText, message.from, null, wantsVoice);
                return;
            }
        }

        // Real-time web search grounding
        if (isRealTimeSearchQuery(text)) {
            await handleRealTimeSearchCommand(env, chatId, userId, text, message);
            return;
        }

        // Conversational chat and corrections
        if (isConversationalOrCorrection(text)) {
            if (env.GROQ_API_KEY || env.OPENROUTER_API_KEY || env.GEMINI_API_KEY || env.AI) {
                let queryText = text;
                if (/^(?:hey\s+)?friday[,:]?\s+/i.test(queryText)) {
                    queryText = queryText.replace(/^(?:hey\s+)?friday[,:]?\s+/i, "");
                }
                const wantsVoice = message.isFromVoice || /\b(speak to me|talk to me|in voice|by voice|voice note|say it)\b/i.test(text);
                await handleAiCopilotQuery(env, chatId, userId, queryText, message.from, null, wantsVoice);
                return;
            }
        }

        // Navigation shortcuts
        if (lower === "menu" || lower === "hub" || lower === "start" || lower === "dashboard") {
            await sendMainHub(env, chatId, userId, message.from, origin);
            return;
        }

        if (lower === "work" || lower === "tasks" || lower === "task") {
            if (!checkFeature("Tasks", "tasks")) {
                await sendFeatureRestricted(env, chatId, "Task & Work Logging", message.from);
                return;
            }
            await handleListTodayTasksCommand(env, chatId, userId);
            return;
        }

        if (lower === "today" || lower === "spent" || lower === "ledger") {
            if (!checkFeature("Finance", "finance")) {
                await sendFeatureRestricted(env, chatId, "Finance Hub & Ledger", message.from);
                return;
            }
            await sendTransactions(env, chatId, userId);
            return;
        }

        if (lower === "finance" || lower === "money" || lower === "cashflow" || lower === "balance") {
            if (!checkFeature("Finance", "finance")) {
                await sendFeatureRestricted(env, chatId, "Finance Hub", message.from);
                return;
            }
            await sendFinanceHub(env, chatId, userId);
            return;
        }

        if (lower === "reminder" || lower === "reminders" || lower === "alarm" || lower === "alarms") {
            if (!checkFeature("Reminders", "reminders")) {
                await sendFeatureRestricted(env, chatId, "Reminders & Alarms", message.from);
                return;
            }
            await sendRemindersMenu(env, chatId, userId);
            return;
        }

        if (lower === "focus" || lower === "pomodoro" || lower === "sprint") {
            if (!checkFeature("Reminders", "reminders")) {
                await sendFeatureRestricted(env, chatId, "Focus & Pomodoro Sprints", message.from);
                return;
            }
            await sendFocusMenu(env, chatId);
            return;
        }

        if (lower === "scan" || lower === "receipt" || lower === "slip" || lower === "ocr") {
            if (!checkFeature("Finance & Receipts", "finance")) {
                await sendFeatureRestricted(env, chatId, "Finance Hub & Receipt Scanning", message.from);
                return;
            }
            await sendScanHelp(env, chatId);
            return;
        }

        if (lower === "help") {
            await sendHelpMessage(env, chatId, null, userId);
            return;
        }

        // Natural reminder commands: e.g. "remind 17:30 Bring lunch box", "remind in 30m Check oven"
        if (lower.startsWith("remind ") || lower.startsWith("remindme ") || lower.startsWith("alarm ")) {
            if (!checkFeature("Reminders", "reminders")) {
                await sendFeatureRestricted(env, chatId, "Reminders & Alarms", message.from);
                return;
            }
            await handleRemindCommand(env, chatId, userId, text);
            return;
        }

        // Work logging
        if (
            lower.startsWith("done ") || 
            lower.startsWith("did ") || 
            lower.startsWith("finished ") || 
            lower.startsWith("completed ") ||
            lower.startsWith("log ")
        ) {
            if (!checkFeature("Tasks", "tasks")) {
                await sendFeatureRestricted(env, chatId, "Task & Work Logging", message.from);
                return;
            }
            const cleanContent = text.replace(/^(done|did|finished|completed|log)\s+/i, "").trim();
            if (cleanContent) {
                await handleAddWorkLogCommand(env, chatId, userId, `/done ${cleanContent}`, message.from);
                return;
            }
        }

        // Undo & delete last transaction
        if (
            lower === "undo" || 
            lower === "undo last" || 
            lower === "undo that" || 
            lower === "delete last" || 
            lower === "delete last transaction" || 
            lower === "delete last expense" ||
            lower === "delete last income" ||
            lower === "cancel last"
        ) {
            if (!checkFeature("Finance", "finance")) {
                await sendFeatureRestricted(env, chatId, "Finance Hub & Transactions", message.from);
                return;
            }
            const filter = lower.includes("income") ? "income" : (lower.includes("expense") ? "expense" : null);
            await handleUndoLastTransaction(env, chatId, userId, filter, message);
            return;
        }

        // Targeted undo
        const undoMatch = lower.match(/^(?:undo|delete|remove|cancel)\s+(?:my\s+)?(?:last\s+)?([a-zA-Z0-9$៛\s.'-]+)$/);
        if (undoMatch) {
            const targetFilter = undoMatch[1].trim();
            if (!["all", "history", "everything", "task", "tasks", "reminder", "reminders", "chat", "ledger", "today"].includes(targetFilter)) {
                if (!checkFeature("Finance", "finance")) {
                    await sendFeatureRestricted(env, chatId, "Finance Hub & Transactions", message.from);
                    return;
                }
                await handleUndoLastTransaction(env, chatId, userId, targetFilter, message);
                return;
            }
        }

        // Natural income logging
        const incData = parseNaturalIncome(text);
        if (incData) {
            if (!checkFeature("Finance", "finance")) {
                await sendFeatureRestricted(env, chatId, "Finance Hub & Income Logging", message.from);
                return;
            }
            let curr = await getDisplayCurrency(env.DB, userId);
            if (incData.currency) {
                curr = incData.currency;
            } else if (incData.amount < 100) {
                curr = "USD";
            }
            const txId = await addExpenseRecord(
                env.DB,
                userId,
                incData.amount,
                incData.category,
                "income",
                curr,
                null,
                incData.source || null,
                incData.note || null
            );
            await sendTransactionReceipt(
                env,
                chatId,
                userId,
                "income",
                incData.amount,
                curr,
                incData.category,
                null,
                { merchant: incData.source, note: incData.note, txId }
            );
            return;
        }

        // Natural lending & IOU logging: e.g. "bob borrow from me 25$ at 1st nov", "lent 20$ to dara"
        const lendData = parseNaturalLend(text);
        if (lendData) {
            if (!checkFeature("Finance", "finance")) {
                await sendFeatureRestricted(env, chatId, "Lending & IOU Tracker", message.from);
                return;
            }
            await recordLoanAndSendCard(env, chatId, userId, lendData);
            return;
        }

        // Natural expense logging
        const expData = parseNaturalExpense(text);
        if (expData) {
            if (!checkFeature("Finance", "finance")) {
                await sendFeatureRestricted(env, chatId, "Finance Hub & Expense Logging", message.from);
                return;
            }
            let curr = await getDisplayCurrency(env.DB, userId);
            if (expData.currency) {
                curr = expData.currency;
            } else {
                if (expData.amount >= 500) curr = "KHR";
                else curr = "USD";
            }
            const txId = await addExpenseRecord(
                env.DB,
                userId,
                expData.amount,
                expData.category,
                "expense",
                curr,
                null,
                expData.merchant || null,
                expData.note || null
            );
            await sendTransactionReceipt(
                env,
                chatId,
                userId,
                "expense",
                expData.amount,
                curr,
                expData.category,
                null,
                { merchant: expData.merchant, note: expData.note, txId }
            );
            return;
        }

        // AI Copilot conversational fallback
        if (env.GROQ_API_KEY || env.OPENROUTER_API_KEY || env.GEMINI_API_KEY || env.AI) {
            if (!checkFeature("AI Dialog", "ai_dialog")) {
                await sendFeatureRestricted(env, chatId, "AI Dialog & Assistant", message.from);
                return;
            }
            let queryText = text;
            if (/^(?:hey\s+)?friday[,:]?\s+/i.test(queryText)) {
                queryText = queryText.replace(/^(?:hey\s+)?friday[,:]?\s+/i, "");
            }
            const wantsVoice = message.isFromVoice || /\b(speak to me|talk to me|in voice|by voice|voice note|say it)\b/i.test(text);
            await handleAiCopilotQuery(env, chatId, userId, queryText, message.from, null, wantsVoice);
            return;
        }

        // Friendly guidance if casual text doesn't match and no AI is configured
        await sendMessage(
            env,
            chatId,
            `💡 *Quick Shortcuts:*\n` +
            `• Ask AI: \`/ask <question>\` or type your question\n` +
            `• Scan slip: Send any ABA/Bakong/KHQR payment screenshot!\n` +
            `• Remind anything: \`remind 17:30 Bring lunch box\` or \`remind in 30m Check oven\`\n` +
            `• Log work: \`done <task>\`\n` +
            `• View tasks: \`/tasks\`\n` +
            `• Log spend: \`5 coffee\` or \`10000 lunch\`\n` +
            `• Menu: /menu`,
            { parse_mode: "Markdown" }
        );
        return;
    }

    if (text.startsWith("/")) {
        await sendMessage(env, chatId, "⚠️ Unknown command. Type /help to see all available commands, or /hub to open your Personal Assistant Hub.");
    }
}
