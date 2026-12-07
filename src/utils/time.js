import { TIME_ZONE } from "../config/constants.js";
export { TIME_ZONE };

export function today() {
    return new Intl.DateTimeFormat("en-CA", {
        timeZone: TIME_ZONE,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
    }).format(new Date());
}

export function monthPrefix() {
    return today().slice(0, 7);
}

/**
 * Returns [start, end) date bounds for a "YYYY-MM" month, e.g. ["2026-12-01", "2027-01-01"].
 * Use as `date >= ? AND date < ?`: unlike `date LIKE 'YYYY-MM%'`, a range can use the date index.
 */
export function monthRange(prefix = monthPrefix()) {
    const [y, m] = prefix.split("-").map(Number);
    const nextY = m === 12 ? y + 1 : y;
    const nextM = m === 12 ? 1 : m + 1;
    return [`${prefix}-01`, `${nextY}-${String(nextM).padStart(2, "0")}-01`];
}

export function monthLabel() {
    return new Intl.DateTimeFormat("en-US", {
        timeZone: TIME_ZONE,
        year: "numeric",
        month: "long",
    }).format(new Date());
}

export function currentTime() {
    return new Intl.DateTimeFormat("en-GB", {
        timeZone: TIME_ZONE,
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
    }).format(new Date());
}

/**
 * Formats a date into a clean, human-readable Cambodia local date & 12-hour time string.
 * Example: { date: "27 Oct 2026", time: "3:15 PM", full: "27 Oct 2026 • 3:15 PM" }
 */
export function formatCambodiaDateTime(isoStringOrDate = null) {
    const d = isoStringOrDate ? new Date(isoStringOrDate) : new Date();
    const safeDate = isNaN(d.getTime()) ? new Date() : d;
    const dateFormatted = new Intl.DateTimeFormat("en-GB", {
        timeZone: TIME_ZONE,
        day: "numeric",
        month: "short",
        year: "numeric"
    }).format(safeDate);
    const timeFormatted = new Intl.DateTimeFormat("en-US", {
        timeZone: TIME_ZONE,
        hour: "numeric",
        minute: "2-digit",
        hour12: true
    }).format(safeDate);
    return { date: dateFormatted, time: timeFormatted, full: `${dateFormatted} • ${timeFormatted}` };
}

/**
 * Extracts a formatted 12-hour time (e.g. "3:15 PM") from SQLite UTC created_at timestamp.
 */
export function formatTimeFromCreatedAt(created_at) {
    if (!created_at) return "";
    const utcDate = new Date(created_at.includes("T") ? created_at : `${created_at.replace(" ", "T")}Z`);
    if (isNaN(utcDate.getTime())) return "";
    return new Intl.DateTimeFormat("en-US", {
        timeZone: TIME_ZONE,
        hour: "numeric",
        minute: "2-digit",
        hour12: true
    }).format(utcDate);
}

export function dateDaysAgo(days) {
    const d = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    return new Intl.DateTimeFormat("en-CA", {
        timeZone: TIME_ZONE,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
    }).format(d);
}

export function getPreviousWorkdayDate() {
    const now = new Date();
    const weekdayStr = new Intl.DateTimeFormat("en-US", {
        timeZone: TIME_ZONE,
        weekday: "short"
    }).format(now); // "Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"

    if (weekdayStr === "Mon") {
        return dateDaysAgo(3); // Friday
    } else if (weekdayStr === "Sun") {
        return dateDaysAgo(2); // Friday
    } else {
        return dateDaysAgo(1); // Yesterday
    }
}

export function getTomorrowDate() {
    const now = new Date();
    const tomorrow = new Date(now.getTime() + 24 * 60 * 60 * 1000);
    return new Intl.DateTimeFormat("en-CA", {
        timeZone: TIME_ZONE,
        year: "numeric",
        month: "2-digit",
        day: "2-digit"
    }).format(tomorrow);
}

/**
 * Normalizes any human-entered or AI-generated reminder time into standard 24-hour HH:mm.
 * Supports:
 *   - 24-hour ("15:30", "9:00", "09:00")
 *   - 12-hour AM/PM ("3:30 PM", "3:30pm", "3pm", "9am", "12:00 am")
 *   - Relative ("in 30 mins", "in 1 hour", "45m")
 */
export function normalizeReminderTime(timeStr) {
    if (!timeStr || typeof timeStr !== "string") return null;
    const clean = timeStr.trim();

    // 24h format e.g. "15:30", "09:00", "9:30"
    const m24 = clean.match(/^([0-1]?[0-9]|2[0-3]):([0-5][0-9])$/);
    if (m24) {
        return `${m24[1].padStart(2, "0")}:${m24[2]}`;
    }

    // 12h format e.g. "3:30 PM", "3pm", "11:45 am"
    const m12 = clean.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/i);
    if (m12) {
        let hour = parseInt(m12[1], 10);
        const minute = m12[2] ? parseInt(m12[2], 10) : 0;
        const ampm = m12[3].toLowerCase();
        if (ampm === "pm" && hour < 12) hour += 12;
        if (ampm === "am" && hour === 12) hour = 0;
        return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
    }

    // Relative duration format e.g. "in 30 mins", "in 1 hour"
    const mRel = clean.match(/^(?:in\s+)?(\d+)\s*(m|min|mins|minutes|h|hr|hrs|hours)$/i);
    if (mRel) {
        const num = parseInt(mRel[1], 10);
        const unit = mRel[2].toLowerCase();
        const mins = unit.startsWith("h") ? num * 60 : num;
        const now = new Date();
        const target = new Date(now.getTime() + mins * 60 * 1000);
        return new Intl.DateTimeFormat("en-GB", {
            timeZone: TIME_ZONE,
            hour: "2-digit",
            minute: "2-digit",
            hour12: false
        }).format(target);
    }

    return null;
}
