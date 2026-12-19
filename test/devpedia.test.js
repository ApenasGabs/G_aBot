import Database from "better-sqlite3";
import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync } from "node:crypto";
import test from "node:test";
import { setupDatabase } from "../src/db/schema.js";
import {
  buildDevpediaIssue,
  buildPublishReply,
  createDevpediaPublisher,
  createGithubUserStore,
  createPublishPromptFlow,
  extractIssueLink,
  inferDevpediaMetadata,
  normalizeGithubLogin,
  normalizeGithubRepo,
  parseGithubCommand,
  parsePublishCommand,
  publishFromEvaluation,
  sanitizeText,
} from "../src/services/devpedia.js";
import { startHealthAndAdminServer } from "../src/services/healthServer.js";
import { createTicket, handleSommelierMessage } from "../src/services/sommelier.js";

const GROUP = "120363000000000001@g.us";
const SECRET = "whsec";
const DEVPEDIA_ISSUES = "https://api.github.com/repos/ApenasGabs/devpedia/issues";
const config = { enabled: true, token: "ghp_test", repo: "ApenasGabs/devpedia", autoLevels: ["green", "yellow"] };
const sommelierConfig = { enabled: true, webhookSecret: SECRET, groupId: GROUP, rateLimitMax: 5, rateLimitWindowMs: 600000 };
const silent = { log: () => {}, warn: () => {} };
const json = (data, status = 200) => new Response(JSON.stringify(data), { status });

/**
 * GitHub falso: issues do devpedia em memoria + GET /repos/{owner}/{repo}.
 * `missing`: chaves "owner/repo" (minusculas) que dao 404; `renames`: chave -> "Owner/Novo"; `privateRepos`: chaves privadas.
 */
const fakeGitHub = ({ issues: initial = [], missing = [], renames = {}, privateRepos = [], listPage } = {}) => {
  const issues = [...initial];
  const calls = [];
  const fetchFn = async (url, init = {}) => {
    const method = init.method || "GET";
    calls.push({ url, method, headers: init.headers, body: init.body ? JSON.parse(init.body) : null });
    if (url.startsWith(DEVPEDIA_ISSUES)) {
      if (method === "POST") {
        const number = 100 + issues.length;
        const created = { number, html_url: `https://github.com/ApenasGabs/devpedia/issues/${number}`, ...JSON.parse(init.body) };
        issues.push(created);
        return json(created, 201);
      }
      return json(listPage ? listPage(url) : issues);
    }
    const [, owner, name] = new URL(url).pathname.match(/^\/repos\/([^/]+)\/([^/]+)$/) || [];
    const key = `${owner}/${name}`.toLowerCase();
    if (!owner || missing.includes(key)) return new Response('{"message":"Not Found"}', { status: 404 });
    const full = renames[key] || `${owner}/${name}`;
    return json({ html_url: `https://github.com/${full}`, description: `API: ${full}`, private: privateRepos.includes(key) });
  };
  return { fetchFn, calls, issues, posts: () => calls.filter((c) => c.method === "POST") };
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
  assert.equal(normalizeGithubRepo("my-org/x").key, "my-org/x");
  assert.equal(normalizeGithubRepo("https://github.com/foo-/bar").key, "foo-/bar", "contas antigas com hifen no fim");
  const bad = [
    "",
    "javascript:alert(1)",
    "https://gist.github.com/a/b",
    "https://evil.com/github.com/a/b",
    "https://github.com/acme",
    "a/b/c",
    "acme/..",
    "-bad/x",
    `${"a".repeat(40)}/x`,
    "https://github.com/settings/profile",
    "https://github.com/orgs/acme",
    "topics/ai",
    "Marketplace/actions",
  ];
  for (const input of bad) assert.equal(normalizeGithubRepo(input), null, input);
});

test("sanitizeText neutraliza mencoes, links, referencias, HTML e bidi", () => {
  const out = sanitizeText(
    "### Oi @fulano\n<script>x</script> [clique](https://evil.example) ![x](https://t.example/p.png) www.evil.example acme/other#1 #12 GH-3 ‮txt.exe",
  );
  assert.equal(/@fulano|\]\(|:\/\/|www\.|#\d|GH-\d|[<>\n‮]/i.test(out), false, out);
  assert.match(out, /@​fulano/);
  assert.match(out, /\[clique\] \(https:​\/\/evil\.example\)/);
  assert.match(out, /acme\/other#​1 #​12 GH​-3/);
  assert.equal(out.startsWith("#"), false);
  assert.equal(sanitizeText("Fast! ORM_tipado *bom*"), "Fast! ORM_tipado *bom*");
  assert.equal(sanitizeText("x".repeat(500)).length, 300);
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

test("extractIssueLink reconhece links escritos a mao", () => {
  const body = (link) => `### Link principal\n\n${link}\n\n### O que é\n\nhttps://github.com/outro/repo`;
  for (const link of ["github.com/acme/tool", "<https://github.com/acme/tool>", "[repo](https://github.com/acme/tool)", "veja https://www.github.com/Acme/Tool/issues"]) {
    assert.equal(extractIssueLink(body(link))?.key, "acme/tool", link);
  }
  assert.equal(extractIssueLink(body("https://npmjs.com/package/x")), null);
  for (const fake of ["https://gist.github.com/user/abc123", "https://evil.example/github.com/acme/tool", "notgithub.com/acme/tool"]) {
    assert.equal(extractIssueLink(body(fake)), null, fake);
  }
  assert.equal(extractIssueLink("sem secao"), null);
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
  const gh = fakeGitHub({ issues: [closed, pr] });
  const pub = createDevpediaPublisher({ config, fetchFn: gh.fetchFn, logger: silent });

  const exists = await pub.publish({ repoUrl: "https://github.com/old/thing" });
  assert.equal(exists.status, "exists");
  assert.equal(exists.number, 7);

  const [a, b] = await Promise.all([pub.publish({ repoUrl: "acme/tool" }), pub.publish({ repoUrl: "https://github.com/ACME/tool" })]);
  assert.equal(a.status, "created");
  assert.equal(b, a);
  assert.equal(gh.posts().length, 1);
  assert.equal(gh.posts()[0].url, DEVPEDIA_ISSUES);
  assert.equal(gh.posts()[0].headers.Authorization, "Bearer ghp_test");
  assert.deepEqual(gh.posts()[0].body.labels, ["ferramenta"]);
  assert.match(gh.calls.find((c) => c.url.startsWith(DEVPEDIA_ISSUES)).url, /state=all&labels=ferramenta/);

  const callsBefore = gh.calls.length;
  const again = await pub.publish({ repoUrl: "acme/tool" });
  assert.equal(again.status, "exists");
  assert.equal(gh.calls.length, callsBefore, "cache evita novas chamadas");

  assert.equal((await pub.publish({ repoUrl: "https://gitlab.com/a/b" })).status, "invalid");
  assert.equal((await pub.publish({ repoUrl: "pr/only" })).status, "created");
});

test("publisher confere existencia, segue renomeacao e usa descricao da API", async () => {
  const existingNew = { number: 9, html_url: "https://github.com/ApenasGabs/devpedia/issues/9", body: "### Link principal\n\nhttps://github.com/acme/new-name" };
  const gh = fakeGitHub({ issues: [existingNew], missing: ["e/ou"], renames: { "acme/old-name": "acme/new-name" }, privateRepos: ["acme/secret"] });
  const pub = createDevpediaPublisher({ config, fetchFn: gh.fetchFn, logger: silent });

  assert.equal((await pub.publish({ repoUrl: "e/ou" })).status, "not_found");
  assert.equal((await pub.publish({ repoUrl: "acme/secret" })).status, "not_found");
  const renamed = await pub.publish({ repoUrl: "acme/old-name" });
  assert.deepEqual([renamed.status, renamed.number, renamed.name], ["exists", 9, "new-name"]);
  assert.equal(gh.posts().length, 0);

  const created = await pub.publish({ repoUrl: "acme/fresh" });
  assert.equal(created.status, "created");
  assert.match(gh.posts()[0].body.body, /### O que é\n\nAPI: acme\/fresh/);
});

test("publisher: nome antigo e novo do mesmo repo ao mesmo tempo criam uma unica issue", async () => {
  const gh = fakeGitHub({ renames: { "acme/old-name": "acme/new-name" } });
  const pub = createDevpediaPublisher({ config, fetchFn: gh.fetchFn, logger: silent });
  const [viaOld, viaNew] = await Promise.all([pub.publish({ repoUrl: "acme/old-name" }), pub.publish({ repoUrl: "acme/new-name" })]);
  assert.equal(gh.posts().length, 1);
  assert.equal(viaOld.number, viaNew.number);
  assert.equal(viaOld.name, "new-name");
  assert.equal((await pub.publish({ repoUrl: "acme/old-name" })).status, "exists");
});

test("publisher: falha do GitHub sem lancar e sem detalhe para o grupo", async () => {
  const warns = [];
  const pub = createDevpediaPublisher({
    config,
    fetchFn: async () => new Response('{"message":"Resource not accessible by personal access token"}', { status: 403 }),
    logger: { log: () => {}, warn: (m) => warns.push(m) },
  });
  const r = await pub.publish({ repoUrl: "a/b" });
  assert.equal(r.status, "failed");
  assert.equal(r.error, "GitHub HTTP 403");
  assert.match(warns[0], /Resource not accessible/);
  assert.equal(warns[0].includes("ghp_test"), false);
});

test("publisher avisa quando o dedupe atinge o limite de paginas", async () => {
  const warns = [];
  const filler = Array.from({ length: 100 }, (_, i) => ({ number: i, body: `### Link principal\n\nhttps://github.com/filler/r${i}` }));
  const gh = fakeGitHub({ listPage: () => filler });
  const pub = createDevpediaPublisher({ config, fetchFn: gh.fetchFn, logger: { log: () => {}, warn: (m) => warns.push(m) } });
  assert.equal((await pub.publish({ repoUrl: "acme/tool" })).status, "created");
  assert.equal(gh.calls.filter((c) => c.method === "GET" && c.url.startsWith(DEVPEDIA_ISSUES)).length, 10);
  assert.match(warns[0], /Dedupe parou em 1000 issues/);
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
  assert.match(gh.issues.find((i) => i.title === "yellow").body, /### O que é\n\nDesc/);

  assert.deepEqual(await publishFromEvaluation({ ...payload, status: "failed" }, pub), { published: [], skipped: [] });
  assert.deepEqual(await publishFromEvaluation(payload, createDevpediaPublisher({ config: { ...config, enabled: false } })), { published: [], skipped: [] });
  assert.deepEqual((await publishFromEvaluation(payload, pub, [])).published, []);
});

test("buildPublishReply resume cada resultado", () => {
  const text = buildPublishReply({
    published: [
      { status: "created", name: "a", url: "u1" },
      { status: "exists", name: "b", url: "u2" },
      { status: "failed", name: "c", error: "GitHub HTTP 502" },
      { status: "invalid", input: "lixo" },
      { status: "not_found", name: "ou", input: "https://github.com/e/ou" },
      { status: "disabled" },
    ],
    skipped: [{ name: "r", url: "https://github.com/x/r", level: "red" }],
  });
  assert.match(text, /\*a\* foi para o devpedia \(aguarda moderação\): u1/);
  assert.match(text, /\*b\* já está no devpedia: u2/);
  assert.match(text, /Não consegui enviar \*c\*.*GitHub HTTP 502/);
  assert.match(text, /Link inválido para o devpedia \(só repositórios do GitHub\): lixo/);
  assert.match(text, /Não achei o repositório público https:\/\/github\.com\/e\/ou/);
  assert.match(text, /!publicar https:\/\/github\.com\/x\/r/);
  assert.equal(text.split("\n").length, 6);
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
  assert.match(replies.at(-1), /Link inválido para o devpedia \(só repositórios do GitHub\): lixo/);
  assert.match(replies[0], /não está ativada/);
  assert.match(replies[1], /Uso: !publicar.*só GitHub/);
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
  let jobSeq = 0;
  // Cada job real tem um UUID proprio; sem isso as chamadas seriam tratadas como reentregas (dedupe).
  const post = (payload, signWith = SECRET) => {
    const body = JSON.stringify({ id: `job-${++jobSeq}`, ...payload });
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

test("normalizeGithubLogin, parseGithubCommand e inferDevpediaMetadata", () => {
  assert.equal(normalizeGithubLogin("@ApenasGabs"), "ApenasGabs");
  assert.equal(normalizeGithubLogin("https://github.com/octo-cat/"), "octo-cat");
  assert.equal(normalizeGithubLogin("../evil--user"), null);
  assert.equal(normalizeGithubLogin("settings"), null);

  assert.deepEqual(parseGithubCommand("!github"), { action: "show" });
  assert.deepEqual(parseGithubCommand("!github @octo-cat"), { action: "set", login: "octo-cat" });
  assert.deepEqual(parseGithubCommand("!github limpar"), { action: "clear" });
  assert.equal(parseGithubCommand("!github a--b")?.action, "invalid");

  const meta = inferDevpediaMetadata({
    name: "my-mcp-server",
    description: "Self-hosted MCP server for AI agents running locally with Docker",
    topics: ["mcp", "docker"],
    license: "MIT",
  });
  assert.equal(meta.category, "MCP & Servidores de Agentes");
  assert.ok(meta.tags.includes("open-source"));
  assert.ok(meta.tags.includes("self-hosted"));
  assert.ok(meta.tags.includes("docker"));
  assert.ok(meta.tags.includes("mcp-server"));

  const issue = buildDevpediaIssue({
    repo: normalizeGithubRepo("acme/my-mcp-server"),
    description: "Servidor MCP",
    verdictLevel: "green",
    suggestedBy: "@ApenasGabs",
    category: meta.category,
    tags: meta.tags,
  });
  assert.match(issue.body, /### Categoria principal\n\nMCP & Servidores de Agentes/);
  assert.match(issue.body, /- \[x\] open-source/);
  assert.match(issue.body, /### Sugerido por\n\n@ApenasGabs/);
});

test("createDevpediaPublisher autentica via GitHub App (JWT RS256 + installation token com cache)", async () => {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });

  const calls = [];
  const fetchFn = async (url, init = {}) => {
    calls.push({ url, method: init.method || "GET", auth: init.headers?.Authorization || "" });
    if (url.endsWith("/repos/ApenasGabs/devpedia/installation")) return json({ id: 999 });
    if (url.endsWith("/app/installations/999/access_tokens")) {
      return json({ token: "ghs_app_token", expires_at: new Date(Date.now() + 3600_000).toISOString() });
    }
    if (url === "https://api.github.com/repos/acme/tool") {
      return json({
        html_url: "https://github.com/acme/tool",
        description: "Self-hosted Docker tool",
        topics: ["docker"],
        license: { spdx_id: "MIT" },
        private: false,
      });
    }
    if (url.startsWith(DEVPEDIA_ISSUES) && (init.method || "GET") === "GET") return json([]);
    if (url === DEVPEDIA_ISSUES && init.method === "POST") {
      const payload = JSON.parse(init.body);
      assert.match(payload.body, /### Sugerido por\n\n@ApenasGabs/);
      assert.match(payload.body, /- \[x\] open-source/);
      return json({ number: 77, html_url: "https://github.com/ApenasGabs/devpedia/issues/77" }, 201);
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const pub = createDevpediaPublisher({
    config: { enabled: true, appId: "12345", appPrivateKey: privateKey, repo: "ApenasGabs/devpedia" },
    fetchFn,
    logger: silent,
  });
  assert.equal(pub.authMode, "github_app");
  const res = await pub.publish({ repoUrl: "acme/tool", suggestedBy: "ApenasGabs" });
  assert.equal(res.status, "created");
  assert.equal(res.number, 77);
  // Installation token foi usado nas chamadas de repo/issues e cacheado (apenas 1 exchange)
  assert.equal(calls.filter((c) => c.url.includes("/access_tokens")).length, 1);
  assert.ok(calls.filter((c) => c.url.includes("/repos/acme/tool")).every((c) => c.auth === "Bearer ghs_app_token"));
});

test("createPublishPromptFlow pergunta com mencao, pede @github so na 1a vez e salva para as proximas", async () => {
  const publishedCalls = [];
  const publisher = {
    enabled: true,
    publish: async (args) => {
      publishedCalls.push(args);
      return { status: "created", name: "cheip-os", number: 15, url: "https://github.com/ApenasGabs/devpedia/issues/15" };
    },
  };
  const userStore = createGithubUserStore();
  const flow = createPublishPromptFlow({ publisher, userStore });
  const USER = "5511999990000@s.whatsapp.net";
  const payload = {
    status: "done",
    result: {
      source: { kind: "instagram", url: "https://www.instagram.com/reel/abc/" },
      tools: [{ repo: { url: "https://github.com/acme/cheip-os", description: "OS for old phones" }, verdict: { level: "yellow" } }],
    },
  };

  // 1) Avaliacao concluida: pergunta mencionando o autor sem publicar ainda
  const offer1 = flow.offerFromEvaluation(payload, { chatId: GROUP, requesterJid: USER });
  assert.ok(offer1);
  assert.deepEqual(offer1.mentions, [USER]);
  assert.match(offer1.text, /@5511999990000/);
  assert.equal(publishedCalls.length, 0);

  // 2) Participante responde "sim" pela 1a vez -> bot pede @usuario-do-github
  const replies = [];
  const reply = async (text, opts) => replies.push({ text, opts });
  const r1 = await handleSommelierMessage({
    chatId: GROUP,
    messageId: "M1",
    authorId: USER,
    text: "sim",
    reply,
    config: sommelierConfig,
    limiter: () => true,
    publisher,
    publishFlow: flow,
  });
  assert.equal(r1.reason, "asked_github");
  assert.equal(publishedCalls.length, 0);
  assert.match(replies.at(-1).text, /@usuario-do-github/);

  // 3) Participante informa "@ApenasGabs" -> salva e publica com suggestedBy
  const r2 = await handleSommelierMessage({
    chatId: GROUP,
    messageId: "M2",
    authorId: USER,
    text: "@ApenasGabs",
    reply,
    config: sommelierConfig,
    limiter: () => true,
    publisher,
    publishFlow: flow,
  });
  assert.equal(r2.reason, "published_after_github");
  assert.equal(publishedCalls.length, 1);
  assert.equal(publishedCalls[0].suggestedBy, "ApenasGabs");
  assert.equal(userStore.get(USER), "ApenasGabs");

  // 4) Segunda vez: oferta ja menciona "@ApenasGabs" e ao dizer "sim" publica direto sem perguntar de novo
  const offer2 = flow.offerFromEvaluation(payload, { chatId: GROUP, requesterJid: USER });
  assert.match(offer2.text, /@ApenasGabs/);
  const r3 = await handleSommelierMessage({
    chatId: GROUP,
    messageId: "M3",
    authorId: USER,
    text: "sim",
    reply,
    config: sommelierConfig,
    limiter: () => true,
    publisher,
    publishFlow: flow,
  });
  assert.equal(r3.reason, "published_with_saved_github");
  assert.equal(publishedCalls.length, 2);
  assert.equal(publishedCalls[1].suggestedBy, "ApenasGabs");

  // 5) Comando !github atualiza o login salvo
  const r4 = await handleSommelierMessage({
    chatId: GROUP,
    messageId: "M4",
    authorId: USER,
    text: "!github @novo-dev",
    reply,
    config: sommelierConfig,
    limiter: () => true,
    publisher,
    publishFlow: flow,
  });
  assert.equal(r4.reason, "github_saved");
  assert.equal(userStore.get(USER), "novo-dev");
});

test("awaiting_github ignora conversa comum/telefone, extrai @usuario de frases e persiste em SQLite real", async () => {
  const db = new Database(":memory:");
  setupDatabase(db);
  const userStore = createGithubUserStore(db);
  const published = [];
  const publisher = {
    enabled: true,
    publish: async (args) => {
      published.push(args);
      return { status: "created", name: "cheip-os", number: 16, url: "https://github.com/ApenasGabs/devpedia/issues/16" };
    },
  };
  const flow = createPublishPromptFlow({ publisher, userStore });
  const USER = "5511988887777@s.whatsapp.net";
  const payload = {
    status: "done",
    result: { tools: [{ repo: { url: "https://github.com/acme/cheip-os" }, verdict: { level: "green" } }] },
  };
  const replies = [];
  const reply = async (text, opts) => replies.push({ text, opts });

  flow.offerFromEvaluation(payload, { chatId: GROUP, requesterJid: USER });
  await flow.handleMessage({ chatId: GROUP, authorId: USER, text: "sim", reply });

  // Frase comum, telefone e link de repositorio (dono/repo) nao devem salvar lixo nem publicar
  const ignored1 = await flow.handleMessage({ chatId: GROUP, authorId: USER, text: "opa ja mando aqui", reply });
  assert.equal(ignored1.handled, false);
  const ignored2 = await flow.handleMessage({ chatId: GROUP, authorId: USER, text: "5511988887777", reply });
  assert.equal(ignored2.handled, false);
  const ignored3 = await flow.handleMessage({ chatId: GROUP, authorId: USER, text: "https://github.com/vercel/next.js", reply });
  assert.equal(ignored3.handled, false);
  assert.equal(userStore.get(USER), null);
  assert.equal(published.length, 0);

  // Frase contendo @usuario explicito extrai corretamente e persiste no SQLite
  const ok = await flow.handleMessage({ chatId: GROUP, authorId: USER, text: "meu github e @dev-gabs", reply });
  assert.equal(ok.reason, "published_after_github");
  assert.equal(userStore.get(USER), "dev-gabs");
  assert.equal(published[0].suggestedBy, "dev-gabs");

  // Remove do SQLite
  userStore.remove(USER);
  assert.equal(userStore.get(USER), null);
  db.close();
});

test("createDevpediaPublisher nao vaza caminho interno da chave privada e faz coalescing de token", async () => {
  const pubBroken = createDevpediaPublisher({
    config: { enabled: true, appId: "123", appPrivateKeyPath: "/segredo/inexistente/key.pem", repo: "ApenasGabs/devpedia" },
    logger: silent,
  });
  const failRes = await pubBroken.publish({ repoUrl: "acme/tool" });
  assert.equal(failRes.status, "failed");
  assert.equal(failRes.error, "GitHub App auth error");
  assert.doesNotMatch(failRes.error, /\/segredo\//);

  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  let tokenExchanges = 0;
  const fetchFn = async (url, init = {}) => {
    if (url.endsWith("/installation")) {
      await new Promise((r) => setTimeout(r, 15));
      return json({ id: 55 });
    }
    if (url.endsWith("/access_tokens")) {
      tokenExchanges += 1;
      return json({ token: "ghs_shared", expires_at: "invalid-date" });
    }
    if (url.startsWith("https://api.github.com/repos/acme/")) {
      const name = url.split("/").pop();
      return json({ html_url: `https://github.com/acme/${name}`, description: "Tool", private: false });
    }
    if (url.startsWith(DEVPEDIA_ISSUES) && (init.method || "GET") === "GET") return json([]);
    if (url === DEVPEDIA_ISSUES && init.method === "POST") return json({ number: 80, html_url: "https://github.com/ApenasGabs/devpedia/issues/80" }, 201);
    throw new Error(`Unexpected URL: ${url}`);
  };
  const pub = createDevpediaPublisher({
    config: { enabled: true, appId: "123", appPrivateKey: privateKey, repo: "ApenasGabs/devpedia" },
    fetchFn,
    logger: silent,
  });
  const [a, b] = await Promise.all([pub.publish({ repoUrl: "acme/tool-a" }), pub.publish({ repoUrl: "acme/tool-b" })]);
  assert.equal(a.status, "created");
  assert.equal(b.status, "created");
  assert.equal(tokenExchanges, 1);
});
