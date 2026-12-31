-- Money someone (e.g. mother) keeps for the user, to get back later. Separate from expenses: never affects the ledger or balance.
-- savings.amount is positive when handed over and negative when taken back, so SUM(amount) is what they still hold.
CREATE TABLE IF NOT EXISTS savings_plans (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    person TEXT NOT NULL,
    amount REAL NOT NULL CHECK (amount > 0),
    currency TEXT NOT NULL CHECK (currency IN ('USD', 'KHR')),
    day INTEGER NOT NULL CHECK (day BETWEEN 1 AND 31),
    last_prompt_month TEXT NOT NULL DEFAULT '',
    UNIQUE (user_id, person)
);

CREATE TABLE IF NOT EXISTS savings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    person TEXT NOT NULL,
    amount REAL NOT NULL CHECK (amount <> 0),
    currency TEXT NOT NULL CHECK (currency IN ('USD', 'KHR')),
    date TEXT NOT NULL,
    note TEXT,
    plan_id INTEGER,
    plan_month TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (plan_id, plan_month)
);

CREATE INDEX IF NOT EXISTS idx_savings_user_date ON savings (user_id, date DESC);
