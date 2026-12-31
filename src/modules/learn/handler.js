import { GROQ_THINKING_MODELS, GEMINI_FAST_MODELS } from "../../config/constants.js";
import { callOpenAiCompatibleApi } from "../../services/ai.js";
import { enforceAiQuota } from "../../services/ai_quota.js";
import { sendMessage, safeEditOrSendMessage } from "../../services/telegram.js";
import { saveChatMessage } from "../../db/queries.js";

// Progress is stored as a position in these lists: append new topics at the end.
export const LEARNING_TRACKS = {
    fullstack: {
        label: "💻 Fullstack",
        topics: [
            "HTTP requests, methods and status codes", "REST API design", "JavaScript event loop and async/await",
            "TypeScript types that prevent real bugs", "React rendering and state", "Forms and input validation",
            "SQL joins and aggregation", "Database indexes and query plans", "Transactions and race conditions",
            "Sessions, JWT and OAuth", "XSS, CSRF and SQL injection", "Caching: browser, CDN and server",
            "Unit, integration and end-to-end tests", "Pagination and the N+1 query problem",
            "WebSockets, SSE and polling", "Background jobs and queues", "Idempotency and safe retries",
            "Web performance and Core Web Vitals", "Monolith vs microservices", "System design: a URL shortener"
        ]
    },
    it: {
        label: "🖥️ IT Engineer",
        topics: [
            "OSI and TCP/IP models in practice", "IP addressing and subnetting", "DNS resolution and record types",
            "DHCP and NAT", "Switches, VLANs and routing", "Firewalls and common ports",
            "Network troubleshooting with ping, traceroute and dig", "Linux files, users and permissions",
            "Linux processes, services and logs", "Windows Server and Active Directory basics",
            "Group Policy", "Virtual machines and hypervisors", "RAID and storage types",
            "Backups and the 3-2-1 rule", "VPN and remote access", "TLS certificates",
            "Identity, MFA and least privilege", "Patch management", "Phishing and incident response",
            "Structured troubleshooting and root cause analysis"
        ]
    },
    devops: {
        label: "⚙️ DevOps",
        topics: [
            "Linux shell essentials for DevOps", "Git branching and merge strategies", "Bash scripting safely",
            "Docker images and layers", "Docker networking and volumes", "Docker Compose",
            "CI pipelines", "CD: rolling, blue-green and canary deployments", "Reverse proxies and load balancing with Nginx",
            "Kubernetes pods, deployments and services", "Kubernetes config, secrets and probes", "Helm charts",
            "Infrastructure as Code with Terraform", "Terraform state and modules", "Configuration management with Ansible",
            "Secrets management", "Metrics and alerts with Prometheus and Grafana", "Logs and distributed tracing",
            "SLIs, SLOs and error budgets", "Incident response and postmortems"
        ]
    }
};

const LETTERS = ["A", "B", "C", "D"];
const stateKey = (userId) => `learn:${userId}`;

// Read errors must propagate: falling back to {} would overwrite saved progress on the next save.
async function loadState(db, userId) {
    const row = await db.prepare("SELECT value FROM system_config WHERE key = ?").bind(stateKey(userId)).first();
    return row?.value ? JSON.parse(row.value) : {};
}

async function saveState(db, userId, state) {
    await db.prepare(
        "INSERT INTO system_config (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP) " +
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP"
    ).bind(stateKey(userId), JSON.stringify(state)).run();
}

/** Returns null when the text isn't a learning request, "" for the menu, or the requested topic. */
export function parseLearnRequest(text) {
    const clean = text.replace(/^(?:hey\s+)?friday[,:]?\s+/i, "").replace(/[.!?]+$/, "").trim();
    if (/^(?:start\s+|open\s+)?(?:learn|learning)(?:\s+mode)?$/i.test(clean)) return "";
    const topic = clean.match(/^(?:please\s+|can you\s+)?teach me\s+(?:about\s+)?(.+)$/i)?.[1];
    if (!topic || /\bmy\b/i.test(topic)) return null; // "teach me about my spending" needs the normal chat context
    return /^something(?:\s+new)?$/i.test(topic) ? "" : topic;
}

function findTrack(topic) {
    const name = topic.toLowerCase().replace(/[\s-]+/g, "");
    if (/^(fullstack|devops)$/.test(name)) return name;
    return /^it(engineer|support)?$/.test(name) ? "it" : null;
}

/** Turns the model's light Markdown into Telegram HTML, which keeps names like my_var intact. */
export function lessonToHtml(text) {
    const escaped = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    return escaped.split(/(```[\s\S]*?```|`[^`\n]+`)/).map((part, i) => {
        if (i % 2 === 0) return part.replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>");
        if (part.startsWith("```")) return `<pre>${part.slice(3, -3).replace(/^\w*\n/, "")}</pre>`;
        return `<code>${part.slice(1, -1)}</code>`;
    }).join("");
}

/** Validates the model's JSON and places the correct option at a random position. */
export function parseLesson(raw) {
    let data;
    try {
        data = JSON.parse(raw.replace(/^```(?:json)?\s*|\s*```$/g, ""));
    } catch (_) {
        return null;
    }
    const { lesson, question, correct, wrong, explanation } = data || {};
    const texts = [lesson, question, correct, explanation, ...(Array.isArray(wrong) ? wrong : [])];
    if (texts.length !== 7 || !texts.every(t => typeof t === "string" && t.trim())) return null;
    if (new Set([correct, ...wrong]).size !== 4) return null;

    const answer = Math.floor(Math.random() * 4);
    const options = wrong.map(o => o.slice(0, 150));
    options.splice(answer, 0, correct.slice(0, 150));
    return { lesson: lesson.slice(0, 2500), question: question.slice(0, 400), options, answer, explanation: explanation.slice(0, 800) };
}

async function generateLesson(env, topic, lessonNumber) {
    const messages = [
        {
            role: "system",
            content: `You are a senior engineer teaching a working developer. Use plain, simple English and explain jargon the first time you use it.
Return JSON only: {"lesson": string, "question": string, "correct": string, "wrong": [string, string, string], "explanation": string}
- lesson: under 220 words: what it is, why it matters at work, one concrete example (a command or short code when it fits), and one common mistake. Use **bold** for key terms, backticks for code, no headings or tables.
- question: a practical scenario that the lesson lets the reader answer.
- correct: the one clearly correct option. wrong: three plausible but clearly incorrect options. Each under 15 words.
- explanation: 1 to 3 sentences on why the correct option is right. Never refer to options by letter or position.
- Only state facts you are sure of. Never invent commands or flags.`
        },
        {
            role: "user",
            content: `Topic: ${topic}${lessonNumber > 1 ? `\nThis is lesson ${lessonNumber} on this topic. Skip the basics and teach a different, deeper part of it.` : ""}`
        }
    ];
    const providers = [
        { apiKey: env.GROQ_API_KEY, models: GROQ_THINKING_MODELS },
        { apiKey: env.GEMINI_API_KEY, models: GEMINI_FAST_MODELS, baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai" }
    ];
    for (const provider of providers) {
        const res = await callOpenAiCompatibleApi({ ...provider, messages, temperature: 0.4, timeoutMs: 12000 });
        const lesson = res?.text && parseLesson(res.text);
        if (lesson) return lesson;
    }
    return null;
}

const keyboard = (rows) => ({ reply_markup: { inline_keyboard: rows } });

async function sendLearnMenu(env, chatId, state) {
    const rows = Object.entries(LEARNING_TRACKS).map(([key, track]) => [{
        text: `${track.label} (${state.steps?.[key] || 0}/${track.topics.length})`,
        callback_data: `learn_t:${key}`
    }]);
    const score = state.answered ? `\n\nQuiz score: ${state.correct || 0}/${state.answered}` : "";
    await sendMessage(
        env, chatId,
        `📚 <b>Learning mode</b>\n\nPick a track. Each step is one short lesson and one quiz question.\n\nOr choose any topic: <i>teach me Docker networking</i>${score}`,
        { parse_mode: "HTML", ...keyboard(rows) }
    );
}

/** Sends one lesson: the current step of a track, or the custom topic saved in state. */
async function sendLesson(env, chatId, userId, state, trackKey) {
    const track = LEARNING_TRACKS[trackKey];
    const step = track ? state.steps?.[trackKey] || 0 : 0;
    if (track && step >= track.topics.length) {
        await sendMessage(env, chatId, `🎉 You finished the ${track.label} track!`,
            keyboard([[{ text: "🔁 Start again", callback_data: `learn_skip:${trackKey}:-1` }]]));
        return;
    }
    if (!(await enforceAiQuota(env, chatId, userId))) return;

    const topic = track ? track.topics[step] : state.custom.topic;
    const placeholder = await sendMessage(env, chatId, "📚 Preparing your lesson…").catch(() => null);
    const messageId = placeholder?.result?.message_id;
    const lesson = await generateLesson(env, topic, track ? 1 : state.custom.lesson);
    if (!lesson) {
        await safeEditOrSendMessage(env, chatId, messageId, "⚠️ I couldn't prepare that lesson right now. Please try again.",
            keyboard([[{ text: "🔁 Try again", callback_data: track ? `learn_t:${trackKey}` : "learn_retry" }]]));
        return;
    }

    const { lesson: body, ...quiz } = lesson;
    state.quiz = { ...quiz, id: Date.now().toString(36), track: track ? trackKey : null, step };
    await saveState(env.DB, userId, state);

    const heading = track ? `${track.label} ${step + 1}/${track.topics.length}: ${topic}` : `📚 ${topic}`;
    const html = [
        `<b>${lessonToHtml(heading)}</b>`,
        lessonToHtml(body),
        `❓ <b>Quiz</b>\n${lessonToHtml(quiz.question)}`,
        quiz.options.map((o, i) => `<b>${LETTERS[i]}.</b> ${lessonToHtml(o)}`).join("\n")
    ].join("\n\n");
    await safeEditOrSendMessage(env, chatId, messageId, html, {
        parse_mode: "HTML",
        ...keyboard([LETTERS.map((letter, i) => ({ text: letter, callback_data: `learn_a:${state.quiz.id}:${i}` }))])
    });

    // Saved to chat history so follow-up questions about the lesson work in normal chat
    await saveChatMessage(env.DB, userId, "user", `Teach me: ${topic}`);
    await saveChatMessage(env.DB, userId, "model", body);
}

export async function handleLearnCommand(env, chatId, userId, topic) {
    const state = await loadState(env.DB, userId);
    const clean = topic.trim().slice(0, 100);
    if (!clean) return sendLearnMenu(env, chatId, state);

    const track = findTrack(clean);
    if (!track) {
        state.custom = { topic: clean, lesson: 1 };
        await saveState(env.DB, userId, state); // "Try again" needs the topic even if generation fails
    }
    await sendLesson(env, chatId, userId, state, track);
}

async function handleAnswer(env, chatId, userId, state, quizId, choice) {
    const quiz = state.quiz;
    if (!quiz || quiz.id !== quizId) {
        await sendMessage(env, chatId, "That quiz is already closed. Send /learn to continue.");
        return;
    }
    const isCorrect = Number(choice) === quiz.answer;
    state.quiz = null;
    state.answered = (state.answered || 0) + 1;
    if (isCorrect) {
        state.correct = (state.correct || 0) + 1;
        if (quiz.track) state.steps = { ...state.steps, [quiz.track]: quiz.step + 1 };
    }
    await saveState(env.DB, userId, state);

    let buttons = [{ text: "➡️ Go deeper", callback_data: "learn_more" }];
    if (quiz.track && isCorrect) {
        buttons = [{ text: "➡️ Next lesson", callback_data: `learn_t:${quiz.track}` }];
    } else if (quiz.track) {
        buttons = [
            { text: "🔁 Teach it again", callback_data: `learn_t:${quiz.track}` },
            { text: "⏭ Skip", callback_data: `learn_skip:${quiz.track}:${quiz.step}` }
        ];
    }
    const verdict = isCorrect
        ? "✅ <b>Correct!</b>"
        : `❌ <b>Not quite.</b> The answer is <b>${LETTERS[quiz.answer]}.</b> ${lessonToHtml(quiz.options[quiz.answer])}`;
    await sendMessage(
        env, chatId,
        `${verdict}\n\n${lessonToHtml(quiz.explanation)}\n\nScore: ${state.correct || 0}/${state.answered}`,
        { parse_mode: "HTML", ...keyboard([buttons]) }
    );
}

export async function handleLearnCallback(env, chatId, userId, data) {
    const [action, key, value] = data.split(":");
    const state = await loadState(env.DB, userId);

    if (action === "learn_a") return handleAnswer(env, chatId, userId, state, key, value);

    if (action === "learn_more" || action === "learn_retry") {
        if (!state.custom) return sendLearnMenu(env, chatId, state);
        if (action === "learn_more") state.custom.lesson += 1;
        return sendLesson(env, chatId, userId, state, null);
    }

    if (!LEARNING_TRACKS[key]) return sendLearnMenu(env, chatId, state);
    if (action === "learn_skip") {
        // The button carries its own step, so tapping it twice can't skip two lessons
        state.steps = { ...state.steps, [key]: Number(value) + 1 };
        await saveState(env.DB, userId, state);
    }
    await sendLesson(env, chatId, userId, state, key);
}
