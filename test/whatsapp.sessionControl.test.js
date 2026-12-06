import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { DisconnectReason } from "@whiskeysockets/baileys";
import { initWhatsappBot } from "../src/bot/whatsapp.js";
import { setupDatabase } from "../src/db/schema.js";
import { clearPendingQr, getPendingQr } from "../src/services/qrState.js";

const createFakeTimers = () => {
  let nextId = 1;
  const scheduled = new Map();

  const setTimeoutFn = (fn, delay) => {
    const id = nextId++;
    scheduled.set(id, { id, fn, delay, cancelled: false });
    return id;
  };

  const clearTimeoutFn = (id) => {
    const entry = scheduled.get(id);
    if (entry) {
      entry.cancelled = true;
      scheduled.delete(id);
    }
  };

  const runNext = async () => {
    const first = scheduled.values().next().value;
    if (!first) return false;
    scheduled.delete(first.id);
    await first.fn();
    return true;
  };

  const peekDelays = () => Array.from(scheduled.values()).map((entry) => entry.delay);

  return {
    scheduled,
    setTimeoutFn,
    clearTimeoutFn,
    runNext,
    peekDelays,
    pendingCount: () => scheduled.size,
  };
};

const createFakeSocket = ({ keepListenersOnTeardown = false } = {}) => {
  const emitter = new EventEmitter();
  let ended = false;
  let wsClosed = false;

  const ev = {
    on: (event, listener) => emitter.on(event, listener),
    removeAllListeners: (event) => {
      if (!keepListenersOnTeardown) {
        emitter.removeAllListeners(event);
      }
    },
  };

  return {
    ev,
    user: null,
    ws: {
      close: () => {
        wsClosed = true;
      },
    },
    end: () => {
      ended = true;
    },
    sendMessage: async () => ({}),
    emit: (event, payload) => emitter.emit(event, payload),
    isEnded: () => ended,
    isWsClosed: () => wsClosed,
  };
};

const makeCloseEvent = (statusCode, message = "Connection Failure") => ({
  connection: "close",
  lastDisconnect: {
    error: {
      message,
      output: { statusCode },
    },
  },
});

const createTestDb = () => {
  const db = new Database(":memory:");
  setupDatabase(db);
  return db;
};

test("failedReconnectAttempts incrementa a cada falha e reseta para 0 ao conectar (open)", async () => {
  clearPendingQr();
  const db = createTestDb();
  const timers = createFakeTimers();
  const sockets = [];

  const controller = await initWhatsappBot({
    db,
    repo: {},
    authDir: "",
    logsGroupsDir: "",
    logsUsersDir: "",
    createSocket: () => {
      const sock = createFakeSocket();
      sockets.push(sock);
      return sock;
    },
    fetchVersion: async () => ({ version: [2, 3000, 100000] }),
    onQrGenerated: () => {},
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    startupWaitMs: 0,
  });

  try {
    assert.equal(sockets.length, 1);
    assert.equal(controller.getSessionStatus().failedReconnectAttempts, 0);

    // 1a falha (405)
    sockets[0].emit("connection.update", makeCloseEvent(405, "Connection Failure"));
    let status = controller.getSessionStatus();
    assert.equal(status.connected, false);
    assert.equal(status.failedReconnectAttempts, 1);
    assert.equal(status.lastDisconnectCode, 405);
    assert.match(status.lastDisconnectReason, /405/);
    assert.equal(timers.pendingCount(), 1);

    // Dispara reconexao 1 -> 2a falha (403)
    await timers.runNext();
    assert.equal(sockets.length, 2);
    sockets[1].emit("connection.update", makeCloseEvent(403, "Forbidden"));
    status = controller.getSessionStatus();
    assert.equal(status.failedReconnectAttempts, 2);
    assert.equal(status.lastDisconnectCode, 403);
    assert.match(status.lastDisconnectReason, /403/);

    // Dispara reconexao 2 -> emite QR e depois abre conexao
    await timers.runNext();
    assert.equal(sockets.length, 3);
    sockets[2].emit("connection.update", { qr: "2@qr-valido" });
    assert.equal(getPendingQr().qr, "2@qr-valido");

    sockets[2].user = { id: "5511999998888:1@s.whatsapp.net" };
    sockets[2].emit("connection.update", { connection: "open" });

    status = controller.getSessionStatus();
    assert.equal(status.connected, true);
    assert.equal(status.failedReconnectAttempts, 0);
    assert.equal(status.reconnectAttempt, 0);
    assert.equal(status.lastDisconnectCode, null);
    assert.equal(status.lastDisconnectReason, null);
    assert.equal(status.connectedJid, "5511999998888:1@s.whatsapp.net");
    assert.equal(getPendingQr().qr, null);
  } finally {
    controller.dispose();
    db.close();
  }
});

test("race condition: socket e timer obsoletos (epoch N) sao ignorados apos resetSession (epoch N+1)", async () => {
  clearPendingQr();
  const db = createTestDb();
  const timers = createFakeTimers();
  const sockets = [];
  let savedTimers = [];

  const capturingSetTimeout = (fn, delay) => {
    const id = timers.setTimeoutFn(fn, delay);
    savedTimers.push({ id, fn });
    return id;
  };

  const controller = await initWhatsappBot({
    db,
    repo: {},
    authDir: "",
    logsGroupsDir: "",
    logsUsersDir: "",
    // keepListenersOnTeardown=true força o teste direto do guard connectionEpoch mesmo se um socket antigo ainda emitir eventos
    createSocket: () => {
      const sock = createFakeSocket({ keepListenersOnTeardown: true });
      sockets.push(sock);
      return sock;
    },
    fetchVersion: async () => ({ version: [2, 3000, 100000] }),
    onQrGenerated: () => {},
    setTimeoutFn: capturingSetTimeout,
    clearTimeoutFn: timers.clearTimeoutFn,
    startupWaitMs: 0,
  });

  try {
    // Epoch 1 falha com 405 e agenda reconexao pendente
    const staleSocket = sockets[0];
    staleSocket.emit("connection.update", makeCloseEvent(405, "Stale 405"));
    assert.equal(controller.getSessionStatus().failedReconnectAttempts, 1);
    assert.equal(savedTimers.length, 1);
    const staleTimerCallback = savedTimers[0].fn;

    // Usuario aciona resetSession() -> epoch 2
    const resetResult = await controller.resetSession();
    assert.equal(resetResult.ok, true);
    assert.equal(sockets.length, 2);
    assert.equal(staleSocket.isEnded(), true);
    assert.equal(staleSocket.isWsClosed(), true);
    assert.equal(timers.pendingCount(), 0);
    assert.equal(controller.getSessionStatus().failedReconnectAttempts, 0);

    // Novo socket (epoch 2) emite QR fresco
    const freshSocket = sockets[1];
    freshSocket.emit("connection.update", { qr: "2@fresh-epoch-2-qr" });
    assert.equal(getPendingQr().qr, "2@fresh-epoch-2-qr");

    // Eventos atrasados do socket antigo (epoch 1) tentam derrubar, abrir e gravar creds antigas
    staleSocket.emit("connection.update", makeCloseEvent(403, "Late stale 403"));
    staleSocket.emit("connection.update", makeCloseEvent(405, "Late stale 405"));
    staleSocket.emit("connection.update", { connection: "open" });
    staleSocket.emit("creds.update");

    // Mesmo se o callback do timer antigo disparasse tardiamente, deve ser ignorado
    await staleTimerCallback();

    // Estado da nova sessao (epoch 2) permanece 100% intacto
    const afterStaleEvents = controller.getSessionStatus();
    assert.equal(sockets.length, 2);
    assert.equal(afterStaleEvents.connected, false);
    assert.equal(afterStaleEvents.failedReconnectAttempts, 0);
    assert.equal(afterStaleEvents.lastDisconnectCode, null);
    assert.equal(afterStaleEvents.paused, false);
    assert.equal(timers.pendingCount(), 0);
    assert.equal(getPendingQr().qr, "2@fresh-epoch-2-qr");
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM wa_auth_creds").get().n, 0);

    // Socket da epoch 2 conclui pareamento normalmente
    freshSocket.user = { id: "5511988887777:2@s.whatsapp.net" };
    freshSocket.emit("connection.update", { connection: "open" });
    assert.equal(controller.getSessionStatus().connected, true);
    assert.equal(getPendingQr().qr, null);
  } finally {
    controller.dispose();
    db.close();
  }
});

test("erros transitorios (403/405/500) entram em cooldown continuo sem pausar eternamente, e 401 (loggedOut) pausa limpando sessao", async () => {
  clearPendingQr();
  const db = createTestDb();
  const timers = createFakeTimers();
  const sockets = [];
  const recordedDelays = [];

  const capturingSetTimeout = (fn, delay) => {
    recordedDelays.push(delay);
    return timers.setTimeoutFn(fn, delay);
  };

  const controller = await initWhatsappBot({
    db,
    repo: {},
    authDir: "",
    logsGroupsDir: "",
    logsUsersDir: "",
    createSocket: () => {
      const sock = createFakeSocket();
      sockets.push(sock);
      return sock;
    },
    fetchVersion: async () => ({ version: [2, 3000, 1057583332], isLatest: true }),
    onQrGenerated: () => {},
    setTimeoutFn: capturingSetTimeout,
    clearTimeoutFn: timers.clearTimeoutFn,
    startupWaitMs: 0,
    maxRecentDisconnects: 3,
    cooldownDelaysMs: [60_000, 120_000, 300_000, 600_000],
    cooldownJitterRatio: 0,
  });

  try {
    // 1a e 2a falhas: backoff normal (5s, 10s)
    sockets[0].emit("connection.update", makeCloseEvent(403, "Forbidden 1"));
    assert.equal(controller.getSessionStatus().inCooldown, false);
    assert.equal(controller.getSessionStatus().paused, false);
    assert.ok(controller.getSessionStatus().nextRetryAt);
    assert.equal(recordedDelays[0], 5_000);

    await timers.runNext();
    sockets[1].emit("connection.update", makeCloseEvent(405, "Rejected 2"));
    assert.equal(controller.getSessionStatus().inCooldown, false);
    assert.equal(recordedDelays[1], 10_000);

    // 3a falha em 3min: entra em cooldown continuo (60s) em vez de pausar para sempre
    await timers.runNext();
    sockets[2].emit("connection.update", makeCloseEvent(405, "Rejected 3"));

    let status = controller.getSessionStatus();
    assert.equal(status.paused, false);
    assert.equal(status.needsManualReset, false);
    assert.equal(status.inCooldown, true);
    assert.equal(status.cooldownAttempt, 1);
    assert.ok(status.nextRetryAt);
    assert.equal(status.failedReconnectAttempts, 3);
    assert.equal(status.lastDisconnectCode, 405);
    assert.equal(timers.pendingCount(), 1);
    assert.equal(recordedDelays[2], 60_000);

    // 4a, 5a, 6a e 7a falhas: cooldown escala (120s -> 300s -> 600s -> teto 600s) sem desistir
    await timers.runNext();
    sockets[3].emit("connection.update", makeCloseEvent(500, "Stream Errored 4"));
    assert.equal(controller.getSessionStatus().cooldownAttempt, 2);
    assert.equal(recordedDelays[3], 120_000);

    await timers.runNext();
    sockets[4].emit("connection.update", makeCloseEvent(500, "Stream Errored 5"));
    assert.equal(controller.getSessionStatus().cooldownAttempt, 3);
    assert.equal(recordedDelays[4], 300_000);

    await timers.runNext();
    sockets[5].emit("connection.update", makeCloseEvent(500, "Stream Errored 6"));
    assert.equal(controller.getSessionStatus().cooldownAttempt, 4);
    assert.equal(recordedDelays[5], 600_000);

    await timers.runNext();
    sockets[6].emit("connection.update", makeCloseEvent(500, "Stream Errored 7"));
    assert.equal(controller.getSessionStatus().cooldownAttempt, 5);
    assert.equal(recordedDelays[6], 600_000);

    // Quando o servidor volta e conecta (open), cooldown e contadores zeram completamente
    await timers.runNext();
    sockets[7].user = { id: "5511999998888:1@s.whatsapp.net" };
    sockets[7].emit("connection.update", { connection: "open" });

    status = controller.getSessionStatus();
    assert.equal(status.connected, true);
    assert.equal(status.inCooldown, false);
    assert.equal(status.cooldownAttempt, 0);
    assert.equal(status.nextRetryAt, null);
    assert.equal(status.failedReconnectAttempts, 0);
    assert.equal(status.waVersion, "2.3000.1057583332");

    // 401 loggedOut continua limpando credenciais e pausando definitivamente sem derrubar processo
    db.prepare("INSERT INTO wa_auth_creds (id, data) VALUES (1, ?)").run('{"me":{"id":"old"}}');
    sockets[7].emit("connection.update", makeCloseEvent(DisconnectReason.loggedOut, "Logged Out"));

    status = controller.getSessionStatus();
    assert.equal(status.loggedOut, true);
    assert.equal(status.paused, true);
    assert.equal(status.needsManualReset, true);
    assert.equal(status.inCooldown, false);
    assert.equal(status.nextRetryAt, null);
    assert.equal(status.lastDisconnectCode, 401);
    assert.equal(timers.pendingCount(), 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM wa_auth_creds").get().n, 0);
  } finally {
    controller.dispose();
    db.close();
  }
});

test("initWhatsappBot prioriza fetchWaWebVersion e usa cache persistido quando endpoints falham na reconexao", async () => {
  clearPendingQr();
  const db = createTestDb();
  const timers = createFakeTimers();
  const sockets = [];
  const usedVersions = [];
  let waWebCalls = 0;

  const controller = await initWhatsappBot({
    db,
    repo: {},
    authDir: "",
    logsGroupsDir: "",
    logsUsersDir: "",
    createSocket: (opts) => {
      usedVersions.push(opts.version);
      const sock = createFakeSocket();
      sockets.push(sock);
      return sock;
    },
    fetchWaWebVersion: async () => {
      waWebCalls += 1;
      if (waWebCalls === 1) {
        return { version: [2, 3000, 1057583332], isLatest: true };
      }
      return {
        version: [2, 3000, 1035194821],
        isLatest: false,
        error: new Error("temporary network error"),
      };
    },
    fetchBaileysVersion: async () => ({
      version: [2, 3000, 1035194821],
      isLatest: false,
      error: new Error("Not Found 404"),
    }),
    onQrGenerated: () => {},
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    startupWaitMs: 0,
  });

  try {
    assert.deepEqual(usedVersions[0], [2, 3000, 1057583332]);
    assert.equal(controller.getSessionStatus().waVersion, "2.3000.1057583332");
    assert.equal(controller.getSessionStatus().waVersionSource, "wa_web");

    // Conexao abre e confirma versao boa
    sockets[0].user = { id: "5519971271952:31@s.whatsapp.net" };
    sockets[0].emit("connection.update", { connection: "open" });

    // 50min depois ocorre Stream Errored (500) e na reconexao os dois endpoints falham
    sockets[0].emit("connection.update", makeCloseEvent(500, "Stream Errored (ack)"));
    await timers.runNext();

    // Deve manter a versao boa em cache (2.3000.1057583332) em vez de regredir para 2.3000.1035194821
    assert.deepEqual(usedVersions[1], [2, 3000, 1057583332]);
    assert.equal(controller.getSessionStatus().waVersion, "2.3000.1057583332");
    assert.equal(controller.getSessionStatus().waVersionSource, "cache");
  } finally {
    controller.dispose();
    db.close();
  }
});

test("resetSession limpa apenas wa_auth_creds, wa_auth_keys e loop_crash.flag preservando tabelas de negocio", async () => {
  clearPendingQr();
  const db = createTestDb();
  const timers = createFakeTimers();
  const tmpAuthDir = fs.mkdtempSync(path.join(os.tmpdir(), "gabot-auth-test-"));
  const flagPath = path.join(tmpAuthDir, "loop_crash.flag");
  fs.writeFileSync(flagPath, "1");

  // Popula tabelas de negocio e tabelas de sessao
  db.prepare("INSERT INTO users (chat_id, name) VALUES (?, ?)").run("5511900000000@s.whatsapp.net", "Gabs");
  db.prepare("INSERT INTO keywords (user_id, term, term_normalized) VALUES (?, ?, ?)").run(
    "5511900000000@s.whatsapp.net",
    "RTX 4070",
    "rtx 4070",
  );
  db.prepare("INSERT INTO processed_offers (hash_id) VALUES (?)").run("offer-hash-1");
  db.prepare("INSERT INTO coupons (code, code_normalized, group_id) VALUES (?, ?, ?)").run(
    "PROMO10",
    "promo10",
    "120363000@g.us",
  );
  db.prepare("INSERT INTO wa_auth_creds (id, data) VALUES (1, ?)").run('{"me":{"id":"5511:1@s.whatsapp.net"}}');
  db.prepare("INSERT INTO wa_auth_keys (type, key_id, data) VALUES (?, ?, ?)").run("session", "key-1", '{"k":1}');

  const controller = await initWhatsappBot({
    db,
    repo: {},
    authDir: tmpAuthDir,
    logsGroupsDir: "",
    logsUsersDir: "",
    createSocket: () => createFakeSocket(),
    fetchVersion: async () => ({ version: [2, 3000, 100000] }),
    onQrGenerated: () => {},
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    startupWaitMs: 0,
  });

  try {
    const res = await controller.resetSession();
    assert.equal(res.ok, true);

    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM wa_auth_creds").get().n, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM wa_auth_keys").get().n, 0);
    assert.equal(fs.existsSync(flagPath), false);

    // Dados de negocio 100% preservados
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM users").get().n, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM keywords").get().n, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM processed_offers").get().n, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM coupons").get().n, 1);
  } finally {
    controller.dispose();
    db.close();
    fs.rmSync(tmpAuthDir, { recursive: true, force: true });
  }
});

test("mutex bloqueia resetSession/reconnect concorrentes (409) e reconnect nao derruba sessao saudavel", async () => {
  clearPendingQr();
  const db = createTestDb();
  const timers = createFakeTimers();
  const sockets = [];
  let versionCall = 0;
  let releaseSecondVersion = null;

  const controller = await initWhatsappBot({
    db,
    repo: {},
    authDir: "",
    logsGroupsDir: "",
    logsUsersDir: "",
    createSocket: () => {
      const sock = createFakeSocket();
      sockets.push(sock);
      return sock;
    },
    fetchVersion: async () => {
      versionCall += 1;
      if (versionCall === 2) {
        await new Promise((resolve) => {
          releaseSecondVersion = resolve;
        });
      }
      return { version: [2, 3000, 100000] };
    },
    onQrGenerated: () => {},
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    startupWaitMs: 0,
  });

  try {
    const firstResetPromise = controller.resetSession();
    await new Promise((resolve) => setTimeout(resolve, 15));

    const secondReset = await controller.resetSession();
    assert.equal(secondReset.ok, false);
    assert.equal(secondReset.inProgress, true);
    assert.equal(secondReset.statusCode, 409);

    const concurrentReconnect = await controller.reconnect();
    assert.equal(concurrentReconnect.ok, false);
    assert.equal(concurrentReconnect.inProgress, true);
    assert.equal(concurrentReconnect.statusCode, 409);

    releaseSecondVersion();
    const firstReset = await firstResetPromise;
    assert.equal(firstReset.ok, true);
    assert.equal(sockets.length, 2);

    // Conecta sessao saudavel
    sockets[1].user = { id: "5511977776666:1@s.whatsapp.net" };
    sockets[1].emit("connection.update", { connection: "open" });

    // reconnect() com sessao ja saudavel NAO derruba nem recria o socket
    const noopReconnect = await controller.reconnect();
    assert.equal(noopReconnect.ok, true);
    assert.equal(noopReconnect.alreadyConnected, true);
    assert.equal(sockets.length, 2);
    assert.equal(sockets[1].isEnded(), false);
  } finally {
    controller.dispose();
    db.close();
  }
});
