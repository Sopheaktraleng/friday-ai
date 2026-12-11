import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
    FRIDAY_FUNCTION_DECLARATIONS,
    executeCopilotTool,
    askAiCopilot,
    parseExtractedPdfStatementJson,
    buildAiUserContext,
    shouldPerformHistoricalSearch,
    parseCopilotResponse,
    buildGeminiContents,
    buildOpenAiMessages
} from "../src/services/ai.js";
import {
    searchWorkLogs,
    searchUserMemories,
    searchHistoricalRecords,
    savePendingStatement,
    getPendingStatement,
    importPendingStatementTransactions,
    cleanupExpiredDatabaseRecords,
    getBudgetWarningText,
    getBudgetStatus
} from "../src/db/queries.js";
import {
    handlePdfDocument,
    selectOptimalOcrPhoto
} from "../src/modules/finance/scanner.js";
import { handleMessage } from "../src/handlers/message.js";
import { handleCallback } from "../src/handlers/callback.js";

describe("Core AI & Agentic Intelligence Adjustments", () => {
    let fetchSpy;

    beforeEach(() => {
        vi.restoreAllMocks();
    });

    afterEach(() => {
        if (fetchSpy) fetchSpy.mockRestore();
    });

    describe("1. Native Gemini Tool Calling (Function Calling)", () => {
        it("should expose complete function declarations for queries and system actions", () => {
            const toolNames = FRIDAY_FUNCTION_DECLARATIONS.map(t => t.name);
            expect(toolNames).toContain("query_ledger");
            expect(toolNames).toContain("query_work_logs");
            expect(toolNames).toContain("search_memories");
            expect(toolNames).toContain("add_expense");
            expect(toolNames).toContain("add_income");
            expect(toolNames).toContain("delete_last_transaction");
            expect(toolNames).toContain("set_currency");
            expect(toolNames).toContain("set_budget");
            expect(toolNames).toContain("add_work");
            expect(toolNames).toContain("add_reminder");
            expect(toolNames).toContain("add_memory");
        });

        it("executeCopilotTool should execute query_ledger tool", async () => {
            const rows = [
                { id: 1, date: "2026-10-25", amount: 4.5, currency: "USD", category: "Coffee", type: "expense" },
                { id: 2, date: "2026-10-24", amount: 12, currency: "USD", category: "Coffee", type: "expense" }
            ];
            const mockDb = {
                prepare: vi.fn().mockImplementation((sql) => ({
                    bind: vi.fn().mockReturnValue({
                        all: vi.fn().mockResolvedValue({
                            results: sql.includes("SUM(amount)")
                                ? [{ type: "expense", currency: "USD", total: 16.5, n: 2 }]
                                : rows
                        })
                    })
                }))
            };

            const result = await executeCopilotTool(mockDb, "user_1", "chat_1", "query_ledger", {
                category: "Coffee",
                from_date: "2026-10-01"
            });

            expect(result.success).toBe(true);
            expect(result.count).toBe(2);
            expect(result.totalUsd).toBe(16.5);
            expect(result.transactions.length).toBe(2);
        });

        it("executeCopilotTool should execute query_work_logs tool", async () => {
            const mockDb = {
                prepare: vi.fn().mockReturnValue({
                    bind: vi.fn().mockReturnValue({
                        all: vi.fn().mockResolvedValue({
                            results: [
                                { id: 10, date: "2026-10-25", time: "14:00", content: "Fixed auth migration bug", category: "Bugfix" }
                            ]
                        })
                    })
                })
            };

            const result = await executeCopilotTool(mockDb, "user_1", "chat_1", "query_work_logs", {
                query: "auth"
            });

            expect(result.success).toBe(true);
            expect(result.count).toBe(1);
            expect(result.tasks[0].content).toContain("auth");
        });

        it("executeCopilotTool should execute search_memories tool", async () => {
            const mockDb = {
                prepare: vi.fn().mockReturnValue({
                    bind: vi.fn().mockReturnValue({
                        all: vi.fn().mockResolvedValue({
                            results: [
                                { id: 3, fact: "Prefers iced Americano with no sugar", category: "preference" }
                            ]
                        })
                    })
                })
            };

            const result = await executeCopilotTool(mockDb, "user_1", "chat_1", "search_memories", {
                query: "Americano"
            });

            expect(result.success).toBe(true);
            expect(result.memories[0].fact).toContain("Americano");
        });

        it("executeCopilotTool should execute add_expense and add_income actions", async () => {
            const runFn = vi.fn().mockResolvedValue({});
            const mockDb = {
                prepare: vi.fn().mockReturnValue({
                    bind: vi.fn().mockReturnValue({
                        run: runFn
                    })
                })
            };

            const expResult = await executeCopilotTool(mockDb, "user_1", "chat_1", "add_expense", {
                amount: 8.5,
                currency: "USD",
                category: "Food"
            });
            expect(expResult.success).toBe(true);
            expect(expResult.recorded.amount).toBe(8.5);
            expect(expResult.recorded.type).toBe("expense");

            const incResult = await executeCopilotTool(mockDb, "user_1", "chat_1", "add_income", {
                amount: 500,
                currency: "USD",
                category: "Freelance"
            });
            expect(incResult.success).toBe(true);
            expect(incResult.recorded.amount).toBe(500);
            expect(incResult.recorded.type).toBe("income");
        });

        it("executeCopilotTool should execute add_work, add_reminder, add_memory, and system settings", async () => {
            const runFn = vi.fn().mockResolvedValue({});
            const mockDb = {
                prepare: vi.fn().mockReturnValue({
                    bind: vi.fn().mockReturnValue({
                        run: runFn,
                        first: vi.fn().mockResolvedValue({ id: 1 })
                    })
                })
            };

            const workRes = await executeCopilotTool(mockDb, "user_1", "chat_1", "add_work", {
                content: "Deployed v2.1 to production",
                category: "Release"
            });
            expect(workRes.success).toBe(true);
            expect(workRes.task).toBe("Deployed v2.1 to production");

            const remRes = await executeCopilotTool(mockDb, "user_1", "chat_1", "add_reminder", {
                title: "Call mom",
                time: "18:00",
                frequency: "once"
            });
            expect(remRes.success).toBe(true);
            expect(remRes.reminder.title).toBe("Call mom");

            const memRes = await executeCopilotTool(mockDb, "user_1", "chat_1", "add_memory", {
                fact: "Sister's birthday is Nov 12",
                category: "identity"
            });
            expect(memRes.success).toBe(true);
            expect(memRes.memory.fact).toBe("Sister's birthday is Nov 12");

            const currRes = await executeCopilotTool(mockDb, "user_1", "chat_1", "set_currency", {
                currency: "KHR"
            });
            expect(currRes.success).toBe(true);
            expect(currRes.currency).toBe("KHR");

            const budRes = await executeCopilotTool(mockDb, "user_1", "chat_1", "set_budget", {
                amount: 400,
                currency: "USD"
            });
            expect(budRes.success).toBe(true);
            expect(budRes.budgetLimitKhr).toBe(1600000);
        });

        it("askAiCopilot should execute tool calls in agentic loop and formulate natural reply", async () => {
            let callCount = 0;
            const mockDb = {
                prepare: vi.fn().mockReturnValue({
                    bind: vi.fn().mockReturnValue({
                        all: vi.fn().mockResolvedValue({
                            results: [
                                { id: 1, date: "2026-10-25", amount: 4.5, currency: "USD", category: "Coffee", type: "expense" }
                            ]
                        })
                    })
                })
            };

            fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
                callCount++;
                if (callCount === 1) {
                    // Turn 1: Model issues a functionCall for query_ledger
                    return Promise.resolve(new Response(JSON.stringify({
                        candidates: [{
                            content: {
                                parts: [{
                                    functionCall: {
                                        name: "query_ledger",
                                        args: { category: "Coffee" }
                                    }
                                }]
                            }
                        }]
                    }), { status: 200 }));
                }
                // Turn 2: Model receives functionResponse and returns final conversational reply
                return Promise.resolve(new Response(JSON.stringify({
                    candidates: [{
                        content: {
                            parts: [{
                                text: JSON.stringify({
                                    reply: "You have spent $4.50 on Coffee this month, Boss.",
                                    voice_summary: "You have spent 4 dollars and 50 cents on coffee this month."
                                })
                            }]
                        }
                    }]
                }), { status: 200 }));
            });

            const env = { GEMINI_API_KEY: "mock_key" };
            const context = {
                db: mockDb,
                userId: "user_boss",
                chatId: "chat_1",
                isOwner: true,
                displayCurrency: "USD"
            };

            const result = await askAiCopilot(env, "How much did I spend on coffee?", context);
            expect(result).toBeDefined();
            expect(callCount).toBe(2); // Initial tool call + follow-up synthesis turn
            expect(result.reply).toContain("$4.50");

            // Turn 2 must send role: "user" for function responses (role: "function" is rejected by modern Gemini API)
            const turn2Body = JSON.parse(fetchSpy.mock.calls[1][1].body);
            const funcTurn = turn2Body.contents.find(c => c.parts.some(p => p.functionResponse));
            expect(funcTurn).toBeDefined();
            expect(funcTurn.role).toBe("user");
        });

        it("buildAiUserContext should compute smart runway and safe daily limit", async () => {
            const mockDb = {
                prepare: vi.fn().mockImplementation((query) => ({
                    bind: vi.fn().mockImplementation(() => ({
                        first: vi.fn().mockImplementation(async () => {
                            if (query.includes("monthly_budget")) {
                                return { monthly_budget: 800000 }; // 200 USD
                            }
                            return null;
                        }),
                        all: vi.fn().mockResolvedValue({ results: [] })
                    })),
                    all: vi.fn().mockResolvedValue([])
                }))
            };

            const ctx = await buildAiUserContext(mockDb, "user_boss", "Can I afford a new monitor?");
            expect(ctx.budget).toBeDefined();
            expect(ctx.budget.limitUsd).toBe(200);
            expect(ctx.budget.daysRemainingInMonth).toBeGreaterThan(0);
            expect(ctx.budget.safeDailyLimitUsd).toBeGreaterThan(0);
        });

        it("buildAiUserContext should utilize atomic db.batch when supported by D1", async () => {
            const batchSpy = vi.fn().mockResolvedValue([
                { results: [{ display_currency: "USD", monthly_budget: 400000 }] },
                { results: [{ type: "expense", currency: "USD", total: 10 }] },
                { results: [{ type: "expense", currency: "USD", total: 50 }] },
                { results: [{ type: "expense", currency: "USD", total: 100 }] },
                { results: [{ category: "Food", total_khr: 40000 }] },
                { results: [{ category: "Coffee", total_khr: 12000 }] },
                { results: [{ id: 1, amount: 3.5, currency: "USD", category: "Coffee" }] },
                { results: [{ time: "09:00", category: "Dev", content: "Morning standup" }] },
                { results: [{ date: "2026-11-02", time: "17:00", category: "Dev", content: "Shipped PR" }] },
                { results: [{ title: "Team sync", reminder_time: "14:00", frequency: "daily" }] },
                { results: [{ id: 1, role: "user", content: "Hello" }] },
                { results: [{ id: 1, category: "preference", fact: "Prefers concise answers" }] }
            ]);

            const mockDb = {
                batch: batchSpy,
                prepare: vi.fn().mockReturnValue({
                    bind: vi.fn().mockReturnValue({})
                })
            };

            const ctx = await buildAiUserContext(mockDb, "user_boss", "hello friday");
            expect(batchSpy).toHaveBeenCalled();
            expect(ctx.budget.limitUsd).toBe(100);
            expect(ctx.totals.todayExpenseUsd).toBe(10);
            expect(ctx.userMemories.length).toBe(1);
            expect(ctx.userMemories[0].fact).toBe("Prefers concise answers");
        });

        it("shouldPerformHistoricalSearch accurately gates expensive multi-table FTS5 scans", () => {
            // Historical queries should trigger FTS5 search
            expect(shouldPerformHistoricalSearch("When was the last time I went to Brown Coffee?")).toBe(true);
            expect(shouldPerformHistoricalSearch("Did I buy groceries last week?")).toBe(true);
            expect(shouldPerformHistoricalSearch("How much did I spend on Grab this month?")).toBe(true);
            expect(shouldPerformHistoricalSearch("Recall my notes about server architecture")).toBe(true);
            expect(shouldPerformHistoricalSearch("Search past expenses for flight tickets")).toBe(true);

            // Routine messages & general chat should bypass FTS5 scans to save latency
            expect(shouldPerformHistoricalSearch("hi")).toBe(false);
            expect(shouldPerformHistoricalSearch("Hello Friday, good morning!")).toBe(false);
            expect(shouldPerformHistoricalSearch("What is the capital of France?")).toBe(false);
            expect(shouldPerformHistoricalSearch("Tell me a funny joke")).toBe(false);
            expect(shouldPerformHistoricalSearch("Who are you?")).toBe(false);
        });

        it("parseCopilotResponse gracefully handles malformed JSON with unescaped newlines and role envelopes", () => {
            // Malformed JSON with literal newline inside string (exact user screenshot scenario)
            const malformedScreenshotJson = `{\n  "role": "assistant",\n  "content": "Hello, Boss. I'm online and ready whenever you need me.\nWhat's on the agenda for today?"\n}`;
            const parsed = parseCopilotResponse(malformedScreenshotJson);

            expect(parsed).toBeDefined();
            expect(parsed.reply).toBe("Hello, Boss. I'm online and ready whenever you need me.\nWhat's on the agenda for today?");
            expect(parsed.reply).not.toContain('"role"');
            expect(parsed.reply).not.toContain('"assistant"');
            expect(parsed.reply).not.toContain("{");

            // Standard valid copilot JSON
            const standardJson = JSON.stringify({
                reply: "Good morning Boss!",
                voice_summary: "Good morning Boss!",
                action: null
            });
            const parsedStd = parseCopilotResponse(standardJson);
            expect(parsedStd.reply).toBe("Good morning Boss!");
        });

        it("askAiCopilot dynamically routes between Fast Engine and Deep Thought Engine", async () => {
            const calledModels = [];
            const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
                const modelMatch = url.match(/\/models\/([^:]+):generateContent/);
                if (modelMatch) calledModels.push(modelMatch[1]);
                return new Response(JSON.stringify({
                    candidates: [{
                        content: {
                            parts: [{ text: JSON.stringify({ reply: "Analysis completed.", voice_summary: "Done." }) }]
                        }
                    }]
                }), { status: 200 });
            });

            const env = { GEMINI_API_KEY: "mock_key" };
            const baseCtx = {
                db: { prepare: () => ({ bind: () => ({ first: async () => null, all: async () => ({ results: [] }) }) }) },
                userId: "user_boss",
                isOwner: true
            };

            // 1. General fast query should call gemini-flash-lite-latest first
            calledModels.length = 0;
            await askAiCopilot(env, "how are you", { ...baseCtx, isThinking: false });
            expect(calledModels[0]).toBe("gemini-flash-lite-latest");

            // 2. /think deep reasoning query should call the strongest free model (gemini-4-hydrogen) first
            calledModels.length = 0;
            await askAiCopilot(env, "Analyze our cashflow runway", { ...baseCtx, isThinking: true });
            expect(calledModels[0]).toBe("gemini-4-hydrogen");

            fetchSpy.mockRestore();
        });
    });

    describe("2. Semantic RAG & Historical Search (D1 FTS5 & Search)", () => {
        it("searchWorkLogs should find past tasks across time", async () => {
            const mockDb = {
                prepare: vi.fn().mockReturnValue({
                    bind: vi.fn().mockReturnValue({
                        all: vi.fn().mockResolvedValue({
                            results: [
                                { id: 12, date: "2026-09-15", time: "11:00", content: "Migrated database schema to FTS5", category: "Development" }
                            ]
                        })
                    })
                })
            };

            const results = await searchWorkLogs(mockDb, "user_1", "database schema");
            expect(results.length).toBe(1);
            expect(results[0].content).toContain("FTS5");
        });

        it("searchUserMemories should retrieve specific past memories", async () => {
            const mockDb = {
                prepare: vi.fn().mockReturnValue({
                    bind: vi.fn().mockReturnValue({
                        all: vi.fn().mockResolvedValue({
                            results: [
                                { id: 7, fact: "Only drinks cold brew without syrup", category: "preference" }
                            ]
                        })
                    })
                })
            };

            const results = await searchUserMemories(mockDb, "user_1", "cold brew");
            expect(results.length).toBe(1);
            expect(results[0].fact).toContain("cold brew");
        });

        it("searchHistoricalRecords should combine memories, work logs, and transactions into unified RAG package", async () => {
            const mockDb = {
                prepare: vi.fn().mockReturnValue({
                    bind: vi.fn().mockReturnValue({
                        all: vi.fn().mockResolvedValue({
                            results: [
                                { id: 1, fact: "Prefers ABA KHQR payment", category: "preference" }
                            ]
                        })
                    })
                })
            };

            const rag = await searchHistoricalRecords(mockDb, "user_1", "payment");
            expect(rag).toHaveProperty("memories");
            expect(rag).toHaveProperty("workLogs");
            expect(rag).toHaveProperty("transactions");
        });

        it("buildAiUserContext should inject relevantHistory when user query mentions past context", async () => {
            const mockDb = {
                prepare: vi.fn().mockReturnValue({
                    bind: vi.fn().mockReturnValue({
                        first: vi.fn().mockResolvedValue(null),
                        all: vi.fn().mockResolvedValue({ results: [] })
                    })
                })
            };

            const ctx = await buildAiUserContext(mockDb, "user_1", "When was the last time I changed oil?");
            expect(ctx).toBeDefined();
            expect(ctx.currentDate).toBeDefined();
        });
    });

    describe("3. Bank PDF Statement & Invoice OCR", () => {
        it("parseExtractedPdfStatementJson should parse single invoice PDF", () => {
            const jsonText = JSON.stringify({
                is_statement: false,
                bank_or_issuer: "EDC Electricity",
                amount: 35.80,
                currency: "USD",
                category: "Bills",
                type: "expense",
                date: "2026-10-20",
                note: "Monthly electricity bill",
                summary_markdown: "EDC electricity invoice of $35.80 due on Oct 25."
            });

            const parsed = parseExtractedPdfStatementJson(jsonText);
            expect(parsed).toEqual({
                is_statement: false,
                is_slip: true,
                amount: 35.80,
                currency: "USD",
                merchant: "EDC Electricity",
                bank: "EDC Electricity",
                category: "Bills",
                type: "expense",
                date: "2026-10-20",
                note: "Monthly electricity bill",
                summary_markdown: "EDC electricity invoice of $35.80 due on Oct 25."
            });
        });

        it("parseExtractedPdfStatementJson should parse multi-transaction bank statement PDF", () => {
            const jsonText = JSON.stringify({
                is_statement: true,
                bank_or_issuer: "ABA Bank",
                account_name: "Boss",
                period: "October 2026",
                currency: "USD",
                total_inflow: 1250.00,
                total_outflow: 420.50,
                transaction_count: 2,
                transactions: [
                    {
                        date: "2026-10-24",
                        amount: 4.50,
                        currency: "USD",
                        merchant: "Brown Coffee",
                        category: "Coffee",
                        type: "expense",
                        note: "Iced Americano"
                    },
                    {
                        date: "2026-10-23",
                        amount: 1000.00,
                        currency: "USD",
                        merchant: "Client Payment",
                        category: "Salary",
                        type: "income",
                        note: "Monthly retainer"
                    }
                ],
                summary_markdown: "ABA Bank statement for Oct 2026 showing +$1,250 inflow and -$420.50 outflow."
            });

            const parsed = parseExtractedPdfStatementJson(jsonText);
            expect(parsed.is_statement).toBe(true);
            expect(parsed.bank).toBe("ABA Bank");
            expect(parsed.total_inflow).toBe(1250.00);
            expect(parsed.total_outflow).toBe(420.50);
            expect(parsed.transaction_count).toBe(2);
            expect(parsed.transactions.length).toBe(2);
            expect(parsed.transactions[0].merchant).toBe("Brown Coffee");
        });

        it("savePendingStatement, getPendingStatement, and importPendingStatementTransactions lifecycle", async () => {
            const fakeTransactions = [
                { date: "2026-10-20", amount: 15, currency: "USD", category: "Food", type: "expense", merchant: "Burger" },
                { date: "2026-10-21", amount: 50, currency: "USD", category: "Freelance", type: "income", merchant: "Dev Work" }
            ];

            let storedJson = JSON.stringify(fakeTransactions);
            const mockDb = {
                batch: vi.fn().mockResolvedValue([]),
                prepare: vi.fn().mockReturnValue({
                    bind: vi.fn().mockReturnValue({
                        run: vi.fn().mockResolvedValue({ meta: { last_row_id: 101 } }),
                        first: vi.fn().mockImplementation(() => {
                            if (!storedJson) return null;
                            return {
                                id: 101,
                                user_id: "user_boss",
                                bank: "ABA Bank",
                                period: "October 2026",
                                currency: "USD",
                                total_inflow: 50,
                                total_outflow: 15,
                                transaction_count: 2,
                                transactions_json: storedJson
                            };
                        })
                    })
                })
            };

            const stmtId = await savePendingStatement(mockDb, {
                userId: "user_boss",
                chatId: "12345",
                bank: "ABA Bank",
                period: "October 2026",
                currency: "USD",
                totalInflow: 50,
                totalOutflow: 15,
                transactionCount: 2,
                transactionsJson: storedJson
            });

            expect(stmtId).toBe(101);

            const fetched = await getPendingStatement(mockDb, 101, "user_boss");
            expect(fetched).toBeDefined();
            expect(fetched.bank).toBe("ABA Bank");

            const imported = await importPendingStatementTransactions(mockDb, 101, "user_boss");
            expect(imported.success).toBe(true);
            expect(imported.count).toBe(2);
            expect(mockDb.batch).toHaveBeenCalled();
        });

        it("handlePdfDocument should download PDF, parse via Gemini, and render statement card", async () => {
            let editPayload = null;
            fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((url) => {
                const urlStr = String(url);
                if (urlStr.includes("getFile")) {
                    return Promise.resolve(new Response(JSON.stringify({
                        ok: true,
                        result: { file_path: "documents/statement.pdf" }
                    }), { status: 200 }));
                }
                if (urlStr.includes("statement.pdf")) {
                    return Promise.resolve(new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46]).buffer, {
                        status: 200,
                        headers: { "Content-Type": "application/pdf" }
                    }));
                }
                if (urlStr.includes("generateContent")) {
                    return Promise.resolve(new Response(JSON.stringify({
                        candidates: [{
                            content: {
                                parts: [{
                                    text: JSON.stringify({
                                        is_statement: true,
                                        bank_or_issuer: "ABA Bank",
                                        account_name: "Boss",
                                        period: "October 2026",
                                        currency: "USD",
                                        total_inflow: 500,
                                        total_outflow: 120,
                                        transaction_count: 3,
                                        transactions: [
                                            { date: "2026-10-25", amount: 15, currency: "USD", category: "Food", type: "expense", merchant: "Pizza" }
                                        ]
                                    })
                                }]
                            }
                        }]
                    }), { status: 200 }));
                }
                if (urlStr.includes("editMessageText") || urlStr.includes("sendMessage")) {
                    return Promise.resolve(new Response(JSON.stringify({
                        ok: true,
                        result: { message_id: 888 }
                    }), { status: 200 }));
                }
                return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
            });

            const mockDb = {
                prepare: vi.fn().mockReturnValue({
                    bind: vi.fn().mockReturnValue({
                        run: vi.fn().mockResolvedValue({ meta: { last_row_id: 55 } }),
                        first: vi.fn().mockResolvedValue(null)
                    })
                })
            };

            const env = {
                DB: mockDb,
                TELEGRAM_BOT_TOKEN: "mock_token",
                GEMINI_API_KEY: "mock_gemini"
            };

            const message = {
                chat: { id: 123456, type: "private" },
                from: { id: 849550186, first_name: "Boss" },
                document: {
                    file_id: "doc_aba_pdf_123",
                    file_name: "aba_statement_oct2026.pdf",
                    mime_type: "application/pdf"
                }
            };

            await handleMessage(message, env, "https://example.com");

            expect(fetchSpy).toHaveBeenCalled();
            // Verify Gemini generateContent was called with inline_data application/pdf
            const geminiCall = fetchSpy.mock.calls.find(c => String(c[0]).includes("generateContent"));
            expect(geminiCall).toBeDefined();
            const payload = JSON.parse(geminiCall[1].body);
            const partWithData = payload.contents[0].parts.find(p => p.inline_data);
            expect(partWithData.inline_data.mime_type).toBe("application/pdf");
        });

        it("handleCallback should route stmt_import and import all transactions", async () => {
            fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() =>
                Promise.resolve(new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 }))
            );

            const mockDb = {
                batch: vi.fn().mockResolvedValue([]),
                prepare: vi.fn().mockReturnValue({
                    bind: vi.fn().mockReturnValue({
                        run: vi.fn().mockResolvedValue({}),
                        first: vi.fn().mockResolvedValue({
                            id: 77,
                            user_id: "849550186",
                            bank: "ABA Bank",
                            period: "October 2026",
                            currency: "USD",
                            total_inflow: 500,
                            total_outflow: 120,
                            transaction_count: 1,
                            transactions_json: JSON.stringify([
                                { date: "2026-10-25", amount: 15, currency: "USD", category: "Food", type: "expense", merchant: "Pizza" }
                            ])
                        })
                    })
                })
            };

            const env = {
                DB: mockDb,
                TELEGRAM_BOT_TOKEN: "mock_token"
            };

            const callback = {
                id: "cb_stmt_import_1",
                from: { id: 849550186 },
                message: { chat: { id: 123456 }, message_id: 888 },
                data: "stmt_import:77"
            };

            await handleCallback(callback, env, "https://example.com");

            expect(mockDb.batch).toHaveBeenCalled();
            expect(fetchSpy).toHaveBeenCalled();
            const editCall = fetchSpy.mock.calls.find(c => String(c[0]).includes("editMessageText") || String(c[0]).includes("answerCallbackQuery"));
            expect(editCall).toBeDefined();
        });
    });

    describe("7. Conversation Memory & User-Turn Alignment (buildGeminiContents)", () => {
        it("should align to the first user turn when chat history starts with orphan model turns", () => {
            const rawHistory = [
                { role: "model", content: "Orphan response from earlier" },
                { role: "model", content: "Another model remark" },
                { role: "user", content: "calculate my dialy expense, since i need to pay for home bil 150$ and give me monther 50$" },
                { role: "model", content: "Sure, let's break it down." },
                { role: "user", content: "u check my remaining salary yet" },
                { role: "model", content: "Your balance is $257.07." }
            ];

            const contents = buildGeminiContents(rawHistory, "calcalate for me again");

            // Must start with role 'user'
            expect(contents[0].role).toBe("user");
            expect(contents[0].parts[0].text).toContain("calculate my dialy expense");
            // Must contain previous model turn and follow-up turns
            expect(contents[1].role).toBe("model");
            expect(contents[1].parts[0].text).toContain("Sure, let's break it down.");
            expect(contents[2].role).toBe("user");
            expect(contents[2].parts[0].text).toContain("u check my remaining salary yet");
            expect(contents[3].role).toBe("model");
            expect(contents[3].parts[0].text).toContain("Your balance is $257.07.");
            // Must end with the current query appended
            expect(contents[contents.length - 1].role).toBe("user");
            expect(contents[contents.length - 1].parts[0].text).toBe("calcalate for me again");
        });

        it("should handle history with only model turns gracefully", () => {
            const rawHistory = [
                { role: "model", content: "Only model message here" }
            ];
            const contents = buildGeminiContents(rawHistory, "Hello Friday");
            expect(contents.length).toBe(1);
            expect(contents[0].role).toBe("user");
            expect(contents[0].parts[0].text).toBe("Hello Friday");
        });

        it("should coalesce consecutive turns of the same role", () => {
            const rawHistory = [
                { role: "user", content: "Turn 1 part A" },
                { role: "user", content: "Turn 1 part B" },
                { role: "model", content: "Response" }
            ];
            const contents = buildGeminiContents(rawHistory, "Next question");
            expect(contents.length).toBe(3);
            expect(contents[0].role).toBe("user");
            expect(contents[0].parts[0].text).toBe("Turn 1 part A\nTurn 1 part B");
            expect(contents[1].role).toBe("model");
            expect(contents[2].role).toBe("user");
            expect(contents[2].parts[0].text).toBe("Next question");
        });

        it("should handle up to 18 messages cleanly without dropping valid turns", () => {
            const history18 = [];
            for (let i = 1; i <= 9; i++) {
                history18.push({ role: "user", content: `User query ${i}` });
                history18.push({ role: "model", content: `Model reply ${i}` });
            }
            expect(history18.length).toBe(18);

            const contents = buildGeminiContents(history18, "Query 10");
            // 18 turns + 1 final query = 19 turns
            expect(contents.length).toBe(19);
            expect(contents[0].role).toBe("user");
            expect(contents[0].parts[0].text).toBe("User query 1");
            expect(contents[contents.length - 1].role).toBe("user");
            expect(contents[contents.length - 1].parts[0].text).toBe("Query 10");
        });
    });

    describe("8. Deep Thought No-Fallback Protocol (/think)", () => {
        it("should return quota limit message without falling back when thinking models return 429", async () => {
            fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() =>
                Promise.resolve(new Response(JSON.stringify({
                    error: { code: 429, message: "Resource exhausted" }
                }), { status: 429, headers: { "Content-Type": "application/json" } }))
            );

            const env = { GEMINI_API_KEY: "mock_key", AI: { run: vi.fn() } };
            const context = {
                userId: "user_boss",
                isOwner: true,
                userName: "Boss",
                isThinking: true,
                chatHistory: []
            };

            const result = await askAiCopilot(env, "Analyze my financial runway", context);

            // Must NOT call Workers AI as fallback
            expect(env.AI.run).not.toHaveBeenCalled();
            // Must return informative quota limit message
            expect(result).toBeDefined();
            expect(result.quotaExhausted).toBe(true);
            expect(result.reply).toContain("Quota Limit Reached");
            expect(result.reply).toContain("no fallback model was used");
        });
    });

    describe("9. Multi-AI Specialist Routing Architecture", () => {
        it("buildOpenAiMessages should format system, assistant, and user turns", () => {
            const history = [
                { role: "user", content: "Spent 5 on coffee" },
                { role: "model", content: "Logged $5 coffee" }
            ];
            const msgs = buildOpenAiMessages(history, "What did I just log?", "You are F.R.I.D.A.Y.");
            expect(msgs).toHaveLength(4);
            expect(msgs[0]).toEqual({ role: "system", content: "You are F.R.I.D.A.Y." });
            expect(msgs[1]).toEqual({ role: "user", content: "Spent 5 on coffee" });
            expect(msgs[2]).toEqual({ role: "assistant", content: "Logged $5 coffee" });
            expect(msgs[3]).toEqual({ role: "user", content: "What did I just log?" });
        });

        it("buildOpenAiMessages should sanitize deep thought headers and legacy Gemini 1.5 Flash hallucinations", () => {
            const history = [
                { role: "user", content: "what ai model are u using" },
                { role: "model", content: "🧠 *F.R.I.D.A.Y. Deep Thought*\n\nI'm running on Google's Gemini 1.5 Flash model, Boss." }
            ];
            const msgs = buildOpenAiMessages(history, "Are you fast?", "You are F.R.I.D.A.Y.");
            expect(msgs[2].content).not.toContain("Gemini 1.5 Flash");
            expect(msgs[2].content).not.toContain("🧠 *F.R.I.D.A.Y. Deep Thought*");
            expect(msgs[2].content).toContain("F.R.I.D.A.Y. custom system");
        });

        it("askAiCopilot should prioritize Groq LPU engine for fast routine queries when GROQ_API_KEY is present", async () => {
            fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
                if (String(url).includes("groq.com")) {
                    return new Response(JSON.stringify({
                        choices: [{
                            message: {
                                content: JSON.stringify({
                                    reply: "Boom, $5 coffee logged instantly via Groq!",
                                    actions: [{ type: "add_expense", amount: 5, category: "Coffee" }]
                                })
                            }
                        }]
                    }), { status: 200, headers: { "Content-Type": "application/json" } });
                }
                return new Response("{}", { status: 500 });
            });

            const env = {
                GROQ_API_KEY: "mock_groq_key",
                GEMINI_API_KEY: "mock_gemini_key"
            };
            const context = { isThinking: false, chatHistory: [] };
            const result = await askAiCopilot(env, "I spent 5$ on coffee", context);

            expect(result).toBeDefined();
            expect(result.engine).toBe("groq");
            expect(result.reply).toContain("Groq");
            expect(result.actions).toHaveLength(1);
            expect(result.actions[0].type).toBe("add_expense");
        });

        it("askAiCopilot lets Groq look up the ledger, then answers from the lookup results", async () => {
            const groqBodies = [];
            fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
                if (!String(url).includes("groq.com")) return new Response("{}", { status: 500 });
                const body = JSON.parse(init.body);
                groqBodies.push(body);
                const message = groqBodies.length === 1
                    ? { content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "query_ledger", arguments: JSON.stringify({ category: "Coffee", from_date: "2026-03-01", to_date: "2026-03-31" }) } }] }
                    : { content: JSON.stringify({ reply: "You spent $42 on coffee in March.", actions: [] }) };
                return new Response(JSON.stringify({ choices: [{ message }] }), { status: 200 });
            });
            const db = {
                prepare: vi.fn().mockImplementation((sql) => ({
                    bind: vi.fn().mockReturnValue({
                        all: vi.fn().mockResolvedValue({
                            results: sql.includes("SUM(amount)")
                                ? [{ type: "expense", currency: "USD", total: 42, n: 12 }]
                                : [{ id: 1, date: "2026-03-30", amount: 3.5, currency: "USD", category: "Coffee", type: "expense" }]
                        })
                    })
                }))
            };

            const result = await askAiCopilot({ GROQ_API_KEY: "k" }, "How much did I spend on coffee in March?", {
                isThinking: false, chatHistory: [], db, userId: "u1", chatId: "c1"
            });

            expect(groqBodies).toHaveLength(2);
            expect(groqBodies[0].tools.map(t => t.function.name)).toEqual(["query_ledger", "query_work_logs", "search_memories"]);
            expect(groqBodies[0].tools[0].function.parameters.type).toBe("object");
            expect(groqBodies[0].response_format).toBeUndefined();
            expect(groqBodies[1].tools).toBeUndefined();
            expect(groqBodies[1].messages[0].content).toContain("<database_lookup_results>");
            expect(groqBodies[1].messages[0].content).toContain('"expenseTotalUsd":42');
            expect(result.engine).toBe("groq");
            expect(result.reply).toBe("You spent $42 on coffee in March.");
        });

        it("askAiCopilot never runs write tools requested through Groq tool calls", async () => {
            let calls = 0;
            fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
                calls++;
                const message = calls === 1
                    ? { tool_calls: [{ id: "c1", type: "function", function: { name: "add_expense", arguments: "{\"amount\":5}" } }] }
                    : { content: JSON.stringify({ reply: "ok", actions: [] }) };
                return new Response(JSON.stringify({ choices: [{ message }] }), { status: 200 });
            });
            const db = { prepare: vi.fn() };

            const result = await askAiCopilot({ GROQ_API_KEY: "k" }, "log 5 coffee", { isThinking: false, chatHistory: [], db, userId: "u1" });

            expect(db.prepare).not.toHaveBeenCalled();
            expect(result.reply).toBe("ok");
        });

        it("askAiCopilot should seamlessly cascade to Gemini if Groq encounters an error", async () => {
            let groqAttempted = false;
            let geminiAttempted = false;

            fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
                const urlStr = String(url);
                if (urlStr.includes("groq.com")) {
                    groqAttempted = true;
                    return new Response("Rate limit exceeded", { status: 429 });
                }
                if (urlStr.includes("generativelanguage.googleapis.com")) {
                    geminiAttempted = true;
                    return new Response(JSON.stringify({
                        candidates: [{
                            content: {
                                parts: [{
                                    text: JSON.stringify({
                                        reply: "Logged via Gemini fallback",
                                        actions: []
                                    })
                                }]
                            }
                        }]
                    }), { status: 200, headers: { "Content-Type": "application/json" } });
                }
                return new Response("{}", { status: 500 });
            });

            const env = {
                GROQ_API_KEY: "mock_groq_key",
                GEMINI_API_KEY: "mock_gemini_key"
            };
            const context = { isThinking: false, chatHistory: [] };
            const result = await askAiCopilot(env, "Check budget", context);

            expect(groqAttempted).toBe(true);
            expect(geminiAttempted).toBe(true);
            expect(result.reply).toBe("Logged via Gemini fallback");
        });

        it("askAiCopilot should route /think queries to OpenRouter reasoning engine when OPENROUTER_API_KEY is present", async () => {
            fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
                if (String(url).includes("openrouter.ai")) {
                    return new Response(JSON.stringify({
                        choices: [{
                            message: {
                                content: JSON.stringify({
                                    reply: "Deep analysis: Your runway is 14 months.",
                                    actions: []
                                })
                            }
                        }]
                    }), { status: 200, headers: { "Content-Type": "application/json" } });
                }
                return new Response("{}", { status: 500 });
            });

            const env = {
                OPENROUTER_API_KEY: "mock_openrouter_key",
                GEMINI_API_KEY: "mock_gemini_key"
            };
            const context = { isThinking: true, chatHistory: [] };
            const result = await askAiCopilot(env, "Analyze my financial runway", context);

            expect(result).toBeDefined();
            expect(result.engine).toBe("openrouter");
            expect(result.reply).toContain("runway is 14 months");
        });

        it("askAiCopilot should route /think queries to Groq 120B reasoning engine when GROQ_API_KEY is present", async () => {
            fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
                if (String(url).includes("groq.com")) {
                    return new Response(JSON.stringify({
                        choices: [{
                            message: {
                                content: JSON.stringify({
                                    reply: "Groq Reasoning: Your runway is 28 months.",
                                    actions: []
                                })
                            }
                        }]
                    }), { status: 200, headers: { "Content-Type": "application/json" } });
                }
                return new Response("{}", { status: 500 });
            });

            const env = {
                GROQ_API_KEY: "mock_groq_key",
                GEMINI_API_KEY: "mock_gemini_key"
            };
            const context = { isThinking: true, chatHistory: [] };
            const result = await askAiCopilot(env, "Analyze my financial runway", context);

            expect(result).toBeDefined();
            expect(result.engine).toBe("groq_reasoning");
            expect(result.reply).toContain("runway is 28 months");
        });
    });

    describe("10. Performance, Storage TTL & Proactive Budget Alerts", () => {
        it("selectOptimalOcrPhoto should select the balanced 900px-1600px photo rather than raw 48MP image", () => {
            const rawPhotoArray = [
                { file_id: "thumb_id", width: 90, height: 90 },
                { file_id: "small_id", width: 320, height: 320 },
                { file_id: "optimal_id", width: 1280, height: 1280 },
                { file_id: "raw_huge_id", width: 4000, height: 3000 }
            ];

            const chosen = selectOptimalOcrPhoto(rawPhotoArray);
            expect(chosen).toBeDefined();
            expect(chosen.file_id).toBe("optimal_id");
            expect(chosen.width).toBe(1280);
        });

        it("selectOptimalOcrPhoto should gracefully handle single-element and small photo arrays", () => {
            const single = [{ file_id: "single_id", width: 640, height: 480 }];
            expect(selectOptimalOcrPhoto(single).file_id).toBe("single_id");
            expect(selectOptimalOcrPhoto([])).toBeNull();
            expect(selectOptimalOcrPhoto(null)).toBeNull();
        });

        it("cleanupExpiredDatabaseRecords should execute batch TTL purge across ephemeral tables", async () => {
            const mockDb = {
                batch: vi.fn().mockResolvedValue([
                    { meta: { changes: 5 } },
                    { meta: { changes: 2 } },
                    { meta: { changes: 0 } },
                    { meta: { changes: 12 } },
                    { meta: { changes: 3 } },
                    { meta: { changes: 1 } }
                ]),
                prepare: vi.fn().mockReturnValue({
                    run: vi.fn().mockResolvedValue({ meta: { changes: 0 } })
                })
            };

            const result = await cleanupExpiredDatabaseRecords(mockDb);
            expect(result.ok).toBe(true);
            expect(result.totalPurged).toBe(23);
            expect(mockDb.batch).toHaveBeenCalledTimes(1);
        });

        it("getBudgetWarningText should proactively return warning at 80% and over-budget alert at 100%", async () => {
            // Mock DB where user budget is $300 (1,200,000 KHR) and spent is 85% ($255 = 1,020,000 KHR)
            const mockDbWarning = {
                prepare: vi.fn().mockImplementation((query) => ({
                    bind: vi.fn().mockReturnValue({
                        first: vi.fn().mockResolvedValue(
                            query.includes("monthly_budget") ? { monthly_budget: 1200000 } :
                            query.includes("display_currency") ? { display_currency: "USD" } :
                            { total: 1020000 }
                        ),
                        all: vi.fn().mockResolvedValue({
                            results: [
                                { type: "expense", currency: "USD", total: 255 }
                            ]
                        })
                    })
                }))
            };

            const warning = await getBudgetWarningText(mockDbWarning, "test_user");
            expect(warning).toContain("BUDGET WARNING");
            expect(warning).toContain("85%");

            // Mock DB where user is over 100%
            const mockDbOver = {
                prepare: vi.fn().mockImplementation((query) => ({
                    bind: vi.fn().mockReturnValue({
                        first: vi.fn().mockResolvedValue(
                            query.includes("monthly_budget") ? { monthly_budget: 1200000 } :
                            query.includes("display_currency") ? { display_currency: "USD" } :
                            { total: 1400000 }
                        ),
                        all: vi.fn().mockResolvedValue({
                            results: [
                                { type: "expense", currency: "USD", total: 350 }
                            ]
                        })
                    })
                }))
            };

            const alert = await getBudgetWarningText(mockDbOver, "test_user");
            expect(alert).toContain("OVER BUDGET ALERT");
        });
    });

    describe("12. Conversational Continuity & Grounded Deep Thought Safeguards", () => {
        it("askAiCopilot should inject verified live web grounding for world event queries when TAVILY_API_KEY is present", async () => {
            let capturedPrompt = "";
            fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
                const urlStr = String(url);
                if (urlStr.includes("api.tavily.com")) {
                    return new Response(JSON.stringify({
                        results: [
                            {
                                title: "Cambodia to Host 2026 Francophonie Summit",
                                url: "https://example.com/francophonie-2026",
                                content: "In November 2026, Cambodia will host the 20th Summit of La Francophonie in Phnom Penh and Siem Reap."
                            }
                        ]
                    }), { status: 200, headers: { "Content-Type": "application/json" } });
                }
                if (urlStr.includes("api.groq.com")) {
                    const body = JSON.parse(init.body);
                    capturedPrompt = body.messages.find(m => m.role === "system")?.content || "";
                    return new Response(JSON.stringify({
                        choices: [{
                            message: {
                                content: JSON.stringify({
                                    reply: "Cambodia is hosting the 2026 Francophonie summit in Phnom Penh and Siem Reap.",
                                    actions: []
                                })
                            }
                        }]
                    }), { status: 200, headers: { "Content-Type": "application/json" } });
                }
                return new Response("{}", { status: 500 });
            });

            const env = {
                GROQ_API_KEY: "mock_groq_key",
                TAVILY_API_KEY: "mock_tavily_key"
            };
            const context = {
                isThinking: true,
                chatHistory: []
            };

            const result = await askAiCopilot(env, "Francophonie, which country hosting it", context);
            expect(result).toBeDefined();
            expect(capturedPrompt).toContain("<verified_live_web_context>");
            expect(capturedPrompt).toContain("Cambodia to Host 2026 Francophonie Summit");
            expect(result.reply).toContain("Cambodia");
        });

        it("askAiCopilot should contextualize short follow-up 'in 2026' with previous topic", async () => {
            let capturedSearchQuery = "";
            fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
                const urlStr = String(url);
                if (urlStr.includes("api.tavily.com")) {
                    const body = JSON.parse(init.body);
                    capturedSearchQuery = body.query;
                    return new Response(JSON.stringify({
                        results: [{ title: "Francophonie 2026 Cambodia", url: "https://example.com", content: "Cambodia hosts." }]
                    }), { status: 200, headers: { "Content-Type": "application/json" } });
                }
                if (urlStr.includes("api.groq.com")) {
                    return new Response(JSON.stringify({
                        choices: [{
                            message: {
                                content: JSON.stringify({
                                    reply: "In 2026, Cambodia is hosting.",
                                    actions: []
                                })
                            }
                        }]
                    }), { status: 200, headers: { "Content-Type": "application/json" } });
                }
                return new Response("{}", { status: 500 });
            });

            const env = {
                GROQ_API_KEY: "mock_groq_key",
                TAVILY_API_KEY: "mock_tavily_key"
            };
            const context = {
                isThinking: true,
                chatHistory: [
                    { role: "user", content: "/think Francophonie, which country hosting it" },
                    { role: "model", content: "🧠 *F.R.I.D.A.Y. Deep Thought*\n\nFrance." }
                ]
            };

            const result = await askAiCopilot(env, "in 2026", context);
            expect(result).toBeDefined();
            expect(capturedSearchQuery).toContain("Francophonie");
            expect(capturedSearchQuery).toContain("in 2026");
        });
    });
});
