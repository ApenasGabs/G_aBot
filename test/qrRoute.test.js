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

test("GET /qr e /qr.png exigem segredo, servem HTML e PNG e retornam 404 sem QR", async () => {
  let qrState = { qr: null, updatedAt: null };
  const srv = await startHealthAndAdminServer({
    port: 0,
    host: "127.0.0.1",
    webhookSecret: "qr_secret",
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
