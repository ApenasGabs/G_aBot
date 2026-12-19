import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { startHealthAndAdminServer } from "../src/services/healthServer.js";
import {
  buildResultText,
  createRateLimiter,
  createTicket,
  extractSommelierLinks,
  handleSommelierMessage,
  isSommelierGroup,
  verifySommelierSignature,
  verifyTicket,
} from "../src/services/sommelier.js";

const GROUP = "120363000000000001@g.us";
const SECRET = "whsec";
const baseConfig = {
  enabled: true,
  apiUrl: "http://sommelier:8790",
  apiToken: "tok",
  webhookSecret: SECRET,
  callbackUrl: "http://gabot:3091/api/sommelier/result",
  groupId: "",
  groupName: "Sommelier de ferramentas",
  rateLimitMax: 5,
  rateLimitWindowMs: 600000,
};

test("isSommelierGroup: por nome (sem acento/caixa) e por id", () => {
  assert.equal(isSommelierGroup({ chatId: GROUP, groupName: "sommelier DE ferramentas" }, baseConfig), true);
  assert.equal(isSommelierGroup({ chatId: GROUP, groupName: "Ofertas" }, baseConfig), false);
  assert.equal(isSommelierGroup({ chatId: "5511999999999@s.whatsapp.net", groupName: "Sommelier de ferramentas" }, baseConfig), false);
  const byId = { ...baseConfig, groupId: GROUP };
  assert.equal(isSommelierGroup({ chatId: GROUP, groupName: "qualquer" }, byId), true);
  assert.equal(isSommelierGroup({ chatId: "999@g.us", groupName: "Sommelier de ferramentas" }, byId), false);
  assert.equal(isSommelierGroup({ chatId: GROUP, groupName: "Sommelier de ferramentas" }, { ...baseConfig, enabled: false }), false);
});

test("extractSommelierLinks: suportados, sem duplicatas, maximo 3", () => {
  const text = `olha https://www.instagram.com/reel/AbCdE123/?igsh=x e https://github.com/acme/tool).
    https://github.com/acme/tool https://example.com/x https://www.npmjs.com/package/zod https://pypi.org/project/httpx/`;
  assert.deepEqual(extractSommelierLinks(text), [
    "https://www.instagram.com/reel/AbCdE123/?igsh=x",
    "https://github.com/acme/tool",
    "https://www.npmjs.com/package/zod",
  ]);
  assert.deepEqual(extractSommelierLinks("bom dia grupo"), []);
});

test("createRateLimiter respeita a janela por pessoa", () => {
  let now = 0;
  const allow = createRateLimiter({ max: 2, windowMs: 1000, now: () => now });
  assert.equal(allow("a"), true);
  assert.equal(allow("a"), true);
  assert.equal(allow("a"), false);
  assert.equal(allow("b", 2), true);
  now = 1001;
  assert.equal(allow("a"), true);
});

test("ticket e assinatura", () => {
  const ticket = createTicket(GROUP, "MSG1", SECRET);
  assert.equal(verifyTicket(GROUP, "MSG1", ticket, SECRET), true);
  assert.equal(verifyTicket("outro@g.us", "MSG1", ticket, SECRET), false);
  assert.equal(verifyTicket(GROUP, "MSG1", ticket, ""), false);
  const sig = `sha256=${createHmac("sha256", SECRET).update("{}").digest("hex")}`;
  assert.equal(verifySommelierSignature("{}", sig, SECRET), true);
  assert.equal(verifySommelierSignature("{ }", sig, SECRET), false);
});

test("handleSommelierMessage envia para a API e confirma no grupo", async () => {
  const replies = [];
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ id: "x", status: "queued" }), { status: 202 });
  };
  const result = await handleSommelierMessage({
    chatId: GROUP,
    messageId: "MSG1",
    authorId: "5511@s.whatsapp.net",
    text: "https://github.com/acme/tool",
    reply: async (t) => replies.push(t),
    config: baseConfig,
    limiter: () => true,
    fetchFn,
  });
  assert.equal(result.reason, "requested");
  assert.equal(calls[0].url, "http://sommelier:8790/evaluations");
  assert.equal(calls[0].init.headers.Authorization, "Bearer tok");
  assert.equal(calls[0].body.callbackUrl, baseConfig.callbackUrl);
  assert.equal(calls[0].body.metadata.ticket, createTicket(GROUP, "MSG1", SECRET));
  assert.match(replies[0], /Avaliando/);
});

test("handleSommelierMessage: sem link ignora; limite e erro respondem", async () => {
  const replies = [];
  const common = { chatId: GROUP, messageId: "M", authorId: "a", reply: async (t) => replies.push(t), config: baseConfig };
  assert.equal((await handleSommelierMessage({ ...common, text: "oi", limiter: () => true })).handled, false);
  assert.equal((await handleSommelierMessage({ ...common, text: "https://github.com/a/b", limiter: () => false })).reason, "rate_limited");
  const failing = async () => new Response("down", { status: 503 });
  assert.equal((await handleSommelierMessage({ ...common, text: "https://github.com/a/b", limiter: () => true, fetchFn: failing })).reason, "failed");
  assert.equal(replies.length, 2);
  assert.match(replies[1], /Nao consegui enviar/);
});

test("buildResultText usa o texto pronto ou explica a falha", () => {
  assert.equal(buildResultText({ status: "done", text: "🍷 ok" }), "🍷 ok");
  assert.match(buildResultText({ status: "failed", url: "u", error: "boom" }), /Nao consegui avaliar u: boom/);
});

test("rota /api/sommelier/result valida assinatura, destino e entrega", async () => {
  const sent = [];
  let online = true;
  const srv = await startHealthAndAdminServer({
    port: 0,
    host: "127.0.0.1",
    sommelierConfig: { ...baseConfig, groupId: GROUP },
    sendSommelierResult: async (chatId, text, quoted) => {
      if (!online) return { ok: false, error: "offline" };
      sent.push({ chatId, text, quoted });
      return { ok: true };
    },
  });
  let jobSeq = 0;
  // Cada job real tem um UUID proprio; sem isso as chamadas seriam tratadas como reentregas (dedupe).
  const post = (payload, { signWith = SECRET, raw } = {}) => {
    const body = raw ?? JSON.stringify({ id: `job-${++jobSeq}`, ...payload });
    const signature = `sha256=${createHmac("sha256", signWith).update(body).digest("hex")}`;
    return fetch(`http://127.0.0.1:${srv.port}/api/sommelier/result`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Sommelier-Signature": signature },
      body,
    });
  };
  const meta = { chatId: GROUP, messageId: "MSG1", requester: "5511@s.whatsapp.net", quotedText: "link", ticket: createTicket(GROUP, "MSG1", SECRET) };
  try {
    assert.equal((await post({ status: "done", text: "🍷 veredito", metadata: meta })).status, 200);
    assert.deepEqual(sent[0], { chatId: GROUP, text: "🍷 veredito", quoted: { messageId: "MSG1", participant: "5511@s.whatsapp.net", text: "link" } });

    assert.equal((await post({ status: "done", text: "x", metadata: meta }, { signWith: "wrong" })).status, 401);
    assert.equal((await post({ status: "done", text: "x", metadata: { ...meta, ticket: "forjado" } })).status, 403);
    const other = "999@g.us";
    assert.equal((await post({ status: "done", text: "x", metadata: { ...meta, chatId: other, ticket: createTicket(other, "MSG1", SECRET) } })).status, 403);

    online = false;
    assert.equal((await post({ status: "done", text: "x", metadata: meta })).status, 503);
    assert.equal(sent.length, 1);
  } finally {
    await srv.close();
  }
});
