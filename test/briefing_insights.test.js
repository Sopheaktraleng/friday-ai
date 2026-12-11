import { describe, it, expect } from "vitest";
import { buildBriefingInsights } from "../src/modules/copilot/briefing.js";


describe("Morning briefing insights", () => {
    it("stays silent on a normal day", () => {
        expect(buildBriefingInsights({
            categoryRows: [{ category: "Food", recent: 100000, weekly_avg: 95000 }],
            budgetKhr: 2000000, monthSpentKhr: 500000, todayStr: "2026-12-11"
        })).toEqual([]);
    });

    it("flags the biggest category spike, ignoring small or brand-new categories", () => {
        const lines = buildBriefingInsights({
            categoryRows: [
                { category: "Coffee", recent: 30000, weekly_avg: 10000 },   // 3x but only +20k KHR
                { category: "Grab", recent: 180000, weekly_avg: 80000 },    // 2.25x, +100k
                { category: "Gifts", recent: 400000, weekly_avg: 0 }        // no history to compare
            ],
            todayStr: "2026-12-11"
        });
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain("*Grab*");
        expect(lines[0]).toContain("2.3×");
    });

    it("projects the day the budget runs out", () => {
        // 10 completed days at 100k/day against a 1.5M budget: passes it on day 16
        const [line] = buildBriefingInsights({ budgetKhr: 1500000, monthSpentKhr: 1000000, todayStr: "2026-12-11" });
        expect(line).toContain("around the 16th");
    });

    it("reports an overrun instead of a projection", () => {
        const [line] = buildBriefingInsights({ budgetKhr: 1000000, monthSpentKhr: 1200000, todayStr: "2026-12-11", displayCurrency: "KHR" });
        expect(line).toContain("over this month's budget");
    });

    it("skips the budget check on the 1st, when no full day has passed", () => {
        expect(buildBriefingInsights({ budgetKhr: 1000, monthSpentKhr: 0, todayStr: "2026-12-01" })).toEqual([]);
    });

    it("names the oldest overdue loan and counts the rest", () => {
        const [line] = buildBriefingInsights({
            todayStr: "2026-12-11",
            overdueLoans: [
                { person_name: "Bob", amount: 25, currency: "USD", date: "2026-11-21" },
                { person_name: "Alex", amount: 40000, currency: "KHR", date: "2026-11-25" }
            ]
        });
        expect(line).toBe("🤝 Bob has owed you $25.00 for 20 days (+1 more overdue). See /debts.");
    });
});
