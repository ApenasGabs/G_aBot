import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { startHealthAndAdminServer } from "../src/services/healthServer.js";
import { createDeliveryDeduper, createTicket, deliveryKey } from "../src/services/sommelier.js";

const GROUP = "120363000000000001@g.us";
const SECRET = "whsec";
const sommelierConfig = { enabled: true, webhookSecret: SECRET, groupId: GROUP };
const meta = { chatId: GROUP, messageId: "MSG1", requester: "5511@s.whatsapp.net", quotedText: "link", ticket: createTicket(GROUP, "MSG1", SECRET) };

const deferred = () => {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

test("deliveryKey usa o id do job ou chatId|messageId|url", () => {
  assert.equal(deliveryKey({ id: " abc " }, GROUP, "M"), "job:abc");
  assert.equal(deliveryKey({ id: "x".repeat(300) }, GROUP, "M").length, 4 + 100);
  assert.equal(deliveryKey({ url: "https://github.com/a/b" }, GROUP, "M"), `msg:${GROUP}|M|https://github.com/a/b`);
  assert.equal(deliveryKey({ id: 42 }, GROUP, "M"), `msg:${GROUP}|M|`);
});

test("deduper: memoriza sucesso, esquece falha e compartilha a entrega em andamento", async () => {
  const dedupe = createDeliveryDeduper();
  let calls = 0;

  const failed = await dedupe.run("k", async () => {
    calls++;
    return { ok: false, status: 503 };
  });
  assert.deepEqual(failed, { duplicate: false, result: { ok: false, status: 503 } });

  const gate = deferred();
  const slow = async () => {
    calls++;
    await gate.promise;
    return { ok: true, status: 200 };
  };
  const first = dedupe.run("k", slow);
  const second = dedupe.run("k", slow);
  gate.resolve();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(calls, 2, "falha anterior nao memorizada; a reentrega simultanea nao chama fn");
  assert.deepEqual([a.duplicate, b.duplicate], [false, true]);
  assert.deepEqual(b.result, a.result);

  const third = await dedupe.run("k", slow);
  assert.deepEqual(third, { duplicate: true, result: { ok: true, status: 200 } });
  assert.equal(calls, 2);
});

test("deduper: fn que lanca limpa o estado e propaga o erro", async () => {
  const dedupe = createDeliveryDeduper();
  await assert.rejects(dedupe.run("k", async () => {
    throw new Error("boom");
  }), /boom/);
  const ok = await dedupe.run("k", async () => ({ ok: true }));
  assert.equal(ok.duplicate, false);
});

test("deduper: TTL e teto de memoria", async () => {
  let clock = 0;
  const dedupe = createDeliveryDeduper({ ttlMs: 1000, max: 2, now: () => clock });
  const ok = async () => ({ ok: true });
  await dedupe.run("a", ok);
  assert.equal((await dedupe.run("a", ok)).duplicate, true);
  clock = 1001;
  assert.equal((await dedupe.run("a", ok)).duplicate, false, "expirou");

  await dedupe.run("b", ok);
  await dedupe.run("c", ok);
  assert.equal(dedupe.size(), 2);
  await dedupe.run("d", ok); // teto 2: descarta os mais antigos
  assert.equal(dedupe.size(), 2);
  assert.equal((await dedupe.run("d", ok)).duplicate, true, "o mais novo continua memorizado");
  await dedupe.run("e", ok);
  assert.equal(dedupe.size(), 2);
  assert.equal((await dedupe.run("a", ok)).duplicate, false, "o mais antigo foi descartado");
});

test("rota: reentrega do mesmo job durante envio lento gera uma unica mensagem e um unico pos-processamento", async () => {
  const sent = [];
  const hooks = [];
  let gate = deferred();
  const sendStarted = deferred();
  let online = true;
  const srv = await startHealthAndAdminServer({
    port: 0,
    host: "127.0.0.1",
    sommelierConfig,
    sendSommelierResult: async (chatId, text) => {
      sendStarted.resolve();
      await gate.promise;
      if (!online) return { ok: false, error: "offline" };
      sent.push({ chatId, text });
      return { ok: true };
    },
    onSommelierResult: async (payload) => {
      hooks.push(payload.id);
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
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  try {
    // 1ª entrega fica presa no envio; a reentrega (retry do sommelier) chega antes de terminar.
    const job = { id: "job-A", status: "done", text: "🍷 veredito", metadata: meta };
    const first = post(job);
    await sendStarted.promise; // a 1a entrega esta de fato presa no envio
    const retry = post(job);
    // Nao ha como observar a reentrega entrar no deduper; uma folga curta garante que ela chegou antes de liberar.
    await new Promise((resolve) => setTimeout(resolve, 50));
    gate.resolve();
    const [r1, r2] = await Promise.all([first, retry]);
    assert.deepEqual([r1.status, r2.status], [200, 200]);
    assert.deepEqual(await r1.json(), { ok: true, delivered: true });
    assert.deepEqual(await r2.json(), { ok: true, delivered: true, duplicate: true });

    // 3ª tentativa depois do sucesso: tambem duplicada.
    assert.equal((await post(job)).status, 200);
    await tick();
    assert.equal(sent.length, 1);
    assert.deepEqual(hooks, ["job-A"]);

    // Assinatura invalida para um job ainda nao entregue (job-B) nao o marca como entregue.
    assert.equal((await post({ id: "job-B", status: "done", text: "x", metadata: meta }, "wrong")).status, 401);
    // Falha nao e memorizada: a proxima tentativa entrega.
    online = false;
    gate = deferred();
    gate.resolve();
    assert.equal((await post({ id: "job-B", status: "done", text: "B", metadata: meta })).status, 503);
    online = true;
    const ok = await post({ id: "job-B", status: "done", text: "B", metadata: meta });
    assert.deepEqual(await ok.json(), { ok: true, delivered: true });
    await tick();
    assert.equal(sent.length, 2);
    assert.deepEqual(hooks, ["job-A", "job-B"]);
  } finally {
    await srv.close();
  }
});

test("deduper: entregas concorrentes terminando juntas respeitam o teto", async () => {
  const dedupe = createDeliveryDeduper({ max: 2 });
  const gate = deferred();
  const slow = async () => {
    await gate.promise;
    return { ok: true };
  };
  const runs = ["a", "b", "c", "d"].map((key) => dedupe.run(key, slow));
  gate.resolve();
  await Promise.all(runs);
  assert.equal(dedupe.size(), 2);
});

/** Servidor de teste + helper que assina o payload. */
const startServer = async (options) => {
  const srv = await startHealthAndAdminServer({ port: 0, host: "127.0.0.1", sommelierConfig, ...options });
  // `signal` do cliente: se a requisicao ficar pendurada, o abort fecha o socket e o srv.close() consegue terminar.
  const post = (payload, { signWith = SECRET, signal = AbortSignal.timeout(2000) } = {}) => {
    const body = JSON.stringify(payload);
    return fetch(`http://127.0.0.1:${srv.port}/api/sommelier/result`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Sommelier-Signature": `sha256=${createHmac("sha256", signWith).update(body).digest("hex")}` },
      body,
      signal,
    });
  };
  return { srv, post };
};

// timeout do teste: se o Promise.race regredir, falha rapido em vez de travar o CI.
test("rota: envio travado estoura o timeout (503 sem memorizar) e a proxima tentativa entrega", { timeout: 5000 }, async () => {
  const sent = [];
  let hang = true;
  const { srv, post } = await startServer({
    sommelierSendTimeoutMs: 30,
    sendSommelierResult: async (chatId, text) => {
      if (hang) return new Promise(() => {}); // nunca resolve
      sent.push(text);
      return { ok: true };
    },
  });
  try {
    const job = { id: "job-T", status: "done", text: "🍷", metadata: meta };
    const timedOut = await post(job);
    assert.equal(timedOut.status, 503);
    assert.match((await timedOut.json()).error, /Timeout/);
    hang = false;
    const ok = await post(job);
    assert.deepEqual(await ok.json(), { ok: true, delivered: true });
    assert.deepEqual(sent, ["🍷"]);
  } finally {
    await srv.close();
  }
});

test("rota: sem id deduplica por chatId|messageId|url", async () => {
  const sent = [];
  const { srv, post } = await startServer({
    sendSommelierResult: async (chatId, text) => {
      sent.push(text);
      return { ok: true };
    },
  });
  try {
    const base = { status: "done", text: "A", url: "https://github.com/a/b", metadata: meta };
    assert.deepEqual(await (await post(base)).json(), { ok: true, delivered: true });
    assert.deepEqual(await (await post(base)).json(), { ok: true, delivered: true, duplicate: true });
    assert.deepEqual(await (await post({ ...base, text: "C", url: "https://github.com/c/d" })).json(), { ok: true, delivered: true });
    assert.deepEqual(sent, ["A", "C"]);
  } finally {
    await srv.close();
  }
});

test("rota: ticket invalido com o mesmo id nao bloqueia a entrega legitima", async () => {
  const sent = [];
  const { srv, post } = await startServer({
    sendSommelierResult: async (chatId, text) => {
      sent.push(text);
      return { ok: true };
    },
  });
  try {
    const forged = await post({ id: "job-C", status: "done", text: "forjado", metadata: { ...meta, ticket: "forjado" } });
    assert.equal(forged.status, 403);
    const legit = await post({ id: "job-C", status: "done", text: "legitimo", metadata: meta });
    assert.deepEqual(await legit.json(), { ok: true, delivered: true });
    assert.deepEqual(sent, ["legitimo"]);
  } finally {
    await srv.close();
  }
});

test("deduper: reentrega com o mapa cheio continua duplicada", async () => {
  const dedupe = createDeliveryDeduper({ max: 2 });
  let calls = 0;
  const ok = async () => {
    calls++;
    return { ok: true };
  };
  await dedupe.run("x", ok);
  await dedupe.run("y", ok);
  assert.equal((await dedupe.run("x", ok)).duplicate, true);
  assert.equal(calls, 2);
});
