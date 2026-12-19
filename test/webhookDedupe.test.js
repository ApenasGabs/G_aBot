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
  let online = true;
  const srv = await startHealthAndAdminServer({
    port: 0,
    host: "127.0.0.1",
    sommelierConfig,
    sendSommelierResult: async (chatId, text) => {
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
    await new Promise((resolve) => setTimeout(resolve, 50));
    const retry = post(job);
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

    // Payload forjado com o mesmo id e um job novo nao interferem.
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
