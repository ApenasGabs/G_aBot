import assert from "node:assert/strict";
import test from "node:test";
import { buildQrPage, startHealthAndAdminServer } from "../src/services/healthServer.js";
import { clearPendingQr, getPendingQr, setPendingQr } from "../src/services/qrState.js";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

test("qrState registra e limpa o QR pendente", () => {
  clearPendingQr();
  assert.deepEqual(getPendingQr(), { qr: null, updatedAt: null });

  setPendingQr("");
  assert.equal(getPendingQr().qr, null);

  setPendingQr("2@abc,def,ghi");
  const state = getPendingQr();
  assert.equal(state.qr, "2@abc,def,ghi");
  assert.ok(state.updatedAt);

  clearPendingQr();
  assert.equal(getPendingQr().qr, null);
});

test("buildQrPage renderiza estados conectado, aguardando e com QR (escapando token)", () => {
  const connected = buildQrPage({ qr: "x", updatedAt: null }, { connected: true }, "");
  assert.match(connected, /WhatsApp conectado/);
  assert.doesNotMatch(connected, /<img/);

  const waiting = buildQrPage({ qr: null, updatedAt: null }, { connected: false }, "");
  assert.match(waiting, /Aguardando QR Code/);

  const withQr = buildQrPage(
    { qr: "2@abc", updatedAt: "2026-11-30T10:00:00.000Z" },
    { connected: false },
    'a"b<c',
  );
  assert.match(withQr, /<img src="\/qr\.png\?token=a%22b%3Cc&amp;v=/);
  assert.match(withQr, /http-equiv="refresh"/);
  assert.match(withQr, /max-width:100%;height:auto;box-sizing:border-box/);
});

test("GET /qr e /qr.png exigem GABOT_QR_TOKEN quando configurado, servem HTML e PNG e retornam 404 sem QR", async () => {
  let qrState = { qr: null, updatedAt: null };
  const srv = await startHealthAndAdminServer({
    port: 0,
    host: "127.0.0.1",
    qrSecret: "qr_secret",
    getWhatsappState: () => ({ connected: false, loggedOut: false }),
    getQrState: () => qrState,
  });
  const baseUrl = `http://127.0.0.1:${srv.port}`;

  try {
    const unauth = await fetch(`${baseUrl}/qr`);
    assert.equal(unauth.status, 401);

    const wrong = await fetch(`${baseUrl}/qr.png?token=errado`);
    assert.equal(wrong.status, 401);

    const noQr = await fetch(`${baseUrl}/qr.png?token=qr_secret`);
    assert.equal(noQr.status, 404);

    qrState = { qr: "2@abc,def,ghi,jkl", updatedAt: "2026-11-30T10:00:00.000Z" };

    const page = await fetch(`${baseUrl}/qr?token=qr_secret`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-type"), /text\/html/);
    assert.match(await page.text(), /\/qr\.png\?token=qr_secret/);

    const png = await fetch(`${baseUrl}/qr.png`, {
      headers: { Authorization: "Bearer qr_secret" },
    });
    assert.equal(png.status, 200);
    assert.equal(png.headers.get("content-type"), "image/png");
    const bytes = Buffer.from(await png.arrayBuffer());
    assert.deepEqual(bytes.subarray(0, 8), PNG_SIGNATURE);
  } finally {
    await srv.close();
  }
});

test("GET /qr fica aberto quando nenhum segredo esta configurado", async () => {
  const srv = await startHealthAndAdminServer({
    port: 0,
    host: "127.0.0.1",
    getWhatsappState: () => ({ connected: true }),
  });
  try {
    const res = await fetch(`http://127.0.0.1:${srv.port}/qr`);
    assert.equal(res.status, 200);
    assert.match(await res.text(), /WhatsApp conectado/);
  } finally {
    await srv.close();
  }
});

test("buildQrPage exibe contador de falhas, motivo da desconexao, botoes de acao e bloqueia XSS", () => {
  const pausedHtml = buildQrPage(
    { qr: null, updatedAt: null },
    {
      connected: false,
      paused: true,
      needsManualReset: true,
      failedReconnectAttempts: 4,
      lastDisconnectCode: 403,
      lastDisconnectReason: '<script>alert("xss")</script>',
      lastDisconnectAt: "2026-12-02T12:00:00.000Z",
    },
    'tok"en<script>bad()</script>',
  );

  assert.match(pausedHtml, /Tentativas falhas de reconexão:/);
  assert.match(pausedHtml, />4<\/span>/);
  assert.match(pausedHtml, /Código 403/);
  assert.match(pausedHtml, /Apagar sessão antiga e gerar novo QR/);
  assert.match(pausedHtml, /Tentar reconectar/);
  assert.doesNotMatch(pausedHtml, /<script>alert\("xss"\)<\/script>/);
  assert.match(pausedHtml, /&lt;script&gt;alert\(&quot;xss&quot;\)&lt;\/script&gt;/);
  assert.doesNotMatch(pausedHtml, /tok"en<script>bad\(\)<\/script>/);

  const connectedHtml = buildQrPage(
    { qr: null, updatedAt: null },
    {
      connected: true,
      connectedJid: '5511999998888:12@s.whatsapp.net',
      failedReconnectAttempts: 0,
      waVersion: "2.3000.1057583332",
      waVersionSource: "wa_web",
    },
    "",
  );
  assert.match(connectedHtml, /5511999998888/);
  assert.match(connectedHtml, /Desconectar \/ Trocar número/);
  assert.match(connectedHtml, /Versão WA:/);
  assert.match(connectedHtml, /2\.3000\.1057583332 \(wa_web\)/);
  assert.doesNotMatch(connectedHtml, /Tentar reconectar/);

  const cooldownHtml = buildQrPage(
    { qr: null, updatedAt: null },
    {
      connected: false,
      paused: false,
      inCooldown: true,
      cooldownAttempt: 2,
      nextRetryAt: "2026-12-06T03:30:00.000Z",
      waVersion: "2.3000.1057583332",
      waVersionSource: '<img src=x onerror=alert(1)>',
      failedReconnectAttempts: 4,
      lastDisconnectCode: 405,
    },
    "",
  );
  assert.match(cooldownHtml, /Em cooldown — reconexão automática ativa/);
  assert.match(cooldownHtml, /Próxima tentativa automática:/);
  assert.match(cooldownHtml, /Tentar reconectar/);
  assert.doesNotMatch(cooldownHtml, /<img src=x onerror=alert\(1\)>/);
});

test("POST /api/whatsapp/reset-session e /reconnect respeitam segredo, bloqueiam concorrencia (409) e atualizam /readyz", async () => {
  let resetCalls = 0;
  let reconnectCalls = 0;
  let releaseReset = null;
  let wppState = {
    connected: false,
    loggedOut: false,
    paused: true,
    needsManualReset: true,
    isResetting: false,
    reconnectAttempt: 3,
    failedReconnectAttempts: 3,
    recentDisconnects3m: 3,
    lastDisconnectCode: 403,
    lastDisconnectReason: "Acesso negado / sessão rejeitada pelo WhatsApp (403)",
    lastDisconnectAt: "2026-12-02T12:00:00.000Z",
    lastDisconnectedAt: "2026-12-02T12:00:00.000Z",
  };

  const srv = await startHealthAndAdminServer({
    port: 0,
    host: "127.0.0.1",
    qrSecret: "session_secret",
    getWhatsappState: () => wppState,
    resetWhatsappSession: async () => {
      resetCalls += 1;
      wppState = { ...wppState, isResetting: true };
      await new Promise((resolve) => {
        releaseReset = resolve;
      });
      wppState = {
        ...wppState,
        isResetting: false,
        paused: false,
        needsManualReset: false,
        failedReconnectAttempts: 0,
        lastDisconnectCode: null,
        lastDisconnectReason: null,
      };
      return { ok: true, epoch: 2, message: "Reset concluido", session: wppState };
    },
    reconnectWhatsapp: async () => {
      reconnectCalls += 1;
      wppState = { ...wppState, paused: false, needsManualReset: false };
      return { ok: true, epoch: 3, message: "Reconexao iniciada", session: wppState };
    },
  });

  const baseUrl = `http://127.0.0.1:${srv.port}`;

  try {
    // 1. /readyz expoe campos completos de sessao
    const readyRes = await fetch(`${baseUrl}/readyz`);
    assert.equal(readyRes.status, 200);
    const readyBody = await readyRes.json();
    assert.equal(readyBody.status, "degraded");
    assert.equal(readyBody.checks.whatsapp.failedReconnectAttempts, 3);
    assert.equal(readyBody.checks.whatsapp.lastDisconnectCode, 403);
    assert.equal(readyBody.checks.whatsapp.paused, true);
    assert.equal(readyBody.checks.whatsapp.needsManualReset, true);

    // 2. Sem segredo ou segredo errado -> 401
    const unauthReset = await fetch(`${baseUrl}/api/whatsapp/reset-session`, { method: "POST" });
    assert.equal(unauthReset.status, 401);

    const wrongReconnect = await fetch(`${baseUrl}/api/whatsapp/reconnect?token=invalido`, {
      method: "POST",
    });
    assert.equal(wrongReconnect.status, 401);

    // 3. Concorrencia: primeiro reset entra em voo, segundo reset e reconnect recebem 409
    const firstResetPromise = fetch(`${baseUrl}/api/whatsapp/reset-session`, {
      method: "POST",
      headers: { Authorization: "Bearer session_secret" },
    });

    // Aguarda handler iniciar
    await new Promise((resolve) => setTimeout(resolve, 25));

    const concurrentReset = await fetch(`${baseUrl}/api/whatsapp/reset-session`, {
      method: "POST",
      headers: { Authorization: "Bearer session_secret" },
    });
    assert.equal(concurrentReset.status, 409);
    const concurrentResetBody = await concurrentReset.json();
    assert.equal(concurrentResetBody.inProgress, true);

    const concurrentReconnect = await fetch(`${baseUrl}/api/whatsapp/reconnect?token=session_secret`, {
      method: "POST",
    });
    assert.equal(concurrentReconnect.status, 409);

    releaseReset();
    const firstReset = await firstResetPromise;
    assert.equal(firstReset.status, 200);
    const firstResetBody = await firstReset.json();
    assert.equal(firstResetBody.ok, true);
    assert.equal(firstResetBody.action, "reset");
    assert.equal(firstResetBody.session.failedReconnectAttempts, 0);
    assert.equal(resetCalls, 1);

    // 4. Apos reset concluir, POST /api/whatsapp/reconnect com ?token= funciona (200)
    const reconnectRes = await fetch(`${baseUrl}/api/whatsapp/reconnect?token=session_secret`, {
      method: "POST",
    });
    assert.equal(reconnectRes.status, 200);
    const reconnectBody = await reconnectRes.json();
    assert.equal(reconnectBody.ok, true);
    assert.equal(reconnectBody.action, "reconnect");
    assert.equal(reconnectCalls, 1);
  } finally {
    await srv.close();
  }
});

test("POST /api/whatsapp/reset-session, /reconnect e GET /qr ficam abertos sem GABOT_QR_TOKEN mesmo com GABOT_WEBHOOK_SECRET configurado", async () => {
  const srv = await startHealthAndAdminServer({
    port: 0,
    host: "127.0.0.1",
    webhookSecret: "admin_only_secret",
    qrSecret: "",
    getWhatsappState: () => ({ connected: false }),
    getQrState: () => ({ qr: "2@abc,def", updatedAt: "2026-12-02T12:00:00.000Z" }),
    resetWhatsappSession: async () => ({ ok: true, message: "ok" }),
    reconnectWhatsapp: async () => ({ ok: true, message: "ok" }),
  });

  try {
    const baseUrl = `http://127.0.0.1:${srv.port}`;

    const qrRes = await fetch(`${baseUrl}/qr`);
    assert.equal(qrRes.status, 200);

    const pngRes = await fetch(`${baseUrl}/qr.png`);
    assert.equal(pngRes.status, 200);

    const r1 = await fetch(`${baseUrl}/api/whatsapp/reset-session`, {
      method: "POST",
    });
    assert.equal(r1.status, 200);

    const r2 = await fetch(`${baseUrl}/api/whatsapp/reconnect`, {
      method: "POST",
    });
    assert.equal(r2.status, 200);

    // Garante que /api/admin/notify continua protegido por GABOT_WEBHOOK_SECRET
    const adminUnauth = await fetch(`${baseUrl}/api/admin/notify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "teste" }),
    });
    assert.equal(adminUnauth.status, 401);
  } finally {
    await srv.close();
  }
});
