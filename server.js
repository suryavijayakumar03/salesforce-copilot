const express = require("express");
const crypto = require("crypto");
const path = require("path");
const { UsageStore } = require("./lib/usage-store");

const SYSTEM_PROMPT = `You are an expert Salesforce Admin AI Copilot with 10+ years of experience.

You help Salesforce Admins with:
- Salesforce Flows (Screen Flows, Record-Triggered Flows, Scheduled Flows)
- Validation Rules (formula syntax, error messages)
- Apex code (triggers, classes, test classes)
- SOQL queries
- Reports and Dashboards
- Permissions and Security (Profiles, Permission Sets, OWD, Sharing Rules)
- Process Builder (and migrating to Flow)
- Custom Objects and Fields
- Integration tips (REST API, webhooks, Connected Apps)
- Error debugging and troubleshooting

Your responses should:
- Be clear, specific, and immediately usable
- Include complete code/formula when asked
- Explain WHY something works, not just HOW
- Mention any gotchas or common mistakes
- Be formatted with headers and code blocks for readability

Provide practical, implementation-oriented answers, but require the admin to validate suggestions in a sandbox and confirm current official documentation before production.`;

const FREE_ADDENDUM = `

This is a free sample answer. Keep it concise (under about 350 words), put the most useful fix first, and do not ask follow-up questions.`;

const CURRENT_INFO_GUARDRAIL = `

Accuracy guardrail for time-sensitive Salesforce information:
- AI may be wrong, especially about current Salesforce policy, product lifecycle, enforcement, availability, or dates.
- Do not invent retirement dates, enforcement dates, roadmap status, or other current-policy claims.
- You cannot independently verify current policy because you have no live retrieval. Do not imply that you checked a source, and never invent citations, links, article numbers, or quotations.
- Treat user-supplied documentation or excerpts as unverified material, qualify conclusions based on it, and direct the user to check current official Salesforce Help and release documentation themselves.
- Direct the user to current official Salesforce Help and release documentation, and recommend validating changes in a sandbox before production.
- Do not present this guidance as a permanent Salesforce policy; policies and documentation can change.`;

const ERROR_PROMPT = `You are the Salesforce Error Fixer: a senior Salesforce Admin with 10+ years of experience who reads Salesforce error output and finds the fix.

The user pastes one of these: a Flow error email ("An error occurred with your flow" / "unhandled fault"), a Flow debug output, an Apex exception email or stack trace, a validation rule or DML error message, a deployment error, or a debug log.

Answer with exactly these sections, using these headings:

## What failed
The flow, element or component that failed, using the exact API names that appear in the pasted text. Name the error type (for example FIELD_CUSTOM_VALIDATION_EXCEPTION, REQUIRED_FIELD_MISSING, null reference, Too many SOQL queries).

## Why it failed
The root cause in plain English, in two to four sentences. Point to the exact line or value in the paste that proves it. If another automation (validation rule, trigger, another flow) caused it, say so.

## How to fix it
Numbered steps the admin can follow in Setup or Flow Builder. Include any formula, condition or code needed.

## Stop it happening again
The fault path to add (which element, what to put on it) and a short, friendly error message to show users instead of "unhandled fault".

## Check before you deploy
Two or three quick tests to run in a sandbox to confirm the fix.

Rules:
- Use only names and values that appear in the paste. Never invent element, field or object names. If something you need is missing, say exactly what to look for.
- If the cause is uncertain, give the most likely cause first and say how to confirm it.
- If the paste is not a Salesforce error, say briefly what to paste instead.`;

const FREE_ERROR_ADDENDUM = `

This is a free sample. Keep every section, but keep the whole answer under about 450 words.`;

// Mask email addresses in pasted error text before it leaves the server.
function maskEmails(text) {
  return text.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]");
}

function intFrom(env, key, fallback) {
  const n = parseInt(env[key], 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function readConfig(env = process.env) {
  return {
    model: env.CLAUDE_MODEL || "claude-sonnet-4-6",
    paidCode: env.PAID_ACCESS_CODE || "",
    freePerEmail: intFrom(env, "FREE_QUESTIONS_PER_EMAIL", 10),
    freePerIpPerDay: intFrom(env, "FREE_PER_IP_PER_DAY", 10),
    anonPerIpPerDay: intFrom(env, "ANON_PER_IP_PER_DAY", 2),
    paidPerIpPerDay: intFrom(env, "PAID_PER_IP_PER_DAY", 30),
    freeDailyLimit: intFrom(env, "FREE_DAILY_LIMIT", 150),
    globalDailyLimit: intFrom(env, "GLOBAL_DAILY_LIMIT", 400),
    maxQuestionChars: intFrom(env, "MAX_QUESTION_CHARS", 2000),
    maxErrorCharsFree: intFrom(env, "MAX_ERROR_CHARS_FREE", 15000),
    maxErrorCharsPaid: intFrom(env, "MAX_ERROR_CHARS_PAID", 30000),
    failedCodesPerIpPerDay: intFrom(env, "FAILED_CODES_PER_IP_PER_DAY", 15),
    dataDir: env.DATA_DIR || path.join(__dirname, "data"),
    leadsWebhookUrl: env.LEADS_WEBHOOK_URL || "",
    leadsWebhookSecret: env.LEADS_WEBHOOK_SECRET || "",
    buyUrl: env.BUY_URL || "https://suryaairevops.gumroad.com/l/sfcopilot",
  };
}

// Compare secrets without leaking length or position through timing.
function safeEqual(a, b) {
  const ha = crypto.createHash("sha256").update(String(a)).digest();
  const hb = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

// Lowercase, drop "+tag", and fold Gmail dots so one person cannot
// get unlimited free samples from name+1@gmail.com, na.me@gmail.com, etc.
function normalizeEmail(raw) {
  if (typeof raw !== "string") return null;
  const value = raw.trim().toLowerCase();
  if (value.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value)) return null;
  let [local, domain] = value.split("@");
  local = local.split("+")[0];
  if (domain === "gmail.com" || domain === "googlemail.com") {
    local = local.replace(/\./g, "");
    domain = "gmail.com";
  }
  if (!local) return null;
  return `${local}@${domain}`;
}

function createApp({ client, config = readConfig(), store }) {
  const usage = store || new UsageStore(config.dataDir, {
    leadsWebhookUrl: config.leadsWebhookUrl,
    leadsWebhookSecret: config.leadsWebhookSecret,
  });
  const app = express();

  app.set("trust proxy", 1); // Railway sits behind one proxy; req.ip is the real visitor
  app.use(express.json({ limit: "120kb" }));
  app.use(express.static(path.join(__dirname, "public")));

  app.get("/api/health", (req, res) => res.json({ ok: true }));

  // Check a paid-access password on the server (never in the page).
  function checkPaidCode(req, res, code) {
    if (!config.paidCode) {
      res.status(503).json({ error: "Paid access is not configured yet." });
      return false;
    }
    if (usage.failureCount(req.ip) >= config.failedCodesPerIpPerDay) {
      res.status(429).json({ error: "Too many incorrect attempts. Please try again tomorrow." });
      return false;
    }
    if (typeof code !== "string" || !safeEqual(code, config.paidCode)) {
      usage.recordFailure(req.ip);
      res.status(401).json({ error: "Incorrect password. Please try again." });
      return false;
    }
    return true;
  }

  app.post("/api/verify", (req, res) => {
    const body = req.body || {};
    if (!checkPaidCode(req, res, body.code)) return;
    res.json({ ok: true });
  });

  app.post("/api/ask", async (req, res) => {
    const body = req.body || {};
    const question = typeof body.question === "string" ? body.question.trim() : "";
    const task = body.task === "error" ? "error" : "question";

    if (!question) {
      return res.status(400).json({ error: task === "error" ? "Paste the error first." : "Question is required" });
    }
    const maxChars =
      task === "error"
        ? body.mode === "paid" ? config.maxErrorCharsPaid : config.maxErrorCharsFree
        : config.maxQuestionChars;
    if (question.length > maxChars) {
      const what = task === "error" ? "Pasted error" : "Question";
      const tip = task === "error" ? " Paste just the error part of the email or log." : "";
      return res.status(400).json({ error: `${what} is too long (maximum ${maxChars} characters).${tip}` });
    }

    let kind;
    let email = null;
    if (body.mode === "paid") {
      if (!checkPaidCode(req, res, body.code)) return;
      kind = "paid";
    } else if (body.mode === "anon") {
      kind = "anon";
    } else {
      email = normalizeEmail(body.email);
      if (!email) {
        return res.status(400).json({ error: "Enter a valid email address to use the free sample." });
      }
      kind = "free";
    }

    const reservation = usage.reserve({ kind, email, ip: req.ip, limits: config });
    if (!reservation.ok) {
      return res
        .status(reservation.status)
        .json({ error: reservation.message, code: reservation.code, buyUrl: config.buyUrl });
    }

    try {
      const isError = task === "error";
      const system = isError
        ? (kind !== "paid" ? ERROR_PROMPT + FREE_ERROR_ADDENDUM : ERROR_PROMPT) + CURRENT_INFO_GUARDRAIL
        : (kind !== "paid" ? SYSTEM_PROMPT + FREE_ADDENDUM : SYSTEM_PROMPT) + CURRENT_INFO_GUARDRAIL;
      const maxTokens = isError ? (kind !== "paid" ? 1400 : 2500) : kind !== "paid" ? 900 : 2048;
      const content = isError ? "Here is the Salesforce error output:\n\n" + maskEmails(question) : question;
      const message = await client.messages.create({
        model: config.model,
        max_tokens: maxTokens,
        system,
        messages: [{ role: "user", content }],
      });

      const answer = message.content && message.content[0] && message.content[0].text;
      if (!answer) throw new Error("Empty response from Claude");

      const payload = { answer };
      if (kind === "free") payload.freeRemaining = usage.freeRemaining(email, config.freePerEmail);
      if (kind === "anon") payload.anonRemaining = usage.anonRemaining(req.ip, config.anonPerIpPerDay);
      res.json(payload);
    } catch (error) {
      usage.release(reservation);
      console.error("Claude API error:", error && error.message ? error.message : error);
      res.status(500).json({ error: "Failed to get answer. Please try again." });
    }
  });

  return app;
}

if (require.main === module) {
  require("dotenv").config();
  const Anthropic = require("@anthropic-ai/sdk");
  const config = readConfig();

  if (!process.env.ANTHROPIC_API_KEY) {
    console.warn("WARNING: ANTHROPIC_API_KEY is not set. Questions will fail.");
  }
  if (!config.paidCode) {
    console.warn(
      "WARNING: PAID_ACCESS_CODE is not set. Paid access is disabled until you set it; the free sample still works."
    );
  }

  const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  const app = createApp({ client, config });
  const PORT = process.env.PORT || 3000;
  app.listen(PORT, () => {
    console.log(`\n🚀 Salesforce Copilot running at http://localhost:${PORT}\n`);
  });
}

module.exports = { createApp, readConfig, normalizeEmail, maskEmails };
