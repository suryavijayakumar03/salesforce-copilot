const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { createApp, readConfig, normalizeEmail, maskEmails } = require("../server");
const { UsageStore } = require("../lib/usage-store");
const { renderMarkdown } = require("../public/markdown.js");

test("local Markdown renderer makes tables, code and prose legible safely", () => {
  const html = renderMarkdown("# Title\n\nA paragraph.\n\n- one\n- two\n\n> quoted\n\n| Name | Value |\n| --- | --- |\n| A | `x` |\n\n```apex\nSystem.debug('<keep>');\n```");
  assert.match(html, /<h1>Title<\/h1>/);
  assert.match(html, /<table>[\s\S]*<th scope="col">Name<\/th>[\s\S]*<td><code>x<\/code><\/td>/);
  assert.match(html, /<blockquote>quoted<\/blockquote>/);
  assert.match(html, /System\.debug\(&#39;&lt;keep&gt;&#39;\);/);
});

test("Markdown renderer rejects hostile HTML, unsafe URLs and remote images", () => {
  const html = renderMarkdown('<script>alert(1)</script> [bad](javascript:alert(1)) ![avatar](https://evil.test/a.png)');
  assert.doesNotMatch(html, /<script|javascript:|<img/i);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /bad/);
  assert.match(html, /avatar/);
});

test("plain text remains readable and escaped", () => {
  assert.equal(renderMarkdown("hello & goodbye"), "<p>hello &amp; goodbye</p>");
});

test("renderer creates real accessible table structure, including blank lines and long tables", () => {
  const rows = Array.from({ length: 40 }, (_, n) => `| Row ${n} | Value ${n} |`).join("\n");
  const html = renderMarkdown(`\n\n| Name | Value |\n| :--- | ---: |\n${rows}\n\n| Solo |\n| --- |\n| Cell |\n`);
  assert.equal((html.match(/<table>/g) || []).length, 2);
  assert.equal((html.match(/<tbody>/g) || []).length, 2);
  assert.equal((html.match(/<tr>/g) || []).length, 43);
  assert.match(html, /<th scope="col">Name<\/th>/);
  assert.match(html, /<th scope="col">Solo<\/th>[\s\S]*<td>Cell<\/td>/);
  assert.doesNotMatch(html, /^\s*<br>/);
});

test("renderer preserves fenced code exactly and escapes raw HTML", () => {
  const code = "  if (x < 2) {\n\treturn \"&\";\n  }";
  const html = renderMarkdown(`<div>nope</div>\n\n\`\`\`js\n${code}\n\`\`\``);
  assert.match(html, /&lt;div&gt;nope&lt;\/div&gt;/);
  assert.match(html, /data-language="js"/);
  assert.match(html, /  if \(x &lt; 2\) \{\n\treturn &quot;&amp;&quot;;\n  \}/);
});

test("renderer handles malformed or encoded unsafe URLs, images and ordinary links", () => {
  const html = renderMarkdown("[safe](https://example.test/docs?q=1&x=2) [encoded](https://example.test/a%2Fb?q=one%26two) [secure](http://example.test) [mail](mailto:admin@example.test) [relative](/docs) [protocol-relative](//example.test/docs) [bad](javascript%3Aalert(1)) [broken](http://[) ![photo](https://example.test/photo.png)");
  assert.match(html, /href="https:\/\/example\.test\/docs\?q=1&amp;x=2"/);
  assert.match(html, /href="https:\/\/example\.test\/a%2Fb\?q=one%26two"/);
  assert.match(html, /href="http:\/\/example\.test\/"/);
  assert.match(html, /href="mailto:admin@example\.test"/);
  assert.doesNotMatch(html, /javascript|<img|photo\.png/i);
  assert.equal((html.match(/<a href=/g) || []).length, 4);
  assert.match(html, /relative protocol-relative bad\) broken photo/);
});

function makeClient({ fail = false } = {}) {
  const calls = [];
  return {
    calls,
    messages: {
      create: async (args) => {
        calls.push(args);
        if (fail) throw new Error("boom");
        return { content: [{ type: "text", text: "Here is your answer." }] };
      },
    },
  };
}

async function start(overrides = {}, clientOptions = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-"));
  const config = {
    ...readConfig({}),
    paidCode: "correct-horse-battery",
    dataDir,
    ...overrides,
  };
  const client = makeClient(clientOptions);
  const app = createApp({ client, config });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (url, body, ip = "9.9.9.9") => {
    const res = await fetch(base + url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": ip },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  return { base, post, client, dataDir, close: () => server.close() };
}

test("rejects a missing or oversized question", async () => {
  const t = await start({ maxQuestionChars: 50 });
  assert.equal((await t.post("/api/ask", { mode: "free", email: "a@b.co" })).status, 400);
  assert.equal(
    (await t.post("/api/ask", { question: "x".repeat(51), mode: "free", email: "a@b.co" })).status,
    400
  );
  assert.equal(t.client.calls.length, 0);
  t.close();
});

test("free sample needs a valid email", async () => {
  const t = await start();
  const r = await t.post("/api/ask", { question: "hi", mode: "free", email: "not-an-email" });
  assert.equal(r.status, 400);
  assert.equal(t.client.calls.length, 0);
  t.close();
});

test("free sample allows 3 questions, counts down, then stops without calling Claude", async () => {
  const t = await start({ freePerEmail: 3 });
  const ask = () => t.post("/api/ask", { question: "q", mode: "free", email: "Buyer@Example.com" });
  assert.equal((await ask()).body.freeRemaining, 2);
  assert.equal((await ask()).body.freeRemaining, 1);
  assert.equal((await ask()).body.freeRemaining, 0);
  const fourth = await ask();
  assert.equal(fourth.status, 403);
  assert.equal(fourth.body.code, "free_limit_reached");
  assert.ok(fourth.body.buyUrl.startsWith("https://"));
  assert.equal(t.client.calls.length, 3);
  t.close();
});

test("free answers are shorter than paid answers", async () => {
  const t = await start();
  await t.post("/api/ask", { question: "q", mode: "free", email: "a@b.co" });
  await t.post("/api/ask", { question: "q", mode: "paid", code: "correct-horse-battery" });
  assert.equal(t.client.calls[0].max_tokens, 900);
  assert.equal(t.client.calls[1].max_tokens, 2048);
  assert.match(t.client.calls[0].system, /free sample/);
  assert.doesNotMatch(t.client.calls[1].system, /free sample/);
  t.close();
});

test("all four answer modes receive time-sensitive accuracy guardrails", async () => {
  const t = await start();
  await t.post("/api/ask", { question: "What is the current Salesforce policy?", mode: "free", email: "free-normal@a.co" });
  await t.post("/api/ask", { question: "Current policy error output", task: "error", mode: "free", email: "free-error@a.co" });
  await t.post("/api/ask", { question: "What is the current Salesforce policy?", mode: "paid", code: "correct-horse-battery" });
  await t.post("/api/ask", { question: "Current policy error output", task: "error", mode: "paid", code: "correct-horse-battery" });
  assert.equal(t.client.calls.length, 4);
  for (const call of t.client.calls) {
    assert.match(call.system, /AI may be wrong/);
    assert.match(call.system, /Do not invent retirement dates/);
    assert.match(call.system, /current official Salesforce Help/);
    assert.match(call.system, /sandbox/);
    assert.match(call.system, /sandbox before production/);
    assert.match(call.system, /qualify conclusions/);
    assert.match(call.system, /cannot independently verify current policy/);
    assert.match(call.system, /never invent citations/);
    assert.match(call.system, /user-supplied documentation/);
    assert.doesNotMatch(call.system, /production-ready answers.*implement right away/);
  }
  t.close();
});

test("email aliases share one free allowance", async () => {
  assert.equal(normalizeEmail("Jane.Doe+promo@Gmail.com"), "janedoe@gmail.com");
  assert.equal(normalizeEmail("jane.doe@googlemail.com"), "janedoe@gmail.com");
  assert.equal(normalizeEmail("a+x@company.com"), "a@company.com");
  assert.equal(normalizeEmail("bad"), null);
  assert.equal(normalizeEmail(42), null);

  const t = await start({ freePerEmail: 1 });
  const first = await t.post("/api/ask", { question: "q", mode: "free", email: "jane.doe@gmail.com" });
  const second = await t.post("/api/ask", { question: "q", mode: "free", email: "janedoe+2@gmail.com" });
  assert.equal(first.status, 200);
  assert.equal(second.status, 403);
  t.close();
});

test("paid mode checks the password on the server", async () => {
  const t = await start();
  const bad = await t.post("/api/ask", { question: "q", mode: "paid", code: "wrong" });
  assert.equal(bad.status, 401);
  const none = await t.post("/api/ask", { question: "q", mode: "paid" });
  assert.equal(none.status, 401);
  const ok = await t.post("/api/ask", { question: "q", mode: "paid", code: "correct-horse-battery" });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.answer, "Here is your answer.");
  assert.equal(t.client.calls.length, 1);
  t.close();
});

test("old hard-coded password no longer works and is not in the page", async () => {
  const t = await start();
  const r = await t.post("/api/ask", { question: "q", mode: "paid", code: "sfadmin2024" });
  assert.equal(r.status, 401);
  const html = await (await fetch(t.base + "/")).text();
  assert.ok(html.includes("See example guidance for a Flow error"));
  assert.ok(!html.includes("sfadmin2024"));
  assert.ok(!html.includes("correct-horse-battery"));
  t.close();
});

test("paid mode is disabled when no password is configured", async () => {
  const t = await start({ paidCode: "" });
  const r = await t.post("/api/ask", { question: "q", mode: "paid", code: "" });
  assert.equal(r.status, 503);
  const v = await t.post("/api/verify", { code: "anything" });
  assert.equal(v.status, 503);
  t.close();
});

test("verify endpoint accepts the right code and rejects others", async () => {
  const t = await start();
  assert.equal((await t.post("/api/verify", { code: "correct-horse-battery" })).status, 200);
  assert.equal((await t.post("/api/verify", { code: "nope" })).status, 401);
  assert.equal((await t.post("/api/verify", {})).status, 401);
  t.close();
});

test("repeated wrong passwords lock that network out for the day", async () => {
  const t = await start({ failedCodesPerIpPerDay: 3 });
  for (let i = 0; i < 3; i++) {
    assert.equal((await t.post("/api/verify", { code: "bad" + i }, "5.5.5.5")).status, 401);
  }
  // Even the right code is refused now from that network.
  assert.equal((await t.post("/api/verify", { code: "correct-horse-battery" }, "5.5.5.5")).status, 429);
  // A different network is unaffected.
  assert.equal((await t.post("/api/verify", { code: "correct-horse-battery" }, "6.6.6.6")).status, 200);
  t.close();
});

test("global daily limit stops all Claude calls", async () => {
  const t = await start({ globalDailyLimit: 2, paidPerIpPerDay: 100 });
  const ask = (ip) => t.post("/api/ask", { question: "q", mode: "paid", code: "correct-horse-battery" }, ip);
  assert.equal((await ask("1.1.1.1")).status, 200);
  assert.equal((await ask("2.2.2.2")).status, 200);
  const third = await ask("3.3.3.3");
  assert.equal(third.status, 503);
  assert.equal(third.body.code, "capacity");
  assert.equal(t.client.calls.length, 2);
  t.close();
});

test("free samples cannot use up the whole daily budget", async () => {
  const t = await start({ globalDailyLimit: 10, freeDailyLimit: 2, freePerIpPerDay: 100 });
  const free = (n) => t.post("/api/ask", { question: "q", mode: "free", email: `user${n}@x.co` });
  assert.equal((await free(1)).status, 200);
  assert.equal((await free(2)).status, 200);
  const third = await free(3);
  assert.equal(third.status, 503);
  assert.equal(third.body.code, "free_capacity");
  // Paying customers still get through.
  const paid = await t.post("/api/ask", { question: "q", mode: "paid", code: "correct-horse-battery" });
  assert.equal(paid.status, 200);
  t.close();
});

test("per-network limits apply to free and paid use", async () => {
  const t = await start({ freePerIpPerDay: 2, paidPerIpPerDay: 1 });
  const free = (n) => t.post("/api/ask", { question: "q", mode: "free", email: `p${n}@x.co` }, "7.7.7.7");
  assert.equal((await free(1)).status, 200);
  assert.equal((await free(2)).status, 200);
  assert.equal((await free(3)).status, 429);
  const paid = () => t.post("/api/ask", { question: "q", mode: "paid", code: "correct-horse-battery" }, "8.8.8.8");
  assert.equal((await paid()).status, 200);
  assert.equal((await paid()).status, 429);
  t.close();
});

test("a failed Claude call does not use up the visitor's allowance", async () => {
  const t = await start({ freePerEmail: 1 }, { fail: true });
  const r = await t.post("/api/ask", { question: "q", mode: "free", email: "a@b.co" });
  assert.equal(r.status, 500);
  assert.equal(r.body.error, "Failed to get answer. Please try again.");
  const dataFile = JSON.parse(fs.readFileSync(path.join(t.dataDir, "usage.json"), "utf8"));
  assert.equal(dataFile.global, 0);
  assert.equal(dataFile.emails["a@b.co"], 0);
  t.close();
});

test("usage survives a restart and each lead is logged once", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-store-"));
  const limits = { ...readConfig({}), freePerEmail: 3 };
  const a = new UsageStore(dir);
  assert.equal(a.reserve({ kind: "free", email: "lead@x.co", ip: "1.1.1.1", limits }).ok, true);
  assert.equal(a.reserve({ kind: "free", email: "lead@x.co", ip: "1.1.1.1", limits }).ok, true);

  const b = new UsageStore(dir); // simulates a restart
  assert.equal(b.freeRemaining("lead@x.co", 3), 1);

  const leads = fs.readFileSync(path.join(dir, "leads.jsonl"), "utf8").trim().split("\n");
  assert.equal(leads.length, 1);
  assert.equal(JSON.parse(leads[0]).email, "lead@x.co");
});

test("a new lead is sent once to the sheet webhook and a failing webhook does not break anything", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-hook-"));
  const limits = { ...readConfig({}), freePerEmail: 3 };
  const calls = [];
  const okFetch = async (url, opts) => { calls.push({ url, body: JSON.parse(opts.body) }); return { ok: true }; };
  const a = new UsageStore(dir, { leadsWebhookUrl: "https://example.test/hook", leadsWebhookSecret: "s3", fetchImpl: okFetch });
  assert.equal(a.reserve({ kind: "free", email: "h@x.co", ip: "1.1.1.1", limits }).ok, true);
  assert.equal(a.reserve({ kind: "free", email: "h@x.co", ip: "1.1.1.1", limits }).ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.email, "h@x.co");
  assert.equal(calls[0].body.secret, "s3");

  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-hook2-"));
  const badFetch = async () => { throw new Error("network down"); };
  const b = new UsageStore(dir2, { leadsWebhookUrl: "https://example.test/hook", fetchImpl: badFetch });
  assert.equal(b.reserve({ kind: "free", email: "z@x.co", ip: "2.2.2.2", limits }).ok, true);
  await new Promise((r) => setTimeout(r, 20));
});

test("answers are returned as plain text for the page to escape", async () => {
  const t = await start();
  const html = await (await fetch(t.base + "/")).text();
  assert.ok(html.includes("function esc("));
  assert.ok(html.includes("esc(text)"));
  assert.match(html, /AI may be wrong, especially about current Salesforce policies and dates/);
  assert.match(html, /https:\/\/help\.salesforce\.com\/s\//);
  assert.match(html, /validate suggestions in a sandbox before production/);
  assert.ok(html.includes('Inputs are sent to Claude AI. Do not paste confidential org data, personal information, or credentials.'));
  assert.ok(!html.includes('nothing you paste is stored'));
  assert.ok(!html.includes('Email addresses are masked automatically'));
  assert.ok(html.includes("Get AI guidance on what may have failed and possible next steps."));
  assert.equal((html.match(/Get guidance/g) || []).length, 2);
  assert.ok(!html.includes("You'll get what failed, why, the exact fix"));
  assert.ok(html.includes("See example guidance for a Flow error"));
  assert.ok(html.includes("Show me the example"));
  t.close();
});

test("default free sample is 10 questions per email and buy link is Gumroad", () => {
  const c = readConfig({});
  assert.equal(c.freePerEmail, 10);
  assert.equal(c.freePerIpPerDay, 10);
  assert.ok(c.buyUrl.includes("gumroad.com"));
});

test("error fixer accepts long pastes, uses the fixer prompt and masks emails", async () => {
  const t = await start();
  const paste = "Flow Interview failed. Element Update_Owner. Sent to jane.doe@acme.com. " + "x".repeat(5000);
  const r = await t.post("/api/ask", { question: paste, task: "error", mode: "free", email: "a@b.co" });
  assert.equal(r.status, 200);
  const call = t.client.calls[0];
  assert.match(call.system, /Salesforce Error Fixer/);
  assert.equal(call.max_tokens, 1400);
  assert.ok(!call.messages[0].content.includes("jane.doe@acme.com"));
  assert.ok(call.messages[0].content.includes("[email]"));
  assert.equal(r.body.freeRemaining, 9);
  t.close();
});

test("error fixer has its own size limits and normal questions keep theirs", async () => {
  const t = await start({ maxErrorCharsFree: 100, maxErrorCharsPaid: 200, maxQuestionChars: 50 });
  const free = await t.post("/api/ask", { question: "x".repeat(101), task: "error", mode: "free", email: "a@b.co" });
  assert.equal(free.status, 400);
  const paid = await t.post("/api/ask", { question: "x".repeat(150), task: "error", mode: "paid", code: "correct-horse-battery" });
  assert.equal(paid.status, 200);
  assert.equal(t.client.calls[0].max_tokens, 2500);
  const q = await t.post("/api/ask", { question: "x".repeat(60), mode: "free", email: "a@b.co" });
  assert.equal(q.status, 400);
  t.close();
});

test("maskEmails hides addresses only", () => {
  assert.equal(maskEmails("Owner: a.b@x.io, Id 0015g00000ABC"), "Owner: [email], Id 0015g00000ABC");
});

test("anonymous mode allows 2 questions per network, then asks for an email", async () => {
  const t = await start();
  const ask = (ip) => t.post("/api/ask", { question: "q", mode: "anon" }, ip);
  const a = await ask("5.5.5.5");
  assert.equal(a.status, 200);
  assert.equal(a.body.anonRemaining, 1);
  assert.equal((await ask("5.5.5.5")).body.anonRemaining, 0);
  const third = await ask("5.5.5.5");
  assert.equal(third.status, 403);
  assert.equal(third.body.code, "anon_limit");
  assert.equal(t.client.calls.length, 2);
  assert.match(t.client.calls[0].system, /free sample/);
  assert.equal(t.client.calls[0].max_tokens, 900);
  const other = await ask("6.6.6.6");
  assert.equal(other.status, 200);
  const withEmail = await t.post("/api/ask", { question: "q", mode: "free", email: "new@x.co" }, "5.5.5.5");
  assert.equal(withEmail.status, 200);
  t.close();
});
