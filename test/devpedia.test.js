import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import {
  buildDevpediaIssue,
  buildPublishReply,
  createDevpediaPublisher,
  extractIssueLink,
  normalizeGithubRepo,
  parsePublishCommand,
  publishFromEvaluation,
  sanitizeText,
} from "../src/services/devpedia.js";
import { startHealthAndAdminServer } from "../src/services/healthServer.js";
import { createTicket, handleSommelierMessage } from "../src/services/sommelier.js";

const GROUP = "120363000000000001@g.us";
const SECRET = "whsec";
const config = { enabled: true, token: "ghp_test", repo: "ApenasGabs/devpedia", autoLevels: ["green", "yellow"] };
const sommelierConfig = { enabled: true, webhookSecret: SECRET, groupId: GROUP, rateLimitMax: 5, rateLimitWindowMs: 600000 };
const silent = { log: () => {} };

/** GitHub falso: guarda issues em memoria e registra as chamadas. */
const fakeGitHub = (initial = []) => {
  const issues = [...initial];
  const calls = [];
  const fetchFn = async (url, init = {}) => {
    calls.push({ url, method: init.method || "GET", headers: init.headers, body: init.body ? JSON.parse(init.body) : null });
    if ((init.method || "GET") === "POST") {
      const created = { number: 100 + issues.length, html_url: `https://github.com/ApenasGabs/devpedia/issues/${100 + issues.length}`, ...JSON.parse(init.body) };
      issues.push(created);
      return new Response(JSON.stringify(created), { status: 201 });
    }
    return new Response(JSON.stringify(issues), { status: 200 });
  };
  return { fetchFn, calls, issues };
};

const tool = (url, level, extra = {}) => ({ repo: { url, fullName: url.split("github.com/")[1], description: "Desc" }, verdict: { level }, ...extra });

test("normalizeGithubRepo aceita so repositorios GitHub validos", () => {
  assert.deepEqual(normalizeGithubRepo("https://github.com/Acme/Tool/tree/main?x=1"), {
    owner: "Acme",
    name: "Tool",
    url: "https://github.com/Acme/Tool",
    key: "acme/tool",
  });
  assert.equal(normalizeGithubRepo("acme/tool.git").url, "https://github.com/acme/tool");
  assert.equal(normalizeGithubRepo("https://www.github.com/acme/tool).").url, "https://github.com/acme/tool");
  for (const bad of ["", "javascript:alert(1)", "https://gist.github.com/a/b", "https://evil.com/github.com/a/b", "https://github.com/acme", "a/b/c", "acme/..", "-bad/x"]) {
    assert.equal(normalizeGithubRepo(bad), null, bad);
  }
});

test("sanitizeText neutraliza mencoes, HTML, quebras e cabecalhos", () => {
  const out = sanitizeText("### Oi @fulano\n<script>x</script> ok");
  assert.equal(out.includes("@fulano"), false);
  assert.match(out, /@​fulano/);
  assert.equal(/[<>\n]/.test(out), false);
  assert.equal(out.startsWith("#"), false);
});

test("buildDevpediaIssue gera o formato do Issue Form sem dados do participante", () => {
  const repo = normalizeGithubRepo("acme/tool");
  const issue = buildDevpediaIssue({ repo, description: "ORM leve @alguem", sourceUrl: "https://www.instagram.com/reel/ABC123/?igsh=track", verdictLevel: "green" });
  assert.equal(issue.title, "tool");
  assert.deepEqual(issue.labels, ["ferramenta"]);
  assert.match(issue.body, /^### Link principal\n\nhttps:\/\/github\.com\/acme\/tool\n\n### O que é\n\nORM leve @​alguem/);
  assert.match(issue.body, /### Categoria principal\n\n_No response_/);
  assert.match(issue.body, /🟢 vale testar/);
  assert.match(issue.body, /Fonte: https:\/\/www\.instagram\.com\/reel\/ABC123\/(?!\?)/);
  assert.equal(extractIssueLink(issue.body).key, "acme/tool");

  const noSource = buildDevpediaIssue({ repo, sourceUrl: "javascript:alert(1)" });
  assert.equal(noSource.body.includes("Fonte"), false);
  assert.match(noSource.body, /### O que é\n\n_No response_/);
});

test("parsePublishCommand: alvos validos, invalidos e limite", () => {
  assert.equal(parsePublishCommand("https://github.com/a/b"), null);
  assert.equal(parsePublishCommand("!publicarx a/b"), null);
  assert.deepEqual(parsePublishCommand("!publicar").targets, []);
  const cmd = parsePublishCommand("!PUBLICAR https://github.com/a/b a/b c/d lixo e/f g/h");
  assert.deepEqual(cmd.targets.map((t) => t.key), ["a/b", "c/d", "e/f"]);
  assert.deepEqual(cmd.invalid, ["lixo"]);
});

test("publisher desativado nao chama o GitHub", async () => {
  const gh = fakeGitHub();
  const pub = createDevpediaPublisher({ config: { ...config, enabled: false }, fetchFn: gh.fetchFn, logger: silent });
  assert.equal(pub.enabled, false);
  assert.deepEqual(await pub.publish({ repoUrl: "a/b" }), { status: "disabled" });
  assert.equal(createDevpediaPublisher({ config: { ...config, token: "" } }).enabled, false);
  assert.equal(gh.calls.length, 0);
});

test("publisher cria issue, reaproveita existente (inclusive fechada) e evita corrida", async () => {
  const closed = { number: 7, state: "closed", html_url: "https://github.com/ApenasGabs/devpedia/issues/7", body: "### Link principal\n\nhttps://github.com/Old/Thing\n\n### O que é\n\nx" };
  const pr = { number: 8, pull_request: {}, body: "### Link principal\n\nhttps://github.com/pr/only" };
  const gh = fakeGitHub([closed, pr]);
  const pub = createDevpediaPublisher({ config, fetchFn: gh.fetchFn, logger: silent });

  const exists = await pub.publish({ repoUrl: "https://github.com/old/thing" });
  assert.equal(exists.status, "exists");
  assert.equal(exists.number, 7);

  const [a, b] = await Promise.all([pub.publish({ repoUrl: "acme/tool" }), pub.publish({ repoUrl: "https://github.com/ACME/tool" })]);
  assert.equal(a.status, "created");
  assert.equal(b, a);
  const posts = gh.calls.filter((c) => c.method === "POST");
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, "https://api.github.com/repos/ApenasGabs/devpedia/issues");
  assert.equal(posts[0].headers.Authorization, "Bearer ghp_test");
  assert.deepEqual(posts[0].body.labels, ["ferramenta"]);
  assert.match(gh.calls[0].url, /state=all&labels=ferramenta/);

  const again = await pub.publish({ repoUrl: "acme/tool" });
  assert.equal(again.status, "exists");
  assert.equal(gh.calls.filter((c) => c.method === "POST").length, 1);

  assert.equal((await pub.publish({ repoUrl: "https://gitlab.com/a/b" })).status, "invalid");
  assert.equal((await pub.publish({ repoUrl: "pr/only" })).status, "created");
});

test("publisher devolve falha do GitHub sem lancar", async () => {
  const pub = createDevpediaPublisher({ config, fetchFn: async () => new Response("rate limited", { status: 403 }), logger: silent });
  const r = await pub.publish({ repoUrl: "a/b" });
  assert.equal(r.status, "failed");
  assert.match(r.error, /GitHub HTTP 403/);
});

test("publishFromEvaluation publica so 🟢/🟡 e lista os 🔴", async () => {
  const gh = fakeGitHub();
  const pub = createDevpediaPublisher({ config, fetchFn: gh.fetchFn, logger: silent });
  const payload = {
    status: "done",
    result: {
      source: { kind: "instagram", url: "https://www.instagram.com/reel/XYZ12/" },
      tools: [
        tool("https://github.com/a/green", "green", { explanation: { summary: { what: "Resumo LLM" } } }),
        tool("https://github.com/a/yellow", "yellow"),
        tool("https://github.com/a/red", "red"),
        tool("https://github.com/a/green", "green"),
        { repo: { url: "https://evil.com/x" }, verdict: { level: "green" } },
      ],
    },
  };
  const out = await publishFromEvaluation(payload, pub, config.autoLevels);
  assert.deepEqual(out.published.map((r) => [r.name, r.status]), [["green", "created"], ["yellow", "created"]]);
  assert.deepEqual(out.skipped.map((s) => [s.name, s.level]), [["red", "red"]]);
  const greenBody = gh.issues.find((i) => i.title === "green").body;
  assert.match(greenBody, /Resumo LLM/);
  assert.match(greenBody, /Fonte: https:\/\/www\.instagram\.com\/reel\/XYZ12\//);

  assert.deepEqual(await publishFromEvaluation({ ...payload, status: "failed" }, pub), { published: [], skipped: [] });
  assert.deepEqual(await publishFromEvaluation(payload, createDevpediaPublisher({ config: { ...config, enabled: false } })), { published: [], skipped: [] });
  assert.deepEqual((await publishFromEvaluation(payload, pub, [])).published, []);
});

test("buildPublishReply resume cada resultado", () => {
  const text = buildPublishReply({
    published: [
      { status: "created", name: "a", url: "u1" },
      { status: "exists", name: "b", url: "u2" },
      { status: "failed", name: "c", error: "boom" },
      { status: "invalid", input: "lixo" },
      { status: "disabled" },
    ],
    skipped: [{ name: "r", url: "https://github.com/x/r", level: "red" }],
  });
  assert.match(text, /\*a\* foi para o devpedia \(aguarda moderação\): u1/);
  assert.match(text, /\*b\* já está no devpedia: u2/);
  assert.match(text, /Não consegui enviar \*c\*.*boom/);
  assert.match(text, /Link inválido para o devpedia: lixo/);
  assert.match(text, /!publicar https:\/\/github\.com\/x\/r/);
  assert.equal(text.split("\n").length, 5);
  assert.equal(buildPublishReply({}), "");
});

test("!publicar no grupo: desativado, uso, limite e publicacao sem chamar o sommelier", async () => {
  const replies = [];
  let sommelierCalls = 0;
  const gh = fakeGitHub();
  const publisher = createDevpediaPublisher({ config, fetchFn: gh.fetchFn, logger: silent });
  const common = {
    chatId: GROUP,
    messageId: "M",
    authorId: "a",
    reply: async (t) => replies.push(t),
    config: sommelierConfig,
    fetchFn: async () => {
      sommelierCalls++;
      return new Response("{}", { status: 202 });
    },
  };

  assert.equal((await handleSommelierMessage({ ...common, text: "!publicar a/b", limiter: () => true })).reason, "publish_disabled");
  assert.equal((await handleSommelierMessage({ ...common, text: "!publicar", limiter: () => true, publisher })).reason, "publish_usage");
  assert.equal((await handleSommelierMessage({ ...common, text: "!publicar a/b", limiter: () => false, publisher })).reason, "rate_limited");

  let cost = 0;
  const r = await handleSommelierMessage({
    ...common,
    text: "!publicar https://github.com/acme/tool lixo",
    limiter: (_key, c) => {
      cost = c;
      return true;
    },
    publisher,
  });
  assert.equal(r.reason, "published");
  assert.equal(cost, 1);
  assert.equal(sommelierCalls, 0);
  assert.equal(gh.issues.length, 1);
  assert.match(replies.at(-1), /\*tool\* foi para o devpedia/);
  assert.match(replies.at(-1), /Link inválido para o devpedia: lixo/);
  assert.match(replies[0], /não está ativada/);
  assert.match(replies[1], /Uso: !publicar/);
});

test("rota do webhook chama onSommelierResult so apos entrega e ignora falhas dele", async () => {
  const hooks = [];
  let online = true;
  let throwInHook = false;
  const srv = await startHealthAndAdminServer({
    port: 0,
    host: "127.0.0.1",
    sommelierConfig,
    sendSommelierResult: async () => (online ? { ok: true } : { ok: false, error: "offline" }),
    onSommelierResult: async (payload, ctx) => {
      hooks.push({ payload, ctx });
      if (throwInHook) throw new Error("github down");
    },
  });
  const post = (payload, signWith = SECRET) => {
    const body = JSON.stringify(payload);
    return fetch(`http://127.0.0.1:${srv.port}/api/sommelier/result`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Sommelier-Signature": `sha256=${createHmac("sha256", signWith).update(body).digest("hex")}` },
      body,
    });
  };
  const meta = { chatId: GROUP, messageId: "MSG1", requester: "5511@s.whatsapp.net", quotedText: "link", ticket: createTicket(GROUP, "MSG1", SECRET) };
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    assert.equal((await post({ status: "done", text: "ok", metadata: meta })).status, 200);
    await tick();
    assert.equal(hooks.length, 1);
    assert.deepEqual(hooks[0].ctx, { chatId: GROUP, quoted: { messageId: "MSG1", participant: "5511@s.whatsapp.net", text: "link" } });

    assert.equal((await post({ status: "done", text: "x", metadata: meta }, "wrong")).status, 401);
    assert.equal((await post({ status: "done", text: "x", metadata: { ...meta, ticket: "forjado" } })).status, 403);
    online = false;
    assert.equal((await post({ status: "done", text: "x", metadata: meta })).status, 503);
    await tick();
    assert.equal(hooks.length, 1);

    online = true;
    throwInHook = true;
    assert.equal((await post({ status: "done", text: "x", metadata: meta })).status, 200);
    await tick();
    assert.equal(hooks.length, 2);
  } finally {
    console.warn = originalWarn;
    await srv.close();
  }
});
