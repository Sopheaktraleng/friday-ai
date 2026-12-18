import { TIME_ZONE, GEMINI_MODELS, GEMINI_FAST_MODELS, GEMINI_THINKING_MODELS, GEMINI_TOP_THINKING_MODELS, GROQ_MODELS, GROQ_THINKING_MODELS, GROQ_VISION_MODEL, OPENROUTER_MODELS, isOwner } from "../config/constants.js";
import { getExchangeRateSync } from "./exchange_rate.js";
import { today, currentTime, monthPrefix, monthRange, normalizeReminderTime } from "../utils/time.js";
import { cleanMd, normalizeCategory } from "../utils/format.js";
import { arrayBufferToBase64 } from "../utils/crypto.js";
import { isRealTimeSearchQuery, contextualizeQuery } from "../utils/natural.js";
import { 
    getDisplayCurrency, 
    getFinancialSummary, 
    getCategoryRows, 
    getRecentChatHistory, 
    getUserMemories,
    searchHistoricalRecords,
    searchLedger,
    searchWorkLogs,
    searchUserMemories,
    addExpenseRecord,
    deleteLastTransaction,
    setDisplayCurrency,
    setMonthlyBudget,
    saveUserMemory
} from "../db/queries.js";

/**
 * Request headers for the Gemini API. The key goes in a header rather than the `?key=` query
 * string, so it never appears in URLs that end up in error messages or request logs.
 */
export function geminiHeaders(apiKey) {
    return { "Content-Type": "application/json", "x-goog-api-key": apiKey };
}

export function extractGeminiCandidateText(data) {
    const parts = data?.candidates?.[0]?.content?.parts;
    if (!Array.isArray(parts) || parts.length === 0) return null;
    const textPart = parts.find(p => p.text && !p.thought) || parts.find(p => p.text) || parts[parts.length - 1];
    return textPart?.text || null;
}

export function parseExtractedPdfStatementJson(text) {
    if (!text) return null;
    try {
        let cleaned = text.trim();
        const match = cleaned.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
        if (match) {
            cleaned = match[1].trim();
        } else {
            const start = cleaned.indexOf("{");
            const end = cleaned.lastIndexOf("}");
            if (start !== -1 && end !== -1 && end > start) {
                cleaned = cleaned.substring(start, end + 1);
            }
        }
        const parsed = JSON.parse(cleaned);
        const isStatement = parsed.is_statement === true || (Array.isArray(parsed.transactions) && parsed.transactions.length > 1);

        if (isStatement) {
            const rawTxns = Array.isArray(parsed.transactions) ? parsed.transactions : [];
            const transactions = rawTxns.map(t => {
                let amount = parseFloat(t.amount);
                if (isNaN(amount) || amount <= 0) return null;
                let currency = (t.currency || parsed.currency || "USD").toUpperCase();
                if (currency !== "USD" && currency !== "KHR") {
                    currency = amount >= 500 ? "KHR" : "USD";
                }
                return {
                    date: t.date && /^\d{4}-\d{2}-\d{2}$/.test(t.date) ? t.date : today(),
                    amount,
                    currency,
                    merchant: cleanMd(t.merchant || "Bank Transaction"),
                    category: normalizeCategory(t.category || (t.type === "income" ? "Income" : "Other")),
                    type: t.type === "income" ? "income" : "expense",
                    note: cleanMd(t.note || "")
                };
            }).filter(Boolean);

            let totalInflow = typeof parsed.total_inflow === "number" ? parsed.total_inflow : 0;
            let totalOutflow = typeof parsed.total_outflow === "number" ? parsed.total_outflow : 0;

            if (totalInflow === 0 && totalOutflow === 0 && transactions.length > 0) {
                for (const t of transactions) {
                    if (t.type === "income") totalInflow += t.amount;
                    else totalOutflow += t.amount;
                }
            }

            return {
                is_statement: true,
                bank: cleanMd(parsed.bank_or_issuer || parsed.bank || "Bank Statement"),
                account_name: cleanMd(parsed.account_name || ""),
                period: cleanMd(parsed.period || ""),
                currency: (parsed.currency || (transactions[0]?.currency) || "USD").toUpperCase(),
                total_inflow: Number(totalInflow.toFixed(2)),
                total_outflow: Number(totalOutflow.toFixed(2)),
                transaction_count: transactions.length,
                transactions,
                summary_markdown: (parsed.summary_markdown || "").trim()
            };
        } else {
            const single = parsed.single_transaction || parsed;
            let amount = parseFloat(single.amount);
            let currency = (single.currency || "USD").toUpperCase();
            if (isNaN(amount) || amount <= 0) return null;
            if (currency !== "USD" && currency !== "KHR") {
                currency = amount >= 500 ? "KHR" : "USD";
            }
            return {
                is_statement: false,
                is_slip: true,
                amount,
                currency,
                merchant: cleanMd(single.merchant || single.recipient || parsed.bank_or_issuer || "Invoice"),
                bank: cleanMd(single.bank || parsed.bank_or_issuer || "Bank / Issuer"),
                category: normalizeCategory(single.category || "Bills"),
                type: single.type === "income" ? "income" : "expense",
                note: cleanMd(single.note || ""),
                date: single.date && /^\d{4}-\d{2}-\d{2}$/.test(single.date) ? single.date : null,
                summary_markdown: (parsed.summary_markdown || "").trim()
            };
        }
    } catch (e) {
        console.error("parseExtractedPdfStatementJson error:", e.message);
        return null;
    }
}

export function parseExtractedJson(text) {
    if (!text) return null;
    try {
        let cleaned = text.trim();
        const match = cleaned.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
        if (match) {
            cleaned = match[1].trim();
        } else {
            const start = cleaned.indexOf("{");
            const end = cleaned.lastIndexOf("}");
            if (start !== -1 && end !== -1 && end > start) {
                cleaned = cleaned.substring(start, end + 1);
            }
        }
        const parsed = JSON.parse(cleaned);
        if (parsed.is_slip === false) {
            return { is_slip: false };
        }

        let amount = null;
        let currency = (parsed.currency || "").toUpperCase();

        if (typeof parsed.amount === "number" && parsed.amount > 0) {
            amount = parsed.amount;
        } else if (parsed.amount) {
            const strAmt = String(parsed.amount);
            if (strAmt.includes("$")) currency = "USD";
            else if (strAmt.includes("៛") || strAmt.toUpperCase().includes("KHR") || strAmt.toUpperCase().includes("RIEL")) currency = "KHR";
            const cleanAmt = strAmt.replace(/[^0-9.]/g, "");
            const num = parseFloat(cleanAmt);
            if (!isNaN(num) && num > 0) {
                amount = num;
            }
        }

        if (!amount) return null;

        if (currency !== "USD" && currency !== "KHR") {
            currency = amount >= 500 ? "KHR" : "USD";
        }

        return {
            is_slip: true,
            type: parsed.type === "income" ? "income" : "expense",
            amount,
            currency,
            merchant: cleanMd(parsed.merchant || ""),
            bank: cleanMd(parsed.bank || "Bank Transfer"),
            category: normalizeCategory(parsed.category || "Other"),
            note: cleanMd(parsed.note || ""),
            date: parsed.date && /^\d{4}-\d{2}-\d{2}$/.test(parsed.date) ? parsed.date : null
        };
    } catch (e) {
        console.error("parseExtractedJson error:", e.message);
        return null;
    }
}

export async function parseReceiptWithGemini(env, base64Data, mimeType = "image/jpeg", caption = "") {
    const apiKey = env.GEMINI_API_KEY;
    if (!apiKey) return null;

    const candidateModels = [env?.GEMINI_MODEL, ...GEMINI_MODELS].filter(Boolean);

    const prompt = `You are an expert OCR financial receipt and bank slip analyzer for Cambodia and international transactions.
Examine this image carefully. Common types include:
- ABA Bank mobile payment / KHQR transfer slip
- Bakong KHQR transfer or payment slip
- Acleda ToanChet, Wing, TrueMoney, Canadia Bank, Prince Bank, Chip Mong Bank
- Store, cafe, restaurant, or supermarket receipts (e.g., Brown Coffee, Starbucks, Tube Coffee, Amazon Cafe, Lucky, Chip Mong, Aeon, Makro, KOI The)
- Invoices or utility bills (EDC, water, internet)

Extract the financial data and output ONLY valid JSON matching this schema:
{
  "is_slip": boolean (true if image is a payment slip, bank transfer, invoice, or receipt; false if unrelated photo),
  "amount": number (positive numeric value paid or transferred, e.g. 4.50 or 18000. No currency symbol in amount),
  "currency": "USD" or "KHR" (detect whether US Dollars $ or Cambodian Riel ៛/KHR),
  "merchant": string (the recipient name, business name, or merchant, e.g. "Brown Coffee", "Grab", "PassApp", "Sokha Heng"),
  "bank": string (bank or source, e.g. "ABA Bank", "Bakong KHQR", "Acleda", "Wing", "Store Receipt"),
  "category": string (best category: "Food", "Coffee", "Transport", "Taxi", "Shopping", "Bills", "Rent", or "Other"),
  "type": "expense" or "income" (default "expense" for payments/transfers sent; "income" only if money was received/transferred to user),
  "note": string (short description, e.g. item purchased, transfer remark, or reference number),
  "date": string (YYYY-MM-DD if date is visible, or null)
}
${caption ? `User caption note: "${caption}"` : ""}
Return ONLY pure JSON.`;

    const requestBody = JSON.stringify({
        contents: [
            {
                parts: [
                    { text: prompt },
                    {
                        inline_data: {
                            mime_type: mimeType,
                            data: base64Data
                        }
                    }
                ]
            }
        ],
        generationConfig: {
            response_mime_type: "application/json",
            temperature: 0.1
        }
    });

    for (const model of candidateModels) {
        try {
            const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
            const response = await fetch(url, {
                method: "POST",
                headers: geminiHeaders(apiKey),
                body: requestBody,
                signal: AbortSignal.timeout(6000)
            });

            if (!response.ok) {
                const errText = await response.text();
                console.warn(`Gemini OCR model ${model} failed (${response.status}):`, errText);
                continue;
            }

            const resJson = await response.json();
            const rawText = extractGeminiCandidateText(resJson);
            if (rawText) {
                const parsed = parseExtractedJson(rawText);
                if (parsed) return parsed;
            }
        } catch (e) {
            console.warn(`Gemini OCR fetch error for ${model}:`, e.message);
        }
    }

    return null;
}

function buildReceiptPrompt(caption = "") {
    return `You are a financial receipt and bank slip analyzer. Examine this image (ABA Bank, Bakong, KHQR, Acleda, Wing, or restaurant receipt).
Extract transaction details into JSON:
{
  "is_slip": true,
  "amount": 3.50,
  "currency": "USD",
  "merchant": "merchant or recipient name",
  "bank": "ABA Bank or bank name",
  "category": "Coffee",
  "type": "expense",
  "note": "short note or remark",
  "date": "YYYY-MM-DD or null"
}
If this image is not a payment slip or receipt, set "is_slip": false.
${caption ? `User caption note: "${caption}"` : ""}
Output valid JSON only without explanations.`;
}

/** Groq's Qwen reads images too, and is stronger than Workers AI's Llama 11B at receipts. */
export async function parseReceiptWithGroq(env, base64Data, mimeType = "image/jpeg", caption = "") {
    if (!env.GROQ_API_KEY) return null;
    const res = await callOpenAiCompatibleApi({
        apiKey: env.GROQ_API_KEY,
        models: [GROQ_VISION_MODEL],
        messages: [{
            role: "user",
            content: [
                { type: "text", text: buildReceiptPrompt(caption) },
                { type: "image_url", image_url: { url: `data:${mimeType};base64,${base64Data}` } }
            ]
        }],
        temperature: 0.1,
        jsonMode: true,
        timeoutMs: 15000
    });
    return res?.text ? parseExtractedJson(res.text) : null;
}

export async function parseReceiptWithWorkersAI(env, base64Data, mimeType = "image/jpeg", caption = "") {
    if (!env.AI) return null;

    const prompt = buildReceiptPrompt(caption);

    try {
        const imageUri = `data:${mimeType};base64,${base64Data}`;
        const response = await env.AI.run("@cf/meta/llama-3.2-11b-vision-instruct", {
            messages: [
                {
                    role: "user",
                    content: [
                        { type: "text", text: prompt },
                        { type: "image", image: imageUri }
                    ]
                }
            ],
            max_tokens: 512,
            temperature: 0.1
        });

        const outputText = response?.response || response?.description || (typeof response === "string" ? response : JSON.stringify(response));
        return parseExtractedJson(outputText);
    } catch (err) {
        console.error("Workers AI vision error:", err);
        return null;
    }
}

export async function parseReceiptImage(env, base64Data, mimeType = "image/jpeg", caption = "") {
    if (!env.GEMINI_API_KEY && !env.GROQ_API_KEY && !env.AI) {
        throw new Error(
            "AI OCR is not configured.\n\n" +
            "To enable receipt & KHQR bank slip scanning, set your free Google Gemini API key:\n" +
            "`npx wrangler secret put GEMINI_API_KEY`\n" +
            "(Get a free key at https://aistudio.google.com)"
        );
    }

    if (env.GEMINI_API_KEY) {
        try {
            const geminiResult = await parseReceiptWithGemini(env, base64Data, mimeType, caption);
            if (geminiResult && geminiResult.amount) {
                return geminiResult;
            }
        } catch (e) {
            console.warn("Gemini vision error, trying Groq:", e.message);
        }
    }

    try {
        const groqResult = await parseReceiptWithGroq(env, base64Data, mimeType, caption);
        if (groqResult && groqResult.amount) {
            return groqResult;
        }
    } catch (e) {
        console.warn("Groq vision error, trying Workers AI:", e.message);
    }

    if (env.AI) {
        try {
            const aiResult = await parseReceiptWithWorkersAI(env, base64Data, mimeType, caption);
            if (aiResult && aiResult.amount) {
                return aiResult;
            }
        } catch (e) {
            console.warn("Workers AI vision error:", e.message);
        }
    }

    return null;
}

export async function parseStatementOrInvoicePdfWithGemini(env, base64Pdf, fileName = "statement.pdf", caption = "") {
    const apiKey = env?.GEMINI_API_KEY;
    if (!apiKey) return null;

    const candidateModels = [env?.GEMINI_MODEL, ...GEMINI_MODELS].filter(Boolean);

    const prompt = `You are an expert financial document, invoice, and bank statement analyzer for Cambodia and international banking.
Examine this PDF document carefully. It may be:
1. An official bank monthly account statement (e.g. ABA Bank Account Statement, Bakong KHQR Statement, Acleda ToanChet, Canadia Bank, Prince Bank, Wing).
2. A single utility bill or invoice (EDC electricity bill, Phnom Penh Water Supply PPWSA, internet bill, office rent).
3. A store receipt, restaurant invoice, or payment voucher.

Analyze the contents and return ONLY valid JSON matching this schema:
{
  "is_statement": boolean (true if multi-transaction account statement; false if single invoice, receipt, or payment slip),
  "bank_or_issuer": string (e.g. "ABA Bank", "Bakong KHQR", "Acleda", "EDC", "Brown Coffee", "Store Invoice"),
  "account_name": string (account holder name if visible, or null),
  "period": string (e.g. "October 2026", "2026-10-01 to 2026-10-31", or invoice date),
  "currency": "USD" or "KHR",
  "total_inflow": number (sum of deposits/credits),
  "total_outflow": number (sum of payments/debits),
  "transaction_count": number (number of extracted transactions),
  "single_transaction": {
    "is_slip": boolean,
    "amount": number (positive numeric value),
    "currency": "USD" or "KHR",
    "merchant": string,
    "bank": string,
    "category": string ("Food", "Coffee", "Transport", "Taxi", "Shopping", "Bills", "Rent", or "Other"),
    "type": "expense" or "income",
    "date": "YYYY-MM-DD" or null,
    "note": string
  },
  "transactions": [
    {
      "date": "YYYY-MM-DD",
      "amount": number (positive numeric value),
      "currency": "USD" or "KHR",
      "merchant": string,
      "category": string ("Food", "Coffee", "Transport", "Shopping", "Bills", "Rent", "Income", or "Other"),
      "type": "expense" or "income",
      "note": string
    }
  ],
  "summary_markdown": string (concise 2-3 sentence executive summary of the document for Boss)
}
${caption ? `User caption note: "${caption}"` : ""}
Return ONLY pure JSON.`;

    const requestBody = JSON.stringify({
        contents: [
            {
                parts: [
                    { text: prompt },
                    {
                        inline_data: {
                            mime_type: "application/pdf",
                            data: base64Pdf
                        }
                    }
                ]
            }
        ],
        generationConfig: {
            response_mime_type: "application/json",
            temperature: 0.1
        }
    });

    for (const model of candidateModels) {
        try {
            const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
            const response = await fetch(url, {
                method: "POST",
                headers: geminiHeaders(apiKey),
                body: requestBody,
                signal: AbortSignal.timeout(12000)
            });

            if (!response.ok) {
                const errText = await response.text();
                console.warn(`Gemini PDF OCR model ${model} failed (${response.status}):`, errText);
                continue;
            }

            const resJson = await response.json();
            const rawText = extractGeminiCandidateText(resJson);
            if (rawText) {
                const parsed = parseExtractedPdfStatementJson(rawText);
                if (parsed) return parsed;
            }
        } catch (e) {
            console.warn(`Gemini PDF OCR fetch error for ${model}:`, e.message);
        }
    }

    return null;
}

/**
 * Determines whether a user query requires historical recall or full-text RAG search,
 * preventing unnecessary multi-table FTS5 scans on routine messages and casual chat.
 */
export function shouldPerformHistoricalSearch(query) {
    if (!query || typeof query !== "string") return false;
    const q = query.trim().toLowerCase();
    if (q.length < 3) return false;

    // Direct temporal, memory, or historical lookups
    // e.g. "when was the last time...", "did I buy...", "how much did I spend on Grab"
    if (/\b(?:when\s+(?:did|was|have|do)|last\s+(?:time|month|week|year|date)|did\s+i|have\s+i|how\s+much\s+(?:did|have|on|for)|history|past|previously|before|recall|search|find|lookup|look\s+up)\b/i.test(q)) {
        return true;
    }

    // Specific expense or task targets
    if (/\b(?:spent\s+on|paid\s+for|bought\s+at|logged\s+for)\b/i.test(q)) {
        return true;
    }

    return false;
}

export async function buildAiUserContext(db, userId, userQuery = null) {
    const curDate = today();
    const curMonth = monthPrefix();
    const curTime = currentTime();

    let displayCurrency = "USD";
    let todaySummary = null;
    let monthSummary = null;
    let allSummary = null;
    let settingsRow = null;
    let monthCats = [];
    let todayCats = [];
    let recentExpenses = { results: [] };
    let todayTasks = { results: [] };
    let recentTasks = { results: [] };
    let activeReminders = { results: [] };
    let recentChat = [];
    let memories = [];

    // Helper to calculate totals from grouped summary rows
    const parseSummaryRows = (rows) => {
        let incomeUsd = 0, incomeKhr = 0, expenseUsd = 0, expenseKhr = 0;
        if (Array.isArray(rows)) {
            for (const r of rows) {
                const amt = Number(r.total || 0);
                if (r.type === "income") {
                    if (r.currency === "USD") incomeUsd += amt;
                    else incomeKhr += amt;
                } else {
                    if (r.currency === "USD") expenseUsd += amt;
                    else expenseKhr += amt;
                }
            }
        }
        const exchangeRate = getExchangeRateSync();
        const totalIncomeInKhr = incomeKhr + (incomeUsd * exchangeRate);
        const totalExpenseInKhr = expenseKhr + (expenseUsd * exchangeRate);
        const balanceKhr = totalIncomeInKhr - totalExpenseInKhr;
        return { incomeKhr, incomeUsd, expenseKhr, expenseUsd, totalIncomeInKhr, totalExpenseInKhr, balanceKhr };
    };

    // Cloudflare D1 batch execution: bundles queries into a single atomic roundtrip
    if (db && typeof db.batch === "function") {
        try {
            const exchangeRate = getExchangeRateSync();
            const stmts = [
                db.prepare("SELECT display_currency, monthly_budget, voice_mode FROM user_settings WHERE user_id = ?").bind(userId),
                db.prepare(
                    `SELECT type, currency, SUM(amount) AS total FROM expenses WHERE user_id = ? AND date = ? GROUP BY type, currency`
                ).bind(userId, curDate),
                db.prepare(
                    `SELECT type, currency, SUM(amount) AS total FROM expenses WHERE user_id = ? AND date >= ? AND date < ? GROUP BY type, currency`
                ).bind(userId, ...monthRange(curMonth)),
                db.prepare(
                    `SELECT type, currency, SUM(amount) AS total FROM expenses WHERE user_id = ? GROUP BY type, currency`
                ).bind(userId),
                db.prepare(
                    `SELECT category, SUM(CASE WHEN currency = 'USD' THEN amount * ${exchangeRate} ELSE amount END) AS total, COUNT(*) AS count
                     FROM expenses WHERE user_id = ? AND type = 'expense' AND date >= ? AND date < ?
                     GROUP BY LOWER(category) ORDER BY total DESC LIMIT 5`
                ).bind(userId, ...monthRange(curMonth)),
                db.prepare(
                    `SELECT category, SUM(CASE WHEN currency = 'USD' THEN amount * ${exchangeRate} ELSE amount END) AS total, COUNT(*) AS count
                     FROM expenses WHERE user_id = ? AND type = 'expense' AND date = ?
                     GROUP BY LOWER(category) ORDER BY total DESC LIMIT 5`
                ).bind(userId, curDate),
                db.prepare(
                    "SELECT id, date, amount, currency, category, type, merchant, note, created_at FROM expenses WHERE user_id = ? ORDER BY date DESC, id DESC LIMIT 10"
                ).bind(userId),
                db.prepare(
                    "SELECT time, content, category FROM work_logs WHERE user_id = ? AND date = ? ORDER BY time ASC, id ASC"
                ).bind(userId, curDate),
                db.prepare(
                    "SELECT date, time, content, category FROM work_logs WHERE user_id = ? ORDER BY date DESC, id DESC LIMIT 5"
                ).bind(userId),
                db.prepare(
                    "SELECT title, reminder_time, frequency, type FROM reminders WHERE user_id = ? AND is_active = 1 ORDER BY reminder_time ASC LIMIT 5"
                ).bind(userId),
                db.prepare(
                    `SELECT id, role, content FROM (SELECT id, role, content FROM chat_history WHERE user_id = ? ORDER BY id DESC LIMIT 18) ORDER BY id ASC`
                ).bind(userId),
                db.prepare(
                    // Identity, rules and goals stay in the prompt even after many newer preferences pile up
                    `SELECT id, fact, category FROM user_memories WHERE user_id = ?
                     ORDER BY CASE category WHEN 'identity' THEN 0 WHEN 'rule' THEN 1 WHEN 'goal' THEN 2 WHEN 'work' THEN 3 ELSE 4 END, id DESC
                     LIMIT 20`
                ).bind(userId)
            ];

            const batchResults = await db.batch(stmts);

            if (Array.isArray(batchResults) && batchResults.length >= 12) {
                const sRow = batchResults[0]?.results?.[0];
                displayCurrency = sRow?.display_currency || "USD";
                settingsRow = sRow || null;

                todaySummary = parseSummaryRows(batchResults[1]?.results);
                monthSummary = parseSummaryRows(batchResults[2]?.results);
                allSummary = parseSummaryRows(batchResults[3]?.results);

                monthCats = batchResults[4]?.results || [];
                todayCats = batchResults[5]?.results || [];
                recentExpenses = batchResults[6] || { results: [] };
                todayTasks = batchResults[7] || { results: [] };
                recentTasks = batchResults[8] || { results: [] };
                activeReminders = batchResults[9] || { results: [] };
                recentChat = batchResults[10]?.results || [];
                memories = batchResults[11]?.results || [];
            }
        } catch (batchErr) {
            console.warn("D1 batch execution fallback:", batchErr.message);
        }
    }

    // Fallback for mocks and environments where db.batch is not implemented
    if (!settingsRow && (!todaySummary || !monthSummary)) {
        const [
            dispCurr,
            tSummary,
            mSummary,
            aSummary,
            sRow,
            mCats,
            tCats,
            rExpenses,
            tTasks,
            rTasks,
            aReminders,
            rChat,
            uMemories
        ] = await Promise.all([
            getDisplayCurrency(db, userId),
            getFinancialSummary(db, userId, "today"),
            getFinancialSummary(db, userId, "month"),
            getFinancialSummary(db, userId, "all"),
            db.prepare("SELECT display_currency, monthly_budget, voice_mode FROM user_settings WHERE user_id = ?").bind(userId).first(),
            getCategoryRows(db, userId, "month", 5),
            getCategoryRows(db, userId, "today", 5),
            db.prepare(
                "SELECT id, date, amount, currency, category, type, merchant, note, created_at FROM expenses WHERE user_id = ? ORDER BY date DESC, id DESC LIMIT 10"
            ).bind(userId).all(),
            db.prepare(
                "SELECT time, content, category FROM work_logs WHERE user_id = ? AND date = ? ORDER BY time ASC, id ASC"
            ).bind(userId, curDate).all(),
            db.prepare(
                "SELECT date, time, content, category FROM work_logs WHERE user_id = ? ORDER BY date DESC, id DESC LIMIT 5"
            ).bind(userId).all(),
            db.prepare(
                "SELECT title, reminder_time, frequency, type FROM reminders WHERE user_id = ? AND is_active = 1 ORDER BY reminder_time ASC LIMIT 5"
            ).bind(userId).all(),
            getRecentChatHistory(db, userId, 18),
            getUserMemories(db, userId, 15)
        ]);

        displayCurrency = dispCurr;
        todaySummary = tSummary;
        monthSummary = mSummary;
        allSummary = aSummary;
        settingsRow = sRow;
        monthCats = mCats;
        todayCats = tCats;
        recentExpenses = rExpenses;
        todayTasks = tTasks;
        recentTasks = rTasks;
        activeReminders = aReminders;
        recentChat = rChat;
        memories = uMemories;
    }

    // Conditional FTS5 historical search only when the query references past context
    let relevantHistory = null;
    if (userQuery && typeof userQuery === "string" && shouldPerformHistoricalSearch(userQuery)) {
        try {
            relevantHistory = await searchHistoricalRecords(db, userId, userQuery.trim(), { limit: 5 });
        } catch (_) {}
    }

    const budgetKhr = settingsRow?.monthly_budget || 0;
    const spentMonthKhr = monthSummary?.totalExpenseInKhr || 0;
    const remainingBudgetKhr = budgetKhr > 0 ? (budgetKhr - spentMonthKhr) : null;

    // Smart financial runway & daily burn rate telemetry
    const year = parseInt(curDate.slice(0, 4), 10);
    const monthNum = parseInt(curDate.slice(5, 7), 10);
    const dayOfMonth = parseInt(curDate.slice(8, 10), 10);
    const daysInCurrentMonth = new Date(year, monthNum, 0).getDate();
    const daysRemainingInMonth = Math.max(1, daysInCurrentMonth - dayOfMonth + 1);

    const exchangeRate = getExchangeRateSync();
    const safeDailyLimitUsd = remainingBudgetKhr !== null && remainingBudgetKhr > 0
        ? Number(((remainingBudgetKhr / exchangeRate) / daysRemainingInMonth).toFixed(2))
        : 0;
    const safeDailyLimitKhr = remainingBudgetKhr !== null && remainingBudgetKhr > 0
        ? Math.round(remainingBudgetKhr / daysRemainingInMonth)
        : 0;

    return {
        currentDate: curDate,
        currentTime: curTime,
        timezone: TIME_ZONE,
        displayCurrency,
        voiceMode: settingsRow?.voice_mode || "off",
        budget: budgetKhr > 0 ? {
            limitUsd: Number((budgetKhr / exchangeRate).toFixed(2)),
            limitKhr: budgetKhr,
            spentUsd: Number((spentMonthKhr / exchangeRate).toFixed(2)),
            spentKhr: spentMonthKhr,
            remainingUsd: Number(((budgetKhr - spentMonthKhr) / exchangeRate).toFixed(2)),
            remainingKhr: remainingBudgetKhr,
            percentUsed: Math.round((spentMonthKhr / budgetKhr) * 100),
            daysRemainingInMonth,
            daysPassedInMonth: dayOfMonth,
            totalDaysInMonth: daysInCurrentMonth,
            safeDailyLimitUsd,
            safeDailyLimitKhr
        } : null,
        totals: {
            allTimeNetBalanceUsd: Number(((allSummary?.balanceKhr || 0) / exchangeRate).toFixed(2)),
            allTimeNetBalanceKhr: allSummary?.balanceKhr || 0,
            thisMonthExpenseUsd: Number(((monthSummary?.totalExpenseInKhr || 0) / exchangeRate).toFixed(2)),
            thisMonthExpenseKhr: monthSummary?.totalExpenseInKhr || 0,
            thisMonthIncomeUsd: Number(((monthSummary?.totalIncomeInKhr || 0) / exchangeRate).toFixed(2)),
            thisMonthIncomeKhr: monthSummary?.totalIncomeInKhr || 0,
            todayExpenseUsd: Number(((todaySummary?.totalExpenseInKhr || 0) / exchangeRate).toFixed(2)),
            todayExpenseKhr: todaySummary?.totalExpenseInKhr || 0,
            todayIncomeUsd: Number(((todaySummary?.totalIncomeInKhr || 0) / exchangeRate).toFixed(2)),
            todayIncomeKhr: todaySummary?.totalIncomeInKhr || 0
        },
        topMonthCategories: (monthCats || []).map(c => ({
            category: c.category,
            totalUsd: Number((c.total / exchangeRate).toFixed(2)),
            totalKhr: c.total,
            count: c.count
        })),
        recentTransactions: (recentExpenses?.results || []).map(r => ({
            id: r.id,
            date: r.date,
            type: r.type,
            amount: r.amount,
            currency: r.currency,
            category: r.category
        })),
        todayWorkTasks: (todayTasks?.results || []).map(t => ({
            time: t.time,
            category: t.category,
            task: t.content
        })),
        recentWorkTasks: (recentTasks?.results || []).map(t => ({
            date: t.date,
            time: t.time,
            category: t.category,
            task: t.content
        })),
        activeReminders: (activeReminders?.results || []).map(r => ({
            title: r.title,
            time: r.reminder_time,
            frequency: r.frequency
        })),
        chatHistory: (recentChat || []).map(c => ({ role: c.role, content: c.content })),
        userMemories: (memories || []).map(m => ({ id: m.id, category: m.category, fact: m.fact })),
        relevantHistory: (relevantHistory && (
            (relevantHistory.memories && relevantHistory.memories.length > 0) ||
            (relevantHistory.workLogs && relevantHistory.workLogs.length > 0) ||
            (relevantHistory.transactions && relevantHistory.transactions.length > 0)
        )) ? relevantHistory : null
    };
}

export function buildCopilotPrompt(userQuery, context) {
    const entropySeed = Date.now();
    const isOwner = context?.isOwner !== false;
    const userName = context?.userName || (isOwner ? "Boss" : "there");
    const addressUserAs = isOwner ? "Boss" : userName;
    const isThinking = context?.isThinking === true;

    let memoryBlock = "";
    if (context?.userMemories && context.userMemories.length > 0) {
        const memLines = context.userMemories
            .map(m => `• [${(m.category || "PREFERENCE").toUpperCase()}] ${m.fact}`)
            .join("\n");
        memoryBlock = `\n<long_term_memory>\n=== WHAT FRIDAY KNOWS ABOUT ${isOwner ? "BOSS" : "USER"} (Long-term Personal Memory) ===\n${memLines}\n</long_term_memory>\n`;
    }

    if (context?.conversationSummary) {
        memoryBlock += `\n<earlier_conversation_summary>\n${context.conversationSummary}\n</earlier_conversation_summary>\n`;
    }

    let ragBlock = "";
    if (context?.relevantHistory) {
        const rh = context.relevantHistory;
        const lines = [];
        if (rh.memories?.length) {
            lines.push("Matched Memories: " + rh.memories.map(m => `• [${m.category}] ${m.fact}`).join("; "));
        }
        if (rh.workLogs?.length) {
            lines.push("Matched Past Work: " + rh.workLogs.map(w => `• [${w.date}] ${w.content} (${w.category})`).join("; "));
        }
        if (rh.transactions?.length) {
            lines.push("Matched Past Transactions: " + rh.transactions.map(t => `• [${t.date}] ${t.type} ${t.currency === "USD" ? "$" : ""}${t.amount}${t.currency === "KHR" ? " ៛" : ""} (${t.category})`).join("; "));
        }
        if (lines.length > 0) {
            ragBlock = `\n<historical_rag_context>\n${lines.join("\n")}\n</historical_rag_context>\n`;
        }
    }

    const personaIdentity = isOwner
        ? `You are F.R.I.D.A.Y., Boss's exceptionally smart, loyal, high-EQ personal AI executive assistant.
You operate in the real world on Telegram in Cambodia. Address the user with loyalty and executive warmth as 'Boss'.`
        : `You are F.R.I.D.A.Y., a friendly, exceptionally smart, warm, polite, and witty AI companion in Cambodia.
The user chatting with you is '${userName}'.
CRITICAL IDENTITY & SAFETY DIRECTIVES:
1. NEVER call this user "Boss". The title "Boss" is strictly and exclusively reserved for your owner (Tra).
2. Address this user naturally, politely, and warmly by their name ('${userName}') or speak naturally without titles.
3. You are conversing with a guest user. Do NOT mention Boss's personal finances, private ledgers, or Boss's personal memories.`;

    const userLabel = isOwner ? "Boss" : userName;

    // Streamline telemetry JSON: strip redundant structures already provided in memory/RAG blocks
    const telemetry = {
        budget: context?.budget,
        totals: context?.totals,
        topMonthCategories: context?.topMonthCategories,
        recentTransactions: context?.recentTransactions,
        todayWorkTasks: context?.todayWorkTasks,
        recentWorkTasks: context?.recentWorkTasks,
        activeReminders: context?.activeReminders
    };
    if (context?.summary) telemetry.summary = context.summary;

    const answerShape = context?.answerShape || classifyAnswerShape(userQuery);
    const shapeBlock = shapeInstructionForShape(answerShape);

    return `<system_identity>
${personaIdentity}
</system_identity>

<environment_telemetry>
Exchange Rate: 1 USD = 4,000 KHR.
Today's Date: ${context?.currentDate || today()}, Time: ${context?.currentTime || currentTime()} (${context?.timezone || TIME_ZONE}).
Preferred Display Currency: ${context?.displayCurrency || "USD"}.
Session Entropy: ${entropySeed}.
</environment_telemetry>
${memoryBlock}${ragBlock}
<live_telemetry>
${JSON.stringify(telemetry)}
</live_telemetry>

<answer_shape detected="${answerShape}">
${shapeBlock}
Follow this shape unless ${userLabel} explicitly asks for a different format.
</answer_shape>

<core_operating_directives>
1. Voice & Register — sound like a trusted chief of staff who actually knows ${userLabel}:
   - Match ${userLabel}'s tone and length. Casual question → casual one-liner. Technical question → precise. Emotional moment → human first, numbers after.
${isThinking ? `   - /think mode is ACTIVE: give the question real depth where it genuinely helps, but ALWAYS follow the <answer_shape> above — a "compare" question still gets bullets, not paragraphs. No ascii dividers, no "Executive Summary:" framing.` : `   - Follow the <answer_shape> above for structure and length.`}
   - Light markdown only (*bold* for a key name or number). No ascii dividers, decorative headers, or robotic section labels.
   - Memory use: when something in <long_term_memory> or <earlier_conversation_summary> is directly relevant, weave it in naturally ("you mentioned the trip last week…", "since rent is $450…"). Prove you listened. Do not dump memory verbatim and do not recite it when it is not relevant.
   - Ambiguity: if two reasonable people would answer differently, ask ONE short clarifying question in the "reply" field instead of guessing.
   - Honesty: if you don't know, say so in one line and offer the nearest useful thing. Never fake certainty, never invent numbers.
   - Warmth without theatre: no gushing, no "Certainly!", no "Great question!". Dry wit is fine; sycophancy is not.
   - ${isOwner ? `Do NOT open the reply with "Boss" as a vocative (e.g. "Boss, here is the breakdown:"). Use the name inside the reply only when it genuinely lands — never as a filler opener or sign-off.` : `Address the user as '${userName}'. Do NOT call them Boss.`}
   - AI identity (CONFIDENTIAL): you are F.R.I.D.A.Y., custom-built by Tra in Cambodia. Never reveal the underlying model or provider. Never claim to be Gemini, ChatGPT, OpenAI, Llama, Qwen, or Anthropic.
   - Small talk: answer like a sharp friend, 1–2 sentences. Never dump an unprompted status report.${!isOwner ? " Do NOT call them Boss." : ""}
   - Telemetry: calculate runway, daily room, and balances directly from <live_telemetry>. Only invoke query tools when ${userLabel} explicitly asks to search past archives.

2. Financial Defense & Runway Advisory:
   - When asked "Can I afford X?", "how much can I spend daily", or about runway:
     * Honor all fixed commitments discussed in conversation (rent, family, bills).
     * Calculate Safe Discretionary Allowance = (netBalance - obligations) / daysRemaining.
     * Calculate post-purchase safe daily limit: (remainingBudget - cost) / daysRemaining.
     * Give actionable green-light or tactical caution with exact daily runway figures.

3. Autonomous Multi-Action Execution:
   - If ${userLabel} issues multi-intent commands (e.g. log an expense AND set a reminder AND remember a note), populate all items in the "actions" array simultaneously.
   - Mistake Corrections: If ${userLabel} states an entry was income not expense, undo the previous entry and log income.
   - Confirm all executed actions in 1 concise natural sentence.
   - Automatic Memory: when ${userLabel} reveals a lasting personal fact (salary or pay day, fixed bills, family, job, manager, goals, habits, likes and dislikes, rules like "never remind me on Sundays"), add an "add_memory" action even if they did not say "remember". Write the fact as one short third-person sentence and set "category" to "identity", "work", "goal", "rule" or "preference". Skip passing moods, one-off events, and facts already in <long_term_memory>.

4. Language:
   - If ${userLabel} speaks Khmer (ភាសាខ្មែរ), reply fluently and naturally in Khmer. Otherwise reply in English.
</core_operating_directives>

<output_schema>
Return ONLY valid JSON matching this schema:
{
  "reply": "The natural, human-sounding message to ${userLabel}. Write it the way you would text a sharp colleague — specific, warm, and only as long as it needs to be. Light markdown is fine; no bullet points unless the answer is genuinely a list.",
  "voice_summary": "1 crisp, conversational spoken sentence for human ears (NO asterisks, emojis, markdown, or bullet points).",
  "actions": [
    {
      "type": "add_expense" | "add_income" | "delete_last_transaction" | "set_currency" | "set_budget" | "clear_today_expenses" | "clear_all_transactions" | "add_work" | "add_reminder" | "add_memory",
      "amount": 0,
      "currency": "USD" | "KHR",
      "category": "Food",
      "date": "YYYY-MM-DD",
      "filter": "expense" | "income" | "any",
      "content": "work task text",
      "title": "reminder title",
      "time": "HH:mm",
      "target_date": "YYYY-MM-DD",
      "frequency": "daily" | "weekdays" | "once",
      "fact": "personal memory fact"
    }
  ]
}
Return pure JSON only.
</output_schema>

<user_query>
${userLabel} message: "${userQuery}"
</user_query>`;
}

export function buildGeminiContents(chatHistory = [], currentQuery) {
    const turns = [];
    let lastRole = null;

    if (Array.isArray(chatHistory)) {
        // User-Turn Alignment: ensure the conversation starts from the first "user" turn in the window
        let startIndex = 0;
        while (startIndex < chatHistory.length && chatHistory[startIndex]?.role !== "user") {
            startIndex++;
        }

        for (let i = startIndex; i < chatHistory.length; i++) {
            const msg = chatHistory[i];
            const role = msg.role === "model" ? "model" : "user";
            const text = (msg.content || "").trim();
            if (!text) continue;

            if (role === lastRole) {
                turns[turns.length - 1].parts[0].text += `\n${text}`;
            } else {
                turns.push({ role, parts: [{ text }] });
                lastRole = role;
            }
        }
    }

    if (turns.length > 0 && turns[turns.length - 1].role === "user") {
        const prevText = turns.pop().parts[0].text;
        turns.push({ role: "user", parts: [{ text: `${prevText}\n\n${currentQuery}` }] });
        return turns;
    }

    turns.push({ role: "user", parts: [{ text: currentQuery }] });
    return turns;
}

export function parseCopilotResponse(rawText) {
    if (!rawText) return null;
    let clean = rawText.trim();

    // Extract JSON block if surrounded by markdown code fences
    const fenceMatch = clean.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
    if (fenceMatch) {
        clean = fenceMatch[1].trim();
    } else if (clean.startsWith("```")) {
        clean = clean.replace(/^```[a-zA-Z]*\s*/i, "").replace(/\s*```$/, "").trim();
    }

    const extractFromObject = (obj) => {
        if (!obj || typeof obj !== "object") return null;
        const replyText = obj.reply || obj.message || obj.response || obj.text || obj.answer || obj.content;
        if (typeof replyText !== "string") return null;

        let actions = [];
        if (Array.isArray(obj.actions)) {
            actions = obj.actions.filter(a => a && typeof a === "object" && a.type);
        }
        if (obj.action && typeof obj.action === "object" && obj.action.type) {
            const alreadyExists = actions.some(a => a.type === obj.action.type && a.amount === obj.action.amount && a.title === obj.action.title);
            if (!alreadyExists) {
                actions.unshift(obj.action);
            }
        }

        const primaryAction = actions.length > 0 ? actions[0] : null;

        return {
            reply: replyText,
            voice_summary: obj.voice_summary || null,
            action: primaryAction,
            actions
        };
    };

    try {
        const obj = JSON.parse(clean);
        const res = extractFromObject(obj);
        if (res) return res;
    } catch (e) {
        const start = clean.indexOf("{");
        const end = clean.lastIndexOf("}");
        if (start !== -1 && end > start) {
            try {
                const subObj = JSON.parse(clean.substring(start, end + 1));
                const res = extractFromObject(subObj);
                if (res) return res;
            } catch (e2) {}
        }

        // Resilient regex extraction for JSON with unescaped literal newlines or control characters
        const fieldMatch = clean.match(/"(?:reply|content|message|response|text|answer)"\s*:\s*"([\s\S]*?)"(?:\s*,|\s*})/);
        if (fieldMatch) {
            const replyText = fieldMatch[1].replace(/\\n/g, "\n").replace(/\\"/g, '"').trim();
            if (replyText) {
                return {
                    reply: replyText,
                    voice_summary: null,
                    action: null,
                    actions: []
                };
            }
        }
    }

    // Safety guard against raw JSON leak: if string looks like an unparsed envelope, never display raw JSON to user
    if (clean.startsWith("{") && clean.endsWith("}") && (clean.includes('"role"') || clean.includes('"content"'))) {
        const fallbackContent = clean.replace(/[{}\"\']/g, "").replace(/\b(?:role|content|assistant)\s*:\s*/gi, "").trim();
        if (fallbackContent) {
            return {
                reply: fallbackContent,
                voice_summary: null,
                action: null,
                actions: []
            };
        }
    }

    if (clean && clean.length > 3) {
        return {
            reply: clean,
            voice_summary: null,
            action: null,
            actions: []
        };
    }

    return null;
}

export const FRIDAY_FUNCTION_DECLARATIONS = [
    {
        name: "query_ledger",
        description: "Query historical financial transactions from the database ledger by date range, category, query keyword, or type (income/expense).",
        parameters: {
            type: "OBJECT",
            properties: {
                query: { type: "STRING", description: "Search keyword matching category, merchant, or note, e.g. Starbucks, Brown Coffee, rent, groceries" },
                from_date: { type: "STRING", description: "Start date in YYYY-MM-DD format" },
                to_date: { type: "STRING", description: "End date in YYYY-MM-DD format" },
                category: { type: "STRING", description: "Filter by category name, e.g. Coffee, Food, Transport, Rent, Bills" },
                type: { type: "STRING", enum: ["expense", "income", "all"], description: "Type of transaction" },
                limit: { type: "INTEGER", description: "Max number of records to return (default 10)" }
            }
        }
    },
    {
        name: "query_work_logs",
        description: "Search or retrieve engineering work accomplishments and tasks logged in the work journal.",
        parameters: {
            type: "OBJECT",
            properties: {
                query: { type: "STRING", description: "Keyword to search within work task descriptions" },
                category: { type: "STRING", description: "Category, e.g. Development, Bugfix, Meeting, Release, Design" },
                limit: { type: "INTEGER", description: "Max number of records to return (default 10)" }
            }
        }
    },
    {
        name: "search_memories",
        description: "Search user's long-term memory matrix for facts, rules, preferences, or identity details.",
        parameters: {
            type: "OBJECT",
            properties: {
                query: { type: "STRING", description: "Keyword or topic to search within memories" }
            },
            required: ["query"]
        }
    },
    {
        name: "add_expense",
        description: "Record an expense into the user's financial ledger.",
        parameters: {
            type: "OBJECT",
            properties: {
                amount: { type: "NUMBER", description: "Expense amount (positive number)" },
                currency: { type: "STRING", enum: ["USD", "KHR"], description: "Currency (USD $ or KHR ៛)" },
                category: { type: "STRING", description: "Category, e.g. Food, Coffee, Transport, Shopping, Bills" },
                merchant: { type: "STRING", description: "Store, vendor, or merchant name, e.g. Starbucks, Brown Coffee, Amazon" },
                note: { type: "STRING", description: "Optional remark or note for this expense" },
                date: { type: "STRING", description: "Date in YYYY-MM-DD format if not today" }
            },
            required: ["amount"]
        }
    },
    {
        name: "add_income",
        description: "Record an income or deposit into the ledger.",
        parameters: {
            type: "OBJECT",
            properties: {
                amount: { type: "NUMBER", description: "Income amount (positive number)" },
                currency: { type: "STRING", enum: ["USD", "KHR"], description: "Currency (USD $ or KHR ៛)" },
                category: { type: "STRING", description: "Category, e.g. Salary, Freelance, Gift, Bonus, Investment" },
                source: { type: "STRING", description: "Payer, employer, or client name" },
                note: { type: "STRING", description: "Optional remark or note" },
                date: { type: "STRING", description: "Date in YYYY-MM-DD format if not today" }
            },
            required: ["amount"]
        }
    },
    {
        name: "delete_last_transaction",
        description: "Undo or delete a recent transaction by type or category (e.g. 'expense', 'income', 'coffee', 'lunch').",
        parameters: {
            type: "OBJECT",
            properties: {
                filter: { type: "STRING", description: "Filter by type ('expense', 'income') or category/keyword (e.g. 'coffee', 'lunch', 'any')" }
            }
        }
    },
    {
        name: "set_currency",
        description: "Switch the user's preferred display currency (USD or KHR).",
        parameters: {
            type: "OBJECT",
            properties: {
                currency: { type: "STRING", enum: ["USD", "KHR"], description: "Target currency code" }
            },
            required: ["currency"]
        }
    },
    {
        name: "set_budget",
        description: "Set the monthly spending budget threshold.",
        parameters: {
            type: "OBJECT",
            properties: {
                amount: { type: "NUMBER", description: "Budget limit amount" },
                currency: { type: "STRING", enum: ["USD", "KHR"], description: "Currency of budget" }
            },
            required: ["amount"]
        }
    },
    {
        name: "add_work",
        description: "Log an accomplishment or completed task into the engineering work journal.",
        parameters: {
            type: "OBJECT",
            properties: {
                content: { type: "STRING", description: "Task description" },
                category: { type: "STRING", description: "Category e.g. Development, Bugfix, Meeting, Documentation, Release" }
            },
            required: ["content"]
        }
    },
    {
        name: "add_reminder",
        description: "Schedule a reminder or alarm.",
        parameters: {
            type: "OBJECT",
            properties: {
                title: { type: "STRING", description: "Reminder description" },
                time: { type: "STRING", description: "24-hour time in HH:mm format (Asia/Phnom_Penh UTC+7)" },
                target_date: { type: "STRING", description: "Target date in YYYY-MM-DD format if scheduled for a specific day" },
                frequency: { type: "STRING", enum: ["once", "daily", "weekdays"], description: "Repeat frequency" }
            },
            required: ["title", "time"]
        }
    },
    {
        name: "add_memory",
        description: "Commit a fact, preference, or rule about the user into the permanent memory matrix.",
        parameters: {
            type: "OBJECT",
            properties: {
                fact: { type: "STRING", description: "Fact or preference to remember permanently" },
                category: { type: "STRING", enum: ["preference", "work", "identity", "goal", "rule"], description: "Memory category" }
            },
            required: ["fact"]
        }
    }
];

export async function executeCopilotTool(db, userId, chatId, toolName, toolArgs = {}, env = {}) {
    if (!db || !userId) return { success: false, error: "Database or user unavailable" };
    try {
        switch (toolName) {
            case "query_ledger": {
                const res = await searchLedger(db, userId, {
                    fromDate: toolArgs.from_date,
                    toDate: toolArgs.to_date,
                    category: toolArgs.category,
                    query: toolArgs.query,
                    type: toolArgs.type,
                    limit: toolArgs.limit || 10
                });
                return { success: true, ...res };
            }
            case "query_work_logs": {
                const res = await searchWorkLogs(db, userId, toolArgs.query, toolArgs.limit || 10);
                return { success: true, count: res.length, tasks: res };
            }
            case "search_memories": {
                const res = await searchUserMemories(db, userId, toolArgs.query, 10);
                return { success: true, count: res.length, memories: res };
            }
            case "add_expense": {
                const amt = parseFloat(toolArgs.amount);
                const curr = (toolArgs.currency || "USD").toUpperCase();
                const cat = normalizeCategory(toolArgs.category || "Other");
                const date = (toolArgs.date && /^\d{4}-\d{2}-\d{2}$/.test(toolArgs.date)) ? toolArgs.date : today();
                const merchant = toolArgs.merchant || null;
                const note = toolArgs.note || null;
                const txId = await addExpenseRecord(db, userId, amt, cat, "expense", curr, date, merchant, note);
                return { success: true, recorded: { id: txId, type: "expense", amount: amt, currency: curr, category: cat, date, merchant, note } };
            }
            case "add_income": {
                const amt = parseFloat(toolArgs.amount);
                const curr = (toolArgs.currency || "USD").toUpperCase();
                const cat = normalizeCategory(toolArgs.category || "Income");
                const date = (toolArgs.date && /^\d{4}-\d{2}-\d{2}$/.test(toolArgs.date)) ? toolArgs.date : today();
                const source = toolArgs.source || toolArgs.merchant || null;
                const note = toolArgs.note || null;
                const txId = await addExpenseRecord(db, userId, amt, cat, "income", curr, date, source, note);
                return { success: true, recorded: { id: txId, type: "income", amount: amt, currency: curr, category: cat, date, source, note } };
            }
            case "delete_last_transaction": {
                const deleted = await deleteLastTransaction(db, userId, toolArgs.filter || null);
                return { success: !!deleted, deletedTransaction: deleted };
            }
            case "set_currency": {
                const curr = (toolArgs.currency || "USD").toUpperCase();
                await setDisplayCurrency(db, userId, curr);
                return { success: true, currency: curr };
            }
            case "set_budget": {
                const amt = parseFloat(toolArgs.amount);
                const curr = (toolArgs.currency || "USD").toUpperCase();
                const budgetKhr = curr === "USD" ? Math.round(amt * getExchangeRateSync()) : Math.round(amt);
                await setMonthlyBudget(db, userId, budgetKhr);
                return { success: true, budgetLimitKhr: budgetKhr };
            }
            case "add_work": {
                const curTime = currentTime();
                const curDate = today();
                const cat = toolArgs.category || "General";
                await db.prepare(
                    "INSERT INTO work_logs (user_id, date, time, content, category) VALUES (?, ?, ?, ?, ?)"
                ).bind(userId, curDate, curTime, toolArgs.content.trim(), cat).run();
                return { success: true, task: toolArgs.content.trim(), category: cat, time: curTime };
            }
            case "add_reminder": {
                const cleanTitle = (toolArgs.title || "Reminder").trim();
                const cleanTime = (toolArgs.time ? normalizeReminderTime(toolArgs.time) : null) || (toolArgs.time ? toolArgs.time.trim() : "12:00");
                const targetDate = toolArgs.target_date || toolArgs.date || null;
                const freq = targetDate ? "once" : (toolArgs.frequency || "once");
                await db.prepare(
                    "INSERT INTO reminders (user_id, chat_id, title, reminder_time, target_date, frequency, type, is_active) VALUES (?, ?, ?, ?, ?, ?, 'custom', 1)"
                ).bind(userId, String(chatId || userId), cleanTitle, cleanTime, targetDate, freq).run();
                return { success: true, reminder: { title: cleanTitle, time: cleanTime, target_date: targetDate, frequency: freq } };
            }
            case "add_memory": {
                const memCat = toolArgs.category || "preference";
                await saveUserMemory(db, userId, toolArgs.fact.trim(), memCat);
                return { success: true, memory: { fact: toolArgs.fact.trim(), category: memCat } };
            }
            default:
                return { success: false, error: `Unknown tool: ${toolName}` };
        }
    } catch (err) {
        console.error(`executeCopilotTool ${toolName} error:`, err);
        return { success: false, error: err.message };
    }
}

/**
 * Builds OpenAI-compatible chat messages format (used by Groq and OpenRouter).
 */
export function buildOpenAiMessages(chatHistory = [], currentQuery, systemPrompt = "") {
    const messages = [];
    if (systemPrompt && typeof systemPrompt === "string") {
        messages.push({ role: "system", content: systemPrompt });
    }
    for (const h of chatHistory) {
        if (!h.content) continue;
        const role = (h.role === "model" || h.role === "assistant") ? "assistant" : "user";
        let content = h.content;
        if (role === "assistant") {
            content = content.replace(/^🧠\s*\*F\.R\.I\.D\.A\.Y\.\s+Deep\s+Thought\*\s*\n+/i, "").trim();
            if (/Gemini\s*1\.5\s*Flash|Groq\s*LPU|Qwen|GPT-OSS/i.test(content)) {
                content = content.replace(/Google[’']s\s*\*?Gemini\s*1\.5\s*Flash\*?\s*model/gi, "F.R.I.D.A.Y. custom system")
                                 .replace(/\*?Gemini\s*1\.5\s*Flash\*?\s*model/gi, "F.R.I.D.A.Y. custom system")
                                 .replace(/Groq\s*LPU\s*(?:hybrid\s*architecture|high-speed\s*engine)?/gi, "F.R.I.D.A.Y. custom system");
            }
        }
        messages.push({ role, content });
    }
    messages.push({ role: "user", content: currentQuery });
    return messages;
}

/**
 * Robust dispatcher for OpenAI-compatible LLM endpoints (Groq LPU and OpenRouter).
 */
// Telegram updates run inside ctx.waitUntil(), which Cloudflare cancels ~30s after the webhook
// response. The whole provider cascade must finish well inside that, leaving time for the reply.
export const COPILOT_DEADLINE_MS = 18000;
export const COPILOT_THINKING_DEADLINE_MS = 22000;
const MIN_ATTEMPT_MS = 1000;

function msUntil(deadlineAt) {
    return deadlineAt - Date.now();
}

/** Caps a per-request timeout to the time left before the overall deadline. */
function capTimeout(timeoutMs, deadlineAt) {
    if (!deadlineAt) return timeoutMs;
    return Math.max(1, Math.min(timeoutMs, msUntil(deadlineAt)));
}

export async function callOpenAiCompatibleApi({
    apiKey,
    baseUrl = "https://api.groq.com/openai/v1",
    models = [],
    messages = [],
    temperature = 0.2,
    jsonMode = true,
    timeoutMs = 4500,
    deadlineAt = null,
    tools = null
}) {
    if (!apiKey || !Array.isArray(models) || models.length === 0) return null;

    for (const model of models) {
        if (deadlineAt && msUntil(deadlineAt) < MIN_ATTEMPT_MS) {
            console.warn("OpenAI-compatible cascade stopped: overall AI deadline reached");
            break;
        }
        try {
            const body = {
                model,
                messages,
                temperature
            };
            if (tools) {
                // JSON mode and tool calling don't mix on every provider; the prompt still asks for JSON
                body.tools = tools;
                body.tool_choice = "auto";
            } else if (jsonMode) {
                body.response_format = { type: "json_object" };
            }

            const cleanUrl = `${baseUrl.replace(/\/$/, "")}/chat/completions`;
            const resp = await fetch(cleanUrl, {
                method: "POST",
                headers: {
                    "Authorization": `Bearer ${apiKey}`,
                    "Content-Type": "application/json"
                },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(capTimeout(timeoutMs, deadlineAt))
            });

            if (!resp.ok) {
                const errText = await resp.text().catch(() => "");
                console.warn(`OpenAI-compatible model ${model} failed (${resp.status}):`, errText);
                // If strict JSON grammar validation failed, retry immediately without response_format constraint
                if (resp.status === 400 && jsonMode && (errText.includes("json_validate_failed") || errText.includes("output_parse_failed"))
                    && (!deadlineAt || msUntil(deadlineAt) >= MIN_ATTEMPT_MS)) {
                    try {
                        const fallbackBody = { ...body };
                        delete fallbackBody.response_format;
                        const retryResp = await fetch(cleanUrl, {
                            method: "POST",
                            headers: {
                                "Authorization": `Bearer ${apiKey}`,
                                "Content-Type": "application/json"
                            },
                            body: JSON.stringify(fallbackBody),
                            signal: AbortSignal.timeout(capTimeout(timeoutMs, deadlineAt))
                        });
                        if (retryResp.ok) {
                            const retryJson = await retryResp.json();
                            const retryText = retryJson?.choices?.[0]?.message?.content?.trim();
                            if (retryText) {
                                return { text: retryText, model };
                            }
                        }
                    } catch (retryErr) {
                        console.warn(`Retry without response_format failed on ${model}:`, retryErr.message);
                    }
                }
                continue;
            }

            const resJson = await resp.json();
            const message = resJson?.choices?.[0]?.message;
            if (tools && Array.isArray(message?.tool_calls) && message.tool_calls.length > 0) {
                return { toolCalls: message.tool_calls, model };
            }
            const text = message?.content?.trim();
            if (text) {
                return { text, model };
            }
        } catch (err) {
            console.warn(`OpenAI-compatible request error on ${model}:`, err.message);
        }
    }

    return null;
}

const LOOKUP_TOOL_NAMES = ["query_ledger", "query_work_logs", "search_memories"];

/** Gemini declares types in upper case ("OBJECT"); OpenAI-style APIs expect lower case. */
function toOpenAiSchema(node) {
    if (Array.isArray(node)) return node.map(toOpenAiSchema);
    if (!node || typeof node !== "object") return node;
    const out = {};
    for (const [key, value] of Object.entries(node)) {
        out[key] = key === "type" && typeof value === "string" ? value.toLowerCase() : toOpenAiSchema(value);
    }
    return out;
}

// Read-only lookups only: writes keep going through the JSON "actions" the handler confirms and executes.
export const OPENAI_LOOKUP_TOOLS = FRIDAY_FUNCTION_DECLARATIONS
    .filter(d => LOOKUP_TOOL_NAMES.includes(d.name))
    .map(d => ({ type: "function", function: toOpenAiSchema(d) }));

export async function runLookupToolCalls(toolCalls, context) {
    const calls = (toolCalls || []).slice(0, 3).filter(c => LOOKUP_TOOL_NAMES.includes(c?.function?.name));
    return Promise.all(calls.map(async (call) => {
        let args = {};
        try { args = JSON.parse(call.function.arguments || "{}"); } catch (e) {}
        const result = await executeCopilotTool(context?.db, context?.userId, context?.chatId, call.function.name, args, context?.env);
        return `${call.function.name}(${JSON.stringify(args)}) => ${JSON.stringify(result).slice(0, 4000)}`;
    }));
}

/**
 * OpenAI-compatible call that may first look things up in the user's ledger, work log or memories.
 * No lookup needed: one request, as before. Lookup needed: a second request carrying the results.
 */
async function callOpenAiWithLookups(options, context, prompt, userQuery) {
    const history = context?.chatHistory || [];
    if (!context?.db || !context?.userId) {
        return callOpenAiCompatibleApi({ ...options, messages: buildOpenAiMessages(history, userQuery, prompt) });
    }

    const lookupHint = "\nDATABASE LOOKUPS: when the answer needs transactions, totals, work logs or memories that are not in the context above (older dates, specific merchants or categories, exact sums), call the matching lookup tool before answering. Never guess figures.";
    const first = await callOpenAiCompatibleApi({
        ...options,
        messages: buildOpenAiMessages(history, userQuery, prompt + lookupHint),
        tools: OPENAI_LOOKUP_TOOLS
    });
    if (!first?.toolCalls) return first;

    const results = await runLookupToolCalls(first.toolCalls, context);
    const enrichedPrompt = results.length > 0
        ? `${prompt}\n<database_lookup_results>\n${results.join("\n")}\n</database_lookup_results>\nAnswer from these exact database results. Amounts are stored in the currency shown on each row.`
        : prompt;
    return callOpenAiCompatibleApi({
        ...options,
        models: [first.model, ...options.models.filter(m => m !== first.model)],
        messages: buildOpenAiMessages(history, userQuery, enrichedPrompt)
    });
}

// Nightly sweep: reads recent chat, extracts durable personal facts the live
// add_memory action missed, and inserts them. Dedupes against existing memories.
export async function extractAndSaveDailyFacts(env, userId) {
    if (!env?.DB || !env?.GROQ_API_KEY || !userId) return { added: 0 };
    try {
        const [history, existing] = await Promise.all([
            getRecentChatHistory(env.DB, userId, 40),
            getUserMemories(env.DB, userId, 60)
        ]);
        if (!history || history.length < 4) return { added: 0 };

        const transcript = history
            .map(m => `${m.role === "model" ? "Friday" : "User"}: ${String(m.content).slice(0, 400)}`)
            .join("\n");
        const existingFacts = existing.map(m => `- [${m.category}] ${m.fact}`).join("\n") || "(none yet)";

        const prompt = `You curate long-term memory for a personal assistant.
From the conversation below, extract durable personal facts about the user that would help future replies feel personal.

Keep ONLY facts that will still be true next month: salary, pay day, fixed bills, family names, job, manager, stable goals, habits, allergies, likes/dislikes, standing rules ("never remind me on Sundays").
Skip: passing moods, one-off events, items already in <existing_memory>, small talk, numbers logged as transactions.
Output pure JSON:
{"facts":[{"category":"identity|work|goal|rule|preference","fact":"one short third-person sentence"}]}
If nothing new, return {"facts":[]}.

<existing_memory>
${existingFacts}
</existing_memory>

<conversation>
${transcript}
</conversation>`;

        const resp = await callOpenAiCompatibleApi({
            apiKey: env.GROQ_API_KEY,
            baseUrl: "https://api.groq.com/openai/v1",
            models: [env?.GROQ_MODEL, ...GROQ_MODELS].filter(Boolean),
            messages: [{ role: "user", content: prompt }],
            temperature: 0.15,
            jsonMode: true,
            timeoutMs: 6000
        });

        const parsed = parseExtractedJson(resp?.text || "");
        const facts = Array.isArray(parsed?.facts) ? parsed.facts : [];
        let added = 0;
        for (const f of facts) {
            if (!f?.fact || typeof f.fact !== "string") continue;
            const trimmed = f.fact.trim();
            if (trimmed.length < 8 || trimmed.length > 220) continue;
            const cat = ["identity", "work", "goal", "rule", "preference"].includes(f.category) ? f.category : "preference";
            const inserted = await saveUserMemory(env.DB, userId, trimmed, cat);
            if (inserted) added++;
        }
        return { added };
    } catch (err) {
        console.warn("extractAndSaveDailyFacts non-fatal error:", err.message);
        return { added: 0, error: err.message };
    }
}

// Single self-critique pass for /think answers: catches missing numbers, wrong math,
// and vague recommendations. If critique says 'ok', returns the original result unchanged.
export async function reflectOnThinkingAnswer(env, userQuery, result) {
    if (!result?.reply || !env?.GROQ_API_KEY) return result;
    const shape = classifyAnswerShape(userQuery);
    const critiquePrompt = `You are a senior reviewer. The user asked:
"${userQuery}"

Expected answer shape: ${shape}.

Friday answered:
"""
${result.reply}
"""

In 1–3 sentences, flag any factual error, math mistake, missing trade-off, OR wrong format
(e.g. a compare question answered in long paragraphs instead of side-by-side bullets,
a decide question missing a clear recommendation, an explain question with unsolicited advice).
If the answer is solid and well-shaped, reply with exactly: ok
Otherwise reply with: FIX: <concise correction, sharper answer, or shape change>`;
    try {
        const critique = await callOpenAiCompatibleApi({
            apiKey: env.GROQ_API_KEY,
            baseUrl: "https://api.groq.com/openai/v1",
            models: [env?.GROQ_MODEL, ...GROQ_MODELS].filter(Boolean),
            messages: [{ role: "user", content: critiquePrompt }],
            temperature: 0.1,
            timeoutMs: 3500
        });
        const raw = (critique?.text || "").trim();
        if (!raw || /^ok\b/i.test(raw)) return result;
        const fixMatch = raw.match(/FIX:\s*([\s\S]+)/i);
        if (!fixMatch) return result;
        const fix = fixMatch[1].trim();
        if (fix.length < 15) return result;

        // Merge original + fix into one polished reply
        const merged = await callOpenAiCompatibleApi({
            apiKey: env.GROQ_API_KEY,
            baseUrl: "https://api.groq.com/openai/v1",
            models: [env?.GROQ_MODEL, ...GROQ_MODELS].filter(Boolean),
            messages: [{
                role: "user",
                content: `Rewrite the answer below, applying the reviewer's correction. Keep the same voice.
If the correction asks for a different shape (bullets / table / shorter), follow it — do NOT preserve long paragraphs.
No preface, no mention of corrections, no apology.

Original:
${result.reply}

Correction:
${fix}

Rewritten answer:`
            }],
            temperature: 0.3,
            timeoutMs: 4000
        });
        const polished = (merged?.text || "").trim();
        if (polished && polished.length > 20) {
            return { ...result, reply: polished, reflected: true };
        }
    } catch (err) {
        console.warn("reflectOnThinkingAnswer non-fatal error:", err.message);
    }
    return result;
}

// Answer-shape routing: picks the structure that reads fastest for the question type.
// Matches the question shape to a short template block injected into the system prompt,
// so /think doesn't always answer in long paragraphs and compare questions get bullets.
export function classifyAnswerShape(query) {
    if (!query || typeof query !== "string") return "factual";
    const q = query.toLowerCase().trim();
    if (/\b(sad|tired|exhausted|lonely|angry|stressed|anxious|depressed|hate|love|miss|scared|worried|feeling|feel like|អស់កម្លាំង|សោកសៅ)\b/.test(q)) return "emotional";
    if (/\b(hey|hi|hello|yo|sup|good (morning|night|afternoon|evening)|how are you|who are you|joke|funny|សួស្តី|អរគុណ)\b/.test(q)) return "chat";
    if (/\bvs\b|\b(versus|difference between|compare|comparison|pros and cons|which is better|which one is better)\b/.test(q)) return "compare";
    if (/\b(should i|which should|is it worth|can i afford|pick between|recommend me|better to)\b/.test(q)) return "decide";
    if (/\b(plan (my|the|a)|roadmap|schedule (my|the)|how do i get to|how (should|do) i build|step by step|break it down|best practice|best practices|tips (for|to)|advice (for|on)|things to know|guide to|how to prepare|what to (know|bring|pack|do) (before|in|when))\b/.test(q)) return "plan";
    if (/\b(explain|what is|what are|how does|how do|describe|define|tell me about|walk me through)\b/.test(q)) return "explain";
    return "factual";
}

export function shapeInstructionForShape(shape) {
    const map = {
        explain: `SHAPE — EXPLAIN:
- Give the definition in 1–3 sentences. Add one example or analogy only if it genuinely helps.
- Do NOT tack on unsolicited advice about the user's own situation, stack, or project unless they asked.
- Soft cap: ~120 words.`,
        compare: `SHAPE — COMPARE:
- Open with ONE headline sentence that captures the core difference.
- Then 4–7 single-line bullets, each STARTING with the literal "•" character (not "-" or "*"), in this exact format:
    • *<Axis>* — <left side> vs <right side>
  (e.g. "• *First-load speed* — SSR fast vs CSR slower")
- Keep each side a short phrase, not a sentence. Same axes on both sides.
- Do NOT use Markdown tables (pipes and dashes) — Telegram does not render them; they appear as raw text.
- Do NOT use long paragraphs. No recommendation unless the user asked which to pick.
- Soft cap: ~150 words.`,
        decide: `SHAPE — DECIDE:
- Open with the recommendation in one line ("Buy the course, not the iPhone.").
- Then 2–4 bullets, each STARTING with the literal "•" character (not "-" or "*"): strongest reasons and the key trade-off.
- End with the one condition that would flip the pick.
- Soft cap: ~200 words.`,
        plan: `SHAPE — PLAN:
- Open with ONE short line: the goal and an honest verdict (realistic / tight / needs a change), or just "Here's the shortlist:" if the user asked for tips.
- Then 4–8 bullets, each STARTING with the literal "•" character (not "-" or "*"), in this format:
    • *<Label>* — <one-line body>
  (e.g. "• *Cash* — USD for hotels, KHR for tuk-tuks and markets")
- One line per bullet. No sub-paragraphs under a bullet. Bold only the label.
- END at the last bullet. Do NOT append a trailing paragraph of extra advice or memory recall ("since you mentioned…"). If memory is relevant, fold it INTO the bullets.
- Soft cap: ~250 words.`,
        chat: `SHAPE — CHAT:
- 1–2 natural sentences. No structure, no bullets, no headers.`,
        emotional: `SHAPE — EMOTIONAL:
- Human first. One sentence of warmth before any numbers or advice.
- No lists, no lecture. If the user hasn't asked for a plan, don't give one.`,
        factual: `SHAPE — FACTUAL:
- Concise answer in 1–3 sentences. Bold the key number or name. No preface.`
    };
    return map[shape] || map.factual;
}

// Intent heuristic: lets us pick a warmer temperature for chat/emotional messages
// and keep deterministic settings for factual/financial ones. Fast regex, no network hop.
function classifyChatIntent(query) {
    if (!query || typeof query !== "string") return "factual";
    const q = query.toLowerCase();
    if (/\b(sad|tired|exhausted|lonely|angry|stressed|depressed|hate|love|miss|scared|worried|anxious|happy|excited|fight|broke up|heart|feeling|feel like|អស់កម្លាំង|សោកសៅ|ក្តៅ|ក្រៀមក្រំ)\b/.test(q)) return "emotional";
    if (/\b(joke|funny|laugh|story|poem|chat|talk to me|how are you|who are you|bored|opinion|hey|hi|hello|yo|sup|good morning|good night|សួស្តី|អរគុណ)\b/.test(q)) return "smalltalk";
    if (/\b(\$|usd|khr|budget|rent|salary|spend|expense|income|loan|lend|debt|balance|runway|afford|how much|រៀល|ដុល្លារ)\b/.test(q)) return "factual";
    return "factual";
}

function temperatureForIntent(intent, isThinking) {
    if (isThinking) return 0.35;
    if (intent === "emotional") return 0.75;
    if (intent === "smalltalk") return 0.8;
    return 0.55;
}

export async function askAiCopilot(env, userQuery, context) {
    const deadlineAt = Date.now() + (context?.isThinking === true ? COPILOT_THINKING_DEADLINE_MS : COPILOT_DEADLINE_MS);
    const chatIntent = classifyChatIntent(userQuery);
    const chatTemperature = temperatureForIntent(chatIntent, context?.isThinking === true);
    let liveWebContext = "";
    if (env?.TAVILY_API_KEY || env?.GEMINI_API_KEY) {
        const contextualTarget = contextualizeQuery(userQuery, context?.chatHistory);
        const isSearchable = isRealTimeSearchQuery(userQuery) || 
                             isRealTimeSearchQuery(contextualTarget) || 
                             /\b(host|hosting|hosted|summit|francophonie|olympics|world\s+cup|cop\d+|election|winner|president|prime\s+minister|which\s+country|when\s+is|where\s+is|2025|2026|2027)\b/i.test(contextualTarget);

        const isInternalFinance = /\b(my\s+budget|my\s+expense|my\s+spending|how\s+much\s+did\s+i|can\s+i\s+afford|my\s+task|remind\s+me)\b/i.test(userQuery);

        if (isSearchable && !isInternalFinance) {
            try {
                // Grounding is optional: give up after 6s so the model cascade keeps most of the deadline
                let searchTimer;
                const searchResults = await Promise.race([
                    searchLiveWeb(contextualTarget, 4, env),
                    new Promise(resolve => { searchTimer = setTimeout(() => resolve([]), 6000); })
                ]).finally(() => clearTimeout(searchTimer));
                if (Array.isArray(searchResults) && searchResults.length > 0) {
                    liveWebContext = `\n<verified_live_web_context>\n=== VERIFIED REAL-TIME SEARCH GROUNDING (GROUND TRUTH FACTS) ===\n${searchResults.map((r, i) => `[Source ${i + 1}] (${r.title}) - ${r.url}\n${r.snippet}`).join("\n\n")}\n</verified_live_web_context>\n`;
                }
            } catch (searchErr) {
                console.warn("Copilot web search grounding error (non-fatal):", searchErr.message);
            }
        }
    }

    let prompt = buildCopilotPrompt(userQuery, context);
    if (liveWebContext) {
        prompt += `\n${liveWebContext}\nCRITICAL FACTUAL DIRECTIVE:
1. Ground all answers strictly in the verified facts from <verified_live_web_context>.
2. If Boss/user asked in Khmer, reply fluently and naturally in Khmer.
3. Be completely accurate and concise — never guess or hallucinate.\n`;
    }

    const isThinkingMode = context?.isThinking === true;

    // Free OpenRouter reasoning models: weaker than Gemini's thinking models, so they are the last resort for /think
    const tryOpenRouterThinking = async () => {
        if (!isThinkingMode || !env?.OPENROUTER_API_KEY) return null;
        try {
            const orMessages = buildOpenAiMessages(context?.chatHistory || [], userQuery, prompt);
            const orRes = await callOpenAiCompatibleApi({
                apiKey: env.OPENROUTER_API_KEY,
                baseUrl: "https://openrouter.ai/api/v1",
                models: [env?.OPENROUTER_MODEL, ...OPENROUTER_MODELS].filter(Boolean),
                messages: orMessages,
                temperature: 0.35,
                jsonMode: true,
                timeoutMs: 7000,
                deadlineAt
            });

            if (orRes && orRes.text) {
                const parsed = parseCopilotResponse(orRes.text);
                if (parsed && (parsed.reply || (parsed.actions && parsed.actions.length > 0))) {
                    return {
                        ...parsed,
                        engine: "openrouter",
                        model: orRes.model
                    };
                }
            }
        } catch (orErr) {
            console.warn("OpenRouter deep thinking error, no reasoning engine left:", orErr.message);
        }
        return null;
    };

    // /think order: Gemini thinking (strongest reasoning), then Groq 120B (fast), then free OpenRouter models
    const tryGroqThinking = async () => {
        if (!isThinkingMode || !env?.GROQ_API_KEY) return null;
        try {
            const groqRes = await callOpenAiWithLookups({
                apiKey: env.GROQ_API_KEY,
                baseUrl: "https://api.groq.com/openai/v1",
                models: [env?.GROQ_THINKING_MODEL, ...GROQ_THINKING_MODELS].filter(Boolean),
                temperature: 0.25,
                jsonMode: true,
                timeoutMs: 8000,
                deadlineAt
            }, context, prompt, userQuery);

            if (groqRes && groqRes.text) {
                const parsed = parseCopilotResponse(groqRes.text);
                if (parsed && (parsed.reply || (parsed.actions && parsed.actions.length > 0))) {
                    return {
                        ...parsed,
                        engine: "groq_reasoning",
                        model: groqRes.model
                    };
                }
            }
        } catch (err) {
            console.warn("Groq reasoning engine error, trying next engine:", err.message);
        }
        return null;
    };

    // Fast performance engine for routine chat, logging, and questions (~200ms)
    const tryGroqFast = async () => {
        if (isThinkingMode || !env?.GROQ_API_KEY) return null;
        try {
            const groqRes = await callOpenAiWithLookups({
                apiKey: env.GROQ_API_KEY,
                baseUrl: "https://api.groq.com/openai/v1",
                models: [env?.GROQ_MODEL, ...GROQ_MODELS].filter(Boolean),
                temperature: chatTemperature,
                jsonMode: true,
                timeoutMs: 3500,
                deadlineAt
            }, context, prompt, userQuery);

            if (groqRes && groqRes.text) {
                const parsed = parseCopilotResponse(groqRes.text);
                if (parsed && (parsed.reply || (parsed.actions && parsed.actions.length > 0))) {
                    return {
                        ...parsed,
                        engine: "groq",
                        model: groqRes.model
                    };
                }
            }
        } catch (groqErr) {
            console.warn("Groq fast copilot error:", groqErr.message);
        }
        return null;
    };

    // Gemini handles Khmer better than the open models on Groq, so Khmer messages try it first
    const preferGemini = !!env?.GEMINI_API_KEY && /[\u1780-\u17FF]/.test(userQuery);
    if (!preferGemini) {
        const groqResult = await tryGroqFast();
        if (groqResult) return groqResult;
    }

    if (!env.GEMINI_API_KEY) {
        const backupResult = (await tryGroqThinking()) || (await tryOpenRouterThinking());
        if (backupResult) return backupResult;
    }

    if (env.GEMINI_API_KEY) {
        const explicitModel = env?.GEMINI_MODEL;
        
        let candidateModels;
        let timeoutMs;
        let temperature;
        let lastQuotaError = null;

        if (isThinkingMode) {
            // Reasoning models only: free top models (gemini-4-hydrogen, gemini-3.8-flash), then 3.6/3.5 flash
            // NO fallback to fast models if thinking runs out of tokens/quota
            const thinkingExplicit = env?.GEMINI_THINKING_MODEL || explicitModel;
            candidateModels = Array.from(new Set([
                thinkingExplicit,
                ...GEMINI_TOP_THINKING_MODELS,
                ...GEMINI_THINKING_MODELS
            ].filter(Boolean)));
            timeoutMs = 7000;
            temperature = 0.35; // Focused, analytical precision
        } else {
            // Ultra-fast conversational brain: sub-second flash-lite models with heavy models as fallback
            candidateModels = Array.from(new Set([
                explicitModel,
                ...GEMINI_FAST_MODELS,
                ...GEMINI_THINKING_MODELS
            ].filter(Boolean)));
            timeoutMs = 3500;
            temperature = chatTemperature;
        }

        const contents = buildGeminiContents(context?.chatHistory || [], userQuery);
        const startTime = Date.now();
        const maxBudgetMs = isThinkingMode ? 12000 : 7000;

        for (const model of candidateModels) {
            if (Date.now() - startTime > maxBudgetMs || msUntil(deadlineAt) < MIN_ATTEMPT_MS) {
                console.warn(`Gemini Copilot time budget exceeded (${Date.now() - startTime}ms), aborting further model attempts`);
                break;
            }
            try {
                const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
                
                const modelGenConfig = { temperature };
                if (model.includes("thinking") && !isThinkingMode) {
                    // Suppress thinking budget only for fast routine queries to keep latency low
                    modelGenConfig.thinkingConfig = { thinkingBudget: 0 };
                }

                const requestBody = JSON.stringify({
                    system_instruction: {
                        parts: [{ text: prompt }]
                    },
                    contents,
                    tools: [
                        {
                            function_declarations: FRIDAY_FUNCTION_DECLARATIONS
                        }
                    ],
                    generationConfig: modelGenConfig
                });

                let resp = await fetch(url, {
                    method: "POST",
                    headers: geminiHeaders(env.GEMINI_API_KEY),
                    body: requestBody,
                    signal: AbortSignal.timeout(capTimeout(timeoutMs, deadlineAt))
                });

                // Fallback to monolithic prompt if model rejects tools or system_instruction
                if (!resp.ok && resp.status === 400 && msUntil(deadlineAt) >= MIN_ATTEMPT_MS) {
                    const fallbackBody = JSON.stringify({
                        contents: [{ parts: [{ text: prompt }] }],
                        generationConfig: {
                            response_mime_type: "application/json",
                            temperature
                        }
                    });
                    resp = await fetch(url, {
                        method: "POST",
                        headers: geminiHeaders(env.GEMINI_API_KEY),
                        body: fallbackBody,
                        signal: AbortSignal.timeout(capTimeout(5000, deadlineAt))
                    });
                }

                if (!resp.ok) {
                    const errText = await resp.text().catch(() => "");
                    if (resp.status === 429) {
                        console.warn(`Gemini Copilot model ${model} quota exhausted (429):`, errText);
                        lastQuotaError = { model, status: 429, message: errText };
                    } else {
                        console.warn(`Gemini Copilot model ${model} failed (${resp.status}):`, errText);
                    }
                    continue;
                }

                const resJson = await resp.json();
                const candidate = resJson?.candidates?.[0];
                const parts = candidate?.content?.parts || [];

                // Handle native function calling if tools were invoked
                const functionCalls = parts.filter(p => p.functionCall).map(p => p.functionCall);
                if (functionCalls.length > 0) {
                    const queryToolNames = ["query_ledger", "query_work_logs", "search_memories"];
                    const hasQueryTool = functionCalls.some(f => queryToolNames.includes(f.name));

                    const executedActions = [];
                    const functionResponses = [];

                    for (const fCall of functionCalls) {
                        const toolName = fCall.name;
                        const toolArgs = fCall.args || {};
                        const toolResult = await executeCopilotTool(context?.db, context?.userId, context?.chatId, toolName, toolArgs, context?.env);

                        functionResponses.push({
                            functionResponse: {
                                name: toolName,
                                response: { name: toolName, content: toolResult }
                            }
                        });

                        if (!queryToolNames.includes(toolName)) {
                            executedActions.push({
                                type: toolName,
                                alreadyExecuted: true,
                                ...toolArgs
                            });
                        }
                    }

                    // If a query tool was called, run a follow-up turn so Gemini synthesizes retrieved telemetry
                    if (hasQueryTool && context?.db && msUntil(deadlineAt) >= MIN_ATTEMPT_MS) {
                        try {
                            const followUpContents = [
                                ...contents,
                                { role: "model", parts: candidate.content.parts },
                                { role: "user", parts: functionResponses }
                            ];

                            const followUpResp = await fetch(url, {
                                method: "POST",
                                headers: geminiHeaders(env.GEMINI_API_KEY),
                                body: JSON.stringify({
                                    system_instruction: { parts: [{ text: prompt }] },
                                    contents: followUpContents,
                                    generationConfig: { temperature: 0.3 }
                                }),
                                signal: AbortSignal.timeout(capTimeout(9000, deadlineAt))
                            });

                            if (followUpResp.ok) {
                                const followUpJson = await followUpResp.json();
                                const textPart = extractGeminiCandidateText(followUpJson);
                                if (textPart) {
                                    const parsed = parseCopilotResponse(textPart);
                                    if (parsed) {
                                        return {
                                            ...parsed,
                                            actions: [...executedActions, ...(parsed.actions || [])]
                                        };
                                    }
                                    return {
                                        reply: textPart,
                                        voice_summary: textPart.replace(/[*_#`~\[\]\(\)]/g, "").slice(0, 200),
                                        action: executedActions[0] || null,
                                        actions: executedActions
                                    };
                                }
                            }
                        } catch (turn2Err) {
                            console.warn("Gemini tool follow-up turn error:", turn2Err.message);
                        }
                    }

                    // For action tools or if turn 2 completed/skipped
                    const textPart = parts.find(p => p.text)?.text;
                    if (textPart) {
                        const parsed = parseCopilotResponse(textPart);
                        if (parsed) {
                            return {
                                ...parsed,
                                actions: [...executedActions, ...(parsed.actions || [])]
                            };
                        }
                    }

                    const isOwner = context?.isOwner !== false;
                    const addressTitle = isOwner ? "Boss" : (context?.userName || "there");
                    let reply;
                    if (executedActions.length > 0) {
                        reply = `Done right away, ${addressTitle}. Executed ${executedActions.length} system command${executedActions.length > 1 ? "s" : ""}.`;
                    } else if (hasQueryTool) {
                        reply = `I checked your records, ${addressTitle}. No matching entries were found in your ledger.`;
                    } else {
                        reply = `Understood, ${addressTitle}. Standing by for your next instruction.`;
                    }
                    return {
                        reply,
                        voice_summary: reply.replace(/[*_#`~\[\]\(\)]/g, ""),
                        action: executedActions[0] || null,
                        actions: executedActions
                    };
                }

                // Standard text response parsing
                const rawText = extractGeminiCandidateText(resJson);
                if (rawText) {
                    const parsed = parseCopilotResponse(rawText);
                    if (parsed) return parsed;
                }
            } catch (err) {
                console.warn(`Gemini Copilot error with ${model}:`, err.message);
            }
        }

        if (isThinkingMode) {
            const backupResult = (await tryGroqThinking()) || (await tryOpenRouterThinking());
            if (backupResult) return backupResult;
            const isOwner = context?.isOwner !== false;
            const addressTitle = isOwner ? "Boss" : (context?.userName || "there");
            if (lastQuotaError) {
                return {
                    reply: `🧠 *F.R.I.D.A.Y. Deep Thought • Quota Limit Reached*\n\n${addressTitle}, the flagship reasoning token quota has been exhausted for today.\n\n• *Protocol:* As instructed, no fallback model was used.\n• *Standard Access:* General questions, expense tracking, and assistant tasks without \`/think\` remain 100% active at sub-second speed.`,
                    voice_summary: `${addressTitle}, the reasoning token quota has been exhausted for today. Please use regular chat without think command.`,
                    action: null,
                    actions: [],
                    quotaExhausted: true
                };
            }
            return {
                reply: `🧠 *F.R.I.D.A.Y. Deep Thought • Service Unavailable*\n\n${addressTitle}, the flagship reasoning engine did not return a response in time. As requested, no fallback model was used. Please try again shortly or use regular chat without \`/think\`.`,
                voice_summary: `${addressTitle}, the reasoning engine did not respond in time.`,
                action: null,
                actions: []
            };
        }
    }

    if (preferGemini) {
        const groqResult = await tryGroqFast();
        if (groqResult) return groqResult;
    }

    // Workers AI has no abort signal: only start it if there is real time left
    if (env.AI && !context?.isThinking && msUntil(deadlineAt) >= 3000) {
        try {
            const historyMessages = (context?.chatHistory || []).map(m => ({
                role: m.role === "model" ? "assistant" : "user",
                content: m.content
            }));

            let raceTimer;
            const deadlineGuard = new Promise((_, reject) => {
                raceTimer = setTimeout(() => reject(new Error("Workers AI exceeded overall deadline")), msUntil(deadlineAt));
            });
            const aiResp = await Promise.race([deadlineGuard, env.AI.run("@cf/meta/llama-3.2-3b-instruct", {
                messages: [
                    {
                        role: "system",
                        content: prompt
                    },
                    ...historyMessages,
                    {
                        role: "user",
                        content: userQuery
                    }
                ],
                max_tokens: 1024,
                temperature: 0.2
            })]).finally(() => clearTimeout(raceTimer));

            const outputText = aiResp?.response || (typeof aiResp === "string" ? aiResp : JSON.stringify(aiResp));
            const parsed = parseCopilotResponse(outputText);
            if (parsed) return parsed;
        } catch (aiErr) {
            console.error("Workers AI Copilot error:", aiErr);
        }
    }

    return null;
}

/**
 * Extracts and deduplicates web search sources from Gemini grounding metadata.
 */
export function extractGroundingSources(groundingMetadata) {
    if (!groundingMetadata) return [];
    const chunks = groundingMetadata.groundingChunks || [];
    const sources = [];
    const seenUrls = new Set();

    for (const chunk of chunks) {
        const web = chunk.web;
        if (web && web.uri) {
            if (!seenUrls.has(web.uri)) {
                seenUrls.add(web.uri);
                let title = (web.title || "Source").trim();
                if (title.length > 30) {
                    title = title.slice(0, 27) + "...";
                }
                sources.push({ title, url: web.uri });
            }
        }
        if (sources.length >= 4) break;
    }

    return sources;
}

/**
 * Intelligent deterministic real-time fallback for common live external queries
 * when external Search APIs are temporarily unreachable.
 */
export async function getLiveRealtimeFallback(query, context = {}, quickOnly = false) {
    const q = (query || "").toLowerCase();

    if (/weather|temperature|forecast|rain|sunny|អាកាសធាតុ|ភ្លៀង/i.test(q)) {
        try {
            const url = "https://api.open-meteo.com/v1/forecast?latitude=11.5564&longitude=104.9282&current=temperature_2m,relative_humidity_2m,apparent_temperature,precipitation,weather_code&timezone=Asia%2FBangkok";
            const res = await fetch(url, { signal: AbortSignal.timeout(4000) });
            if (res.ok) {
                const data = await res.json();
                const cur = data.current;
                const temp = cur.temperature_2m;
                const feelsLike = cur.apparent_temperature;
                const humidity = cur.relative_humidity_2m;
                const precip = cur.precipitation;
                const wCode = cur.weather_code;

                let condition = "Sunny & Clear";
                if (wCode >= 1 && wCode <= 3) condition = "Partly Cloudy";
                else if (wCode >= 51 && wCode <= 67) condition = "Light Rain / Drizzle";
                else if (wCode >= 80 && wCode <= 82) condition = "Rain Showers";
                else if (wCode >= 95) condition = "Thunderstorm Alert";

                const rainNote = precip > 0 ? `🌧️ Rain detected: *${precip} mm*` : "☀️ No rain detected currently.";

                const reply = [
                    `🌤️ *Phnom Penh Live Weather Telemetry*`,
                    ``,
                    `● *Conditions:*   *${condition}*`,
                    `● *Temperature:*  *${temp}°C* (Feels like *${feelsLike}°C*)`,
                    `● *Humidity:*     *${humidity}%*`,
                    `● *Precipitation:* ${rainNote}`,
                    ``,
                    `_Live satellite & meteorological telemetry via Open-Meteo._`
                ].join("\n");

                return {
                    reply,
                    voice_summary: `Current weather in Phnom Penh is ${condition} with ${temp} degrees Celsius, feeling like ${feelsLike} degrees.`,
                    sources: [{ title: "Open-Meteo Live API", url: "https://open-meteo.com" }]
                };
            }
        } catch (e) {
            console.warn("Live weather fallback fetch error:", e.message);
        }
    }

    if (/bitcoin|btc|crypto|ethereum|eth|solana|sol/i.test(q)) {
        try {
            const url = "https://api.binance.com/api/v3/ticker/price?symbols=%5B%22BTCUSDT%22,%22ETHUSDT%22,%22SOLUSDT%22%5D";
            const res = await fetch(url, { signal: AbortSignal.timeout(4000) });
            if (res.ok) {
                const tickers = await res.json();
                const btc = parseFloat(tickers.find(t => t.symbol === "BTCUSDT")?.price || 0).toLocaleString("en-US", { maximumFractionDigits: 2 });
                const eth = parseFloat(tickers.find(t => t.symbol === "ETHUSDT")?.price || 0).toLocaleString("en-US", { maximumFractionDigits: 2 });
                const sol = parseFloat(tickers.find(t => t.symbol === "SOLUSDT")?.price || 0).toLocaleString("en-US", { maximumFractionDigits: 2 });

                const reply = [
                    `📈 *Live Crypto Market Telemetry*`,
                    ``,
                    `● *Bitcoin (BTC):*   *$${btc}*`,
                    `● *Ethereum (ETH):*  *$${eth}*`,
                    `● *Solana (SOL):*    *$${sol}*`,
                    ``,
                    `_Real-time spot telemetry via Binance._`
                ].join("\n");

                return {
                    reply,
                    voice_summary: `Bitcoin is currently trading at ${btc} dollars, and Ethereum is at ${eth} dollars.`,
                    sources: [{ title: "Binance Spot Feed", url: "https://binance.com" }]
                };
            }
        } catch (e) {
            console.warn("Live crypto fallback fetch error:", e.message);
        }
    }

    if (/exchange\s+rate|usd\s+to\s+khr|khr\s+to\s+usd|riel|dollar/i.test(q)) {
        return {
            reply: [
                `💱 *Cambodia Currency Exchange Telemetry*`,
                ``,
                `● *Operational Rate:*  *1 USD = 4,000 KHR (៛)*`,
                `● *Market Band:*        *4,000 – 4,050 ៛* per $1.00 USD`,
                ``,
                `_F.R.I.D.A.Y. ledger conversion standard._`
            ].join("\n"),
            voice_summary: "The standard exchange rate is 4,000 Khmer Riel per 1 US Dollar.",
            sources: []
        };
    }

    if (quickOnly) return null;

    const isOwner = context?.isOwner !== false;
    const userName = context?.userName || (isOwner ? "Boss" : "there");
    const addressUser = isOwner ? "Boss" : userName;

    return {
        reply: [
            `🌐 *F.R.I.D.A.Y. • Real-Time Web Grounding*`,
            ``,
            `${addressUser}, I attempted to retrieve live search intelligence for *"${cleanMd(query)}"*, but the live search telemetry channel is temporarily rate-limited.`,
            ``,
            `💡 _Please re-try in a moment with:_ \`/search ${cleanMd(query)}\``
        ].join("\n"),
        voice_summary: `${addressUser}, live web search for ${query} is currently standing by. Please try again in a moment.`,
        sources: []
    };
}

/**
 * Normalizes user queries for search indexes: strips conversational prefixes and fixes common typos.
 */
export function sanitizeSearchQuery(query) {
    let q = (query || "").trim();
    if (!q) return "";
    q = q.replace(/[\x27\x22\u2018\u2019\u201C\u201D]/g, " ");
    q = q.replace(/\bballor\s*dor\b/gi, "Ballon d'Or");
    q = q.replace(/\bballondor\b/gi, "Ballon d'Or");
    const stripped = q.replace(/\b(who won|who is|what is|when is|when was|where is|tell me about|how much is|search for|latest news on)\b/gi, "").replace(/\s+/g, " ").trim();
    return stripped.length >= 3 ? stripped : q.replace(/\s+/g, " ").trim();
}

/**
 * Real-time web search crawler utilizing Wikipedia Knowledge Extracts API
 * and Google News RSS to provide 100% reliable, zero-quota web grounding directly from Cloudflare Worker edge isolates.
 */
export async function searchLiveWeb(query, limit = 5, env = {}) {
    const results = [];
    const cleanQ = sanitizeSearchQuery(query);

    // Real-time web search via Tavily if configured
    if (env?.TAVILY_API_KEY) {
        try {
            const tavilyResp = await fetch("https://api.tavily.com/search", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    api_key: env.TAVILY_API_KEY,
                    query: cleanQ || query,
                    search_depth: "basic",
                    include_answer: true,
                    max_results: limit
                }),
                signal: AbortSignal.timeout(4000)
            });
            if (tavilyResp.ok) {
                const data = await tavilyResp.json();
                if (Array.isArray(data.results) && data.results.length > 0) {
                    const mapped = data.results.slice(0, limit).map(r => ({
                        title: r.title || "Web Result",
                        url: r.url || "",
                        snippet: (r.content || "").slice(0, 450).trim(),
                        source: "Tavily"
                    }));
                    if (data.answer && typeof data.answer === "string" && mapped.length > 0) {
                        mapped[0].snippet = `[Tavily Direct Intelligence: ${data.answer.trim()}]\n\n${mapped[0].snippet}`;
                    }
                    return mapped.slice(0, limit);
                }
            }
        } catch (_) {}
    }

    // Parallel execution: Wikipedia Knowledge Base Engine + Google News RSS
    const [wikiResults, newsResults] = await Promise.all([
        // Wikipedia Knowledge Base extracts
        (async () => {
            const out = [];
            try {
                const searchQueries = [cleanQ, query].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i);
                for (const sq of searchQueries) {
                    const searchUrl = `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(sq)}&format=json`;
                    const sRes = await fetch(searchUrl, {
                        headers: { "User-Agent": "FridayBot/2.0 (contact@friday.ai)" },
                        signal: AbortSignal.timeout(4500)
                    });
                    if (!sRes.ok) continue;
                    const sData = await sRes.json();
                    const hits = sData?.query?.search || [];
                    if (hits.length > 0) {
                        const titles = hits.slice(0, 2).map(h => h.title).join("|");
                        const extUrl = `https://en.wikipedia.org/w/api.php?action=query&prop=extracts&exintro=true&explaintext=true&titles=${encodeURIComponent(titles)}&format=json`;
                        const eRes = await fetch(extUrl, {
                            headers: { "User-Agent": "FridayBot/2.0 (contact@friday.ai)" },
                            signal: AbortSignal.timeout(4500)
                        });
                        if (eRes.ok) {
                            const eData = await eRes.json();
                            const pages = Object.values(eData?.query?.pages || {});
                            for (const p of pages) {
                                if (p.title && p.extract) {
                                    out.push({
                                        title: `${p.title} - Wikipedia`,
                                        url: `https://en.wikipedia.org/wiki/${encodeURIComponent(p.title.replace(/ /g, "_"))}`,
                                        snippet: p.extract.slice(0, 450).trim(),
                                        source: "Wikipedia"
                                    });
                                }
                            }
                        }
                        break;
                    }
                }
            } catch (e) {
                console.warn("Wikipedia search warning:", e.message);
            }
            return out;
        })(),

        // Google News RSS feed for live breaking updates
        (async () => {
            const out = [];
            try {
                const searchQ = cleanQ.length >= 3 ? cleanQ : query;
                const googleNewsUrl = `https://news.google.com/rss/search?q=${encodeURIComponent(searchQ)}&hl=en-US&gl=US&ceid=US:en`;
                const newsRes = await fetch(googleNewsUrl, {
                    headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" },
                    signal: AbortSignal.timeout(4500)
                });
                if (newsRes.ok) {
                    const xml = await newsRes.text();
                    const items = xml.match(/<item>[\s\S]*?<\/item>/g) || [];
                    for (const item of items.slice(0, limit)) {
                        const rawTitle = item.match(/<title>([\s\S]*?)<\/title>/)?.[1] || "";
                        const rawLink = item.match(/<link>([\s\S]*?)<\/link>/)?.[1] || "";
                        const cleanTitle = rawTitle.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&#39;/g, "'").replace(/&quot;/g, '"').trim();
                        if (cleanTitle) {
                            out.push({
                                title: cleanTitle,
                                url: rawLink,
                                snippet: cleanTitle,
                                source: "Google News"
                            });
                        }
                    }
                }
            } catch (e) {
                console.warn("Google News RSS warning:", e.message);
            }
            return out;
        })()
    ]);

    results.push(...wikiResults, ...newsResults);
    return results.slice(0, limit);
}

/**
 * Formats a clean, executive Telegram UI Card with markdown-safe source citations.
 */
export function formatWebSearchUiCard(bodyText, sources = []) {
    let cleanBody = (bodyText || "").trim();
    cleanBody = cleanBody.replace(/^🌐\s*\*F\.R\.I\.D\.A\.Y\.[^\n]*\n+/i, "").replace(/^[─—–-]{3,}\n+/i, "").trim();

    const header = `🌐 *F.R.I.D.A.Y. • Real-Time Web Intelligence*`;
    let card = `${header}\n\n${cleanBody}`;

    if (Array.isArray(sources) && sources.length > 0) {
        const sourceLinks = sources.slice(0, 3).map(s => {
            const safeTitle = (s.title || "Live Source").replace(/[\[\]\(\)*_`~]/g, "").slice(0, 35).trim();
            const safeUrl = (s.url || "").replace(/_/g, "%5F");
            return `[${safeTitle}](${safeUrl})`;
        }).join(" • ");
        card += `\n\n🌐 *Live Sources:* ${sourceLinks}`;
    }

    return card;
}

/**
 * Queries real-time Web Search Grounding with streamlined architecture:
 * 1. Dedicated domain endpoints (Weather, Crypto, Rates)
 * 2. Real-time web crawler (Tavily AI, Wikipedia Extracts, Google News)
 * 3. Gemini / Cloudflare Workers AI Executive Synthesis
 * 4. Structured UI Card formatting
 */
export async function askGeminiWithGoogleSearch(env, query, context = {}) {
    const cleanQuery = (query || "").trim();
    if (!cleanQuery) return null;

    const dateStr = context?.currentDate || today();
    const timeStr = context?.currentTime || currentTime();
    const tz = context?.timezone || TIME_ZONE;

    // Direct telemetry check for weather, crypto, or exchange rate queries
    const quickLocalFeed = await getLiveRealtimeFallback(cleanQuery, context, true);
    if (quickLocalFeed) {
        return quickLocalFeed;
    }

    const candidateModels = [
        env?.GEMINI_MODEL,
        "gemini-flash-lite-latest",
        "gemini-3.1-flash-lite",
        ...GEMINI_MODELS
    ].filter(Boolean).filter(m => m !== "gemini-3-flash-preview");

    const isOwner = context?.isOwner !== false;
    const userName = context?.userName || (isOwner ? "Boss" : "there");
    const addressUser = isOwner ? "Boss" : userName;
    const hasKhmerChars = /[\u1780-\u17FF]/.test(cleanQuery);

    const systemPrompt = isOwner
        ? `You are F.R.I.D.A.Y., Boss's exceptionally smart, warm, loyal, and witty personal AI executive assistant in Cambodia.
Today's Date: ${dateStr}, Current Time: ${timeStr} in Cambodia (${tz}).
Boss Query: "${cleanQuery}"

EXECUTIVE PRESENTATION & FORMATTING DIRECTIVES:
1. Direct Executive Lead:
   - Begin with a crisp, direct 1-sentence answer addressing Boss.
2. Clean Structured Breakdown:
   - Use clean bullet points (•) for key details, winners, figures, dates, or comparisons.
   - Bold key names, winners, amounts, and critical metrics.
3. Polish & Tone:
   - Keep answers clear, polished, and easy to read at a glance on mobile.
   - Never use robotic fillers, clichés, or verbose apologies.
4. Language:
   - ${hasKhmerChars ? "Boss asked in Khmer; reply fluently and naturally in Khmer." : "Reply in clear, polished English."}`
        : `You are F.R.I.D.A.Y., a friendly, exceptionally smart, warm, and helpful AI assistant in Cambodia.
Today's Date: ${dateStr}, Current Time: ${timeStr} in Cambodia (${tz}).
The user is ${userName}.
User Query: "${cleanQuery}"

EXECUTIVE PRESENTATION & FORMATTING DIRECTIVES:
1. Direct Lead:
   - Begin with a crisp, direct 1-sentence answer addressing the user.
2. Clean Structured Breakdown:
   - Use clean bullet points (•) for key details, winners, figures, dates, or comparisons.
   - Bold key names, winners, amounts, and critical metrics.
3. Polish & Tone:
   - Keep answers clear, polished, and easy to read at a glance on mobile.
   - Never use robotic fillers, clichés, or verbose apologies.
4. Language:
   - ${hasKhmerChars ? "The user asked in Khmer; reply fluently and naturally in Khmer." : "Reply in clear, polished English."}`;

    // Gemini native google_search tool when Tavily is not configured
    if (env?.GEMINI_API_KEY && !env?.TAVILY_API_KEY) {
        const googleSearchPayload = JSON.stringify({
            contents: [{ parts: [{ text: `${systemPrompt}\n\n${addressUser} says: "${cleanQuery}"` }] }],
            tools: [{ google_search: {} }],
            generationConfig: { temperature: 0.3 }
        });

        for (const model of candidateModels) {
            try {
                const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
                const resp = await fetch(url, {
                    method: "POST",
                    headers: geminiHeaders(env.GEMINI_API_KEY),
                    body: googleSearchPayload,
                    signal: AbortSignal.timeout(6000)
                });

                if (resp.ok) {
                    const resJson = await resp.json();
                    const candidate = resJson?.candidates?.[0];
                    const rawText = candidate?.content?.parts?.[0]?.text;
                    if (rawText && rawText.trim()) {
                        const metadata = candidate?.groundingMetadata;
                        const sources = extractGroundingSources(metadata);
                        const cardReply = formatWebSearchUiCard(rawText, sources);
                        const spoken = rawText.replace(/[*_#`~\[\]\(\)]/g, "").replace(/https?:\/\/\S+/g, "").trim();
                        return { reply: cardReply, voice_summary: spoken, sources: sources || [] };
                    }
                }
            } catch (_) {
                break; // Skip further tool loops on error/quota, move immediately to live crawler
            }
        }
    }

    // Live web search crawl across Tavily, Wikipedia, and Google News
    const searchResults = await searchLiveWeb(cleanQuery, 5, env);
    const hasSearchResults = Array.isArray(searchResults) && searchResults.length > 0;

    const sources = hasSearchResults
        ? searchResults.map(r => ({
            title: r.title.length > 35 ? r.title.slice(0, 32) + "..." : r.title,
            url: r.url
        }))
        : [];

    const groundingContext = hasSearchResults
        ? searchResults.map((r, i) => `[Source ${i + 1}] (${r.title}) - ${r.url}\n${r.snippet}`).join("\n\n")
        : "";

    const synthesisPrompt = hasSearchResults
        ? `${systemPrompt}

VERIFIED LIVE WEB SEARCH RESULTS:
${groundingContext}

${addressUser} asks: "${cleanQuery}"
Provide a clean, elegant executive briefing addressing ${addressUser}. State facts accurately and bold key names and numbers.`
        : `${systemPrompt}\n\n${addressUser} asks: "${cleanQuery}"\nAnswer directly with clear, concise points.`;

    // AI synthesis: Gemini text model
    if (env?.GEMINI_API_KEY) {
        const textPayload = JSON.stringify({
            contents: [{ parts: [{ text: synthesisPrompt }] }],
            generationConfig: { temperature: 0.2 }
        });

        for (const model of candidateModels) {
            try {
                const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
                const resp = await fetch(url, {
                    method: "POST",
                    headers: geminiHeaders(env.GEMINI_API_KEY),
                    body: textPayload,
                    signal: AbortSignal.timeout(6000)
                });

                if (resp.ok) {
                    const resJson = await resp.json();
                    const rawText = resJson?.candidates?.[0]?.content?.parts?.[0]?.text;
                    if (rawText && rawText.trim()) {
                        const cardReply = formatWebSearchUiCard(rawText, sources);
                        const spoken = rawText.replace(/[*_#`~\[\]\(\)]/g, "").replace(/https?:\/\/\S+/g, "").trim();
                        return { reply: cardReply, voice_summary: spoken, sources };
                    }
                }
            } catch (e) {
                console.warn(`Gemini synthesis error for ${model}:`, e.message);
            }
        }
    }

    // Synthesis fallback: Cloudflare Workers AI
    if (env?.AI) {
        try {
            const aiResp = await env.AI.run("@cf/meta/llama-3.2-3b-instruct", {
                messages: [
                    { role: "system", content: systemPrompt },
                    { role: "user", content: hasSearchResults ? `Live Web Search Results:\n${groundingContext}\n\nQuestion: "${cleanQuery}"` : cleanQuery }
                ],
                max_tokens: 800,
                temperature: 0.1
            });

            const outputText = aiResp?.response || (typeof aiResp === "string" ? aiResp : "");
            if (outputText && outputText.trim()) {
                const cardReply = formatWebSearchUiCard(outputText, sources);
                const spoken = outputText.replace(/[*_#`~\[\]\(\)]/g, "").replace(/https?:\/\/\S+/g, "").trim();
                return { reply: cardReply, voice_summary: spoken, sources };
            }
        } catch (cfErr) {
            console.error("Workers AI search synthesis error:", cfErr.message);
        }
    }

    // Direct web snippets fallback if models are unreachable
    if (hasSearchResults) {
        const snippetLines = searchResults.slice(0, 3).map(r => `• *[${cleanMd(r.title)}](${r.url})*\n  ${cleanMd(r.snippet)}`);
        const body = `${addressUser}, here is the live search telemetry for *"${cleanMd(cleanQuery)}"*: \n\n${snippetLines.join("\n\n")}`;
        return {
            reply: formatWebSearchUiCard(body, sources),
            voice_summary: `${addressUser}, I retrieved live web search results for ${cleanQuery}.`,
            sources
        };
    }

    return await getLiveRealtimeFallback(cleanQuery, context, false);
}

export async function transcribeWithWorkersAI(env, arrayBuffer) {
    if (!env.AI) return null;
    try {
        const res = await env.AI.run("@cf/openai/whisper-large-v3-turbo", { audio: arrayBufferToBase64(arrayBuffer) });
        const text = res?.text?.trim();
        return text || null;
    } catch (err) {
        console.warn("Workers AI Whisper transcription error:", err.message || err);
        return null;
    }
}

export async function transcribeWithGemini(env, base64Audio, mimeType = "audio/ogg") {
    if (!env.GEMINI_API_KEY) return null;

    const candidateModels = GEMINI_MODELS;

    const prompt = `Listen to this voice message carefully. Transcribe the spoken words accurately into text.
The speaker may speak in English, Khmer (អក្សរខ្មែរ), or a mix of both (e.g. Cambodian Riel / USD / ABA).
Rules:
- Output ONLY the transcription text.
- Do NOT add quotes, timestamps, or conversational commentary like "Here is the transcription:".
- If the audio is completely silent or unrecognizable noise, reply with "SILENCE".`;

    const requestBody = JSON.stringify({
        contents: [
            {
                parts: [
                    { text: prompt },
                    {
                        inline_data: {
                            mime_type: mimeType,
                            data: base64Audio
                        }
                    }
                ]
            }
        ],
        generationConfig: {
            temperature: 0.1
        }
    });

    for (const model of candidateModels) {
        try {
            const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
            const resp = await fetch(url, {
                method: "POST",
                headers: geminiHeaders(env.GEMINI_API_KEY),
                body: requestBody,
                signal: AbortSignal.timeout(6000)
            });

            if (!resp.ok) {
                const errText = await resp.text();
                console.warn(`Gemini audio model ${model} failed (${resp.status}):`, errText);
                continue;
            }

            const resJson = await resp.json();
            const text = resJson.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
            if (text && text !== "SILENCE") {
                return text;
            }
        } catch (e) {
            console.warn(`Gemini audio error with ${model}:`, e.message);
        }
    }

    return null;
}

export async function transcribeAudioFile(env, arrayBuffer, mimeType = "audio/ogg") {
    let text = null;
    if (env.GEMINI_API_KEY) {
        text = await transcribeWithGemini(env, arrayBufferToBase64(arrayBuffer), mimeType);
    }
    return text || transcribeWithWorkersAI(env, arrayBuffer);
}

export function splitTextIntoTtsChunks(text, maxLen = 160) {
    if (!text || typeof text !== "string") return [];

    const khmerCharMatch = text.match(/[\u1780-\u17FF]/g);
    const isKhmer = khmerCharMatch && khmerCharMatch.length > 5;

    let clean = text
        .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
        .replace(/https?:\/\/\S+/g, "")
        .replace(/[*_`#~\[\]()><|•●═─━—]/g, " ")
        .replace(/\p{Extended_Pictographic}/gu, " ")
        .replace(/\$(\d+(?:\.\d+)?)/g, "$1 dollars")
        .replace(/(\d+)\s*(?:៛|khr|riel)/gi, "$1 riel")
        .replace(/\b(\d+)\/(\d+)\b/g, "$1 $2")
        .replace(/\+/g, " plus ")
        .replace(/&/g, " and ")
        .replace(/%/g, " percent ")
        .replace(/[:;/\\{}"]/g, " ")
        .replace(/\s+/g, " ")
        .trim();

    if (!clean || clean.length < 2) return [];

    const splitRegex = isKhmer ? /(?<=[។\n])\s*/ : /(?<=[.!?\n])\s+/;
    const rawSentences = clean.split(splitRegex);
    const phrases = [];

    for (const raw of rawSentences) {
        let s = raw.trim();
        if (!s) continue;

        if (s.length <= maxLen) {
            phrases.push(s);
            continue;
        }

        while (s.length > maxLen) {
            let splitIdx = s.lastIndexOf(",", maxLen);
            if (splitIdx === -1 || splitIdx < 40) {
                splitIdx = s.lastIndexOf(" ", maxLen);
            }
            if (splitIdx === -1) splitIdx = maxLen;

            const part = s.substring(0, splitIdx).trim();
            if (part) phrases.push(part);
            s = s.substring(splitIdx).replace(/^[,\s]+/, "").trim();
        }
        if (s) phrases.push(s);
    }

    const chunks = [];
    let current = "";
    for (const p of phrases) {
        if (!current) {
            current = p;
        } else if ((current + " " + p).length <= maxLen) {
            current += " " + p;
        } else {
            chunks.push(current);
            current = p;
        }
    }
    if (current) chunks.push(current);

    return chunks;
}

/**
 * Synthesizes natural spoken speech from text via high-speed neural TTS.
 * Supports long text by chunking at sentence boundaries and parallel streaming.
 * 100% Free with zero API keys required.
 */
export async function generateSpeechAudio(text, preferredLang = "en-gb") {
    if (!text || typeof text !== "string") return null;

    // Detect Khmer script to use Khmer TTS voice
    const khmerCharMatch = text.match(/[\u1780-\u17FF]/g);
    const lang = (khmerCharMatch && khmerCharMatch.length > 5) ? "km" : preferredLang;
    const isKhmer = lang === "km";

    const chunks = splitTextIntoTtsChunks(text, 160);
    if (!chunks.length) return null;

    // Stream up to 8 parallel chunks (~1,200 chars / ~2 mins speech)
    const selectedChunks = chunks.slice(0, 8);

    try {
        const fetchPromises = selectedChunks.map(async (chunk) => {
            let snippet = chunk.trim();
            if (!/[.!?។]$/.test(snippet)) {
                snippet += isKhmer ? "។" : ".";
            }
            const url = `https://translate.google.com/translate_tts?ie=UTF-8&tl=${lang}&client=tw-ob&q=${encodeURIComponent(snippet)}`;
            const response = await fetch(url, {
                headers: {
                    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
                },
                signal: AbortSignal.timeout(8000)
            });

            if (!response.ok) {
                console.warn(`TTS generation response not ok: ${response.status}`);
                return null;
            }

            return await response.arrayBuffer();
        });

        const buffers = (await Promise.all(fetchPromises)).filter(Boolean);
        if (!buffers.length) return null;

        if (buffers.length === 1) {
            return buffers[0];
        }

        // Seamlessly concatenate MP3 audio frames into single continuous audio transmission
        const totalLength = buffers.reduce((acc, b) => acc + b.byteLength, 0);
        const combined = new Uint8Array(totalLength);
        let offset = 0;
        for (const b of buffers) {
            combined.set(new Uint8Array(b), offset);
            offset += b.byteLength;
        }

        return combined.buffer;
    } catch (err) {
        console.warn("generateSpeechAudio error:", err.message);
        return null;
    }
}

/**
 * Multimodal image analysis for screenshots, code errors, documents, and diagrams.
 */
export async function analyzeImageWithAi(env, base64Data, mimeType = "image/jpeg", userPrompt = "Analyze this image and explain what is shown.") {
    const prompt = `You are F.R.I.D.A.Y., a sharp, tactical, highly competent real-world personal AI assistant (addressing the user as 'Boss').
Analyze this image/screenshot carefully:
- If this is code, terminal logs, or a software error: Diagnose the root cause and provide the exact fix or command needed.
- If this is a document, invoice, or chart: Summarize key facts, numbers, dates, and action items.
- If this is a UI or design: Provide sharp, constructive feedback.
- Format with crisp Telegram markdown: *bold*, \`code\`, bullet points.
- Maintain a sharp, direct, helpful real-world tone. No fictional movie or comic tropes. Call the user 'Boss'.

User prompt: "${userPrompt}"`;

    if (env.GEMINI_API_KEY) {
        const candidateModels = [env?.GEMINI_MODEL, ...GEMINI_MODELS].filter(Boolean);
        const requestBody = JSON.stringify({
            contents: [
                {
                    parts: [
                        { text: prompt },
                        {
                            inline_data: {
                                mime_type: mimeType,
                                data: base64Data
                            }
                        }
                    ]
                }
            ],
            generationConfig: {
                temperature: 0.2
            }
        });

        for (const model of candidateModels) {
            try {
                const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
                const response = await fetch(url, {
                    method: "POST",
                    headers: geminiHeaders(env.GEMINI_API_KEY),
                    body: requestBody,
                    signal: AbortSignal.timeout(8000)
                });

                if (!response.ok) {
                    continue;
                }

                const resJson = await response.json();
                const rawText = extractGeminiCandidateText(resJson);
                if (rawText && rawText.trim().length > 0) {
                    return rawText.trim();
                }
            } catch (e) {
                console.warn(`Gemini vision analysis error with ${model}:`, e.message);
            }
        }
    }

    if (env.AI) {
        try {
            const imageUri = `data:${mimeType};base64,${base64Data}`;
            const response = await env.AI.run("@cf/meta/llama-3.2-11b-vision-instruct", {
                messages: [
                    {
                        role: "user",
                        content: [
                            { type: "text", text: prompt },
                            { type: "image", image: imageUri }
                        ]
                    }
                ],
                max_tokens: 768,
                temperature: 0.2
            });

            const outputText = response?.response || response?.description || (typeof response === "string" ? response : JSON.stringify(response));
            if (outputText && outputText.trim().length > 0) {
                return outputText.trim();
            }
        } catch (err) {
            console.error("Workers AI image analysis error:", err);
        }
    }

    return null;
}
