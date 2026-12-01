import { buildResultText, verifySommelierSignature, verifyTicket } from "./sommelier.js";
import crypto from "node:crypto";
import http from "node:http";
import { renderQrPng } from "./qrState.js";

const MAX_BODY_BYTES = 64 * 1024;
const APP_VERSION = "0.3.3";

/**
 * Compara tokens Bearer em tempo constante usando hash SHA-256
 * (evita vazamento de tamanho do segredo e excecoes de buffer).
 *
 * @param {string} provided
 * @param {string} expected
 * @returns {boolean}
 */
export function verifyBearerSecret(provided, expected) {
  if (!provided || !expected) return false;
  const a = crypto.createHash("sha256").update(String(provided)).digest();
  const b = crypto.createHash("sha256").update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}

/**
 * Converte payloads do Status Hub ou Webhooks nativos do Uptime Kuma
 * em mensagem enxuta para o grupo WhatsApp ADM.
 *
 * @param {Record<string, any>} payload
 * @returns {{ skip: boolean, reason?: string, text?: string }}
 */
export function formatAdminNotificationPayload(payload) {
  if (!payload || typeof payload !== "object") {
    throw new Error("Payload JSON invalido.");
  }

  // 1. Formato nativo de Webhook do Uptime Kuma ({ heartbeat, monitor, msg })
  if (payload.monitor || payload.heartbeat) {
    const monitorName = payload.monitor?.name || "Servico Monitorado";
    const hb = payload.heartbeat;
    const nowBrt = new Date().toLocaleString("pt-BR", {
      timeZone: "America/Sao_Paulo",
    });

    if (hb && typeof hb.status === "number") {
      if (hb.status === 0) {
        return {
          skip: false,
          text: [
            "🔴 *Alerta de Queda — Status Hub*",
            `• Serviço: *${monitorName}*`,
            `• Detalhe: ${hb.msg || payload.msg || "Indisponível"}`,
            `• Horário: ${nowBrt}`,
          ].join("\n"),
        };
      }

      if (hb.status === 1) {
        if (payload.suppressRecovery === true) {
          return { skip: true, reason: "recovery_suppressed" };
        }
        const latency = hb.ping ? `${hb.ping}ms` : "OK";
        return {
          skip: false,
          text: [
            "🟢 *Serviço Recuperado — Status Hub*",
            `• Serviço: *${monitorName}*`,
            `• Resposta: ${latency}`,
            `• Horário: ${nowBrt}`,
          ].join("\n"),
        };
      }
    }

    if (payload.msg) {
      return {
        skip: false,
        text: `🔔 *Status Hub*\n${String(payload.msg).trim()}`,
      };
    }
  }

  // 2. Formato direto do Status Hub / SRE Watchtower
  const severity = String(payload.severity || "info").toLowerCase();
  const onlyImportant = payload.onlyImportant === true;
  const force = payload.force === true;

  if (onlyImportant && !force && (severity === "green" || severity === "ok")) {
    return { skip: true, reason: "green_suppressed" };
  }

  const rawText = typeof payload.text === "string" ? payload.text.trim() : "";
  if (!rawText) {
    throw new Error("Campo 'text' obrigatorio na notificacao.");
  }

  const title = typeof payload.title === "string" ? payload.title.trim() : "";
  const formatted = title ? `*${title}*\n\n${rawText}` : rawText;

  return {
    skip: false,
    text: formatted.slice(0, 4000),
  };
}

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;

    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        const err = new Error("Payload excede o limite de 64KB.");
        err.statusCode = 413;
        req.destroy();
        reject(err);
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      resolve(Buffer.concat(chunks).toString("utf8"));
    });

    req.on("error", reject);
  });
}

function parseJsonBody(raw) {
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    const err = new Error("Corpo da requisicao nao e um JSON valido.");
    err.statusCode = 400;
    throw err;
  }
}

async function readJsonBody(req) {
  return parseJsonBody(await readRawBody(req));
}

function sendJson(res, statusCode, body) {
  const json = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(json),
  });
  res.end(json);
}

const escapeHtml = (value) =>
  String(value).replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[ch]);

const sendHtml = (res, statusCode, html) => {
  res.writeHead(statusCode, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(html),
  });
  res.end(html);
};

const extractRequestToken = (req, url) => {
  const authHeader = String(req.headers.authorization || "");
  if (authHeader.startsWith("Bearer ")) return authHeader.slice(7).trim();
  return url.searchParams.get("token") || "";
};

/**
 * Monta a pagina HTML de pareamento (auto-refresh a cada 5s).
 *
 * @param {{ qr: string | null, updatedAt: string | null }} qrState
 * @param {{ connected?: boolean }} wpp
 * @param {string} token
 * @returns {string}
 */
export const buildQrPage = (qrState, wpp, token) => {
  const tokenQuery = token ? `token=${encodeURIComponent(token)}&` : "";
  let body;
  if (wpp?.connected) {
    body = "<p>✅ WhatsApp conectado. Nenhum QR Code pendente.</p>";
  } else if (qrState?.qr) {
    const cacheBuster = encodeURIComponent(qrState.updatedAt || "");
    body = [
      `<img src="/qr.png?${escapeHtml(tokenQuery)}v=${cacheBuster}" alt="QR Code de pareamento do WhatsApp" width="320" height="320">`,
      "<p>Abra o WhatsApp &gt; Aparelhos conectados &gt; Conectar um aparelho.</p>",
      `<p><small>Gerado em ${escapeHtml(qrState.updatedAt || "-")}. O QR muda a cada ~20s; a pagina atualiza sozinha.</small></p>`,
    ].join("\n");
  } else {
    body = "<p>⏳ Aguardando QR Code... (se ja existir sessao salva, o bot tenta reconectar sem QR)</p>";
  }

  return `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta http-equiv="refresh" content="5">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>G_aBot — Pareamento WhatsApp</title>
<style>body{font-family:system-ui,sans-serif;text-align:center;padding:2rem 1rem;background:#111;color:#eee}img{background:#fff;padding:8px;border-radius:8px;max-width:100%;height:auto;box-sizing:border-box}</style>
</head>
<body>
<h1>G_aBot — Pareamento WhatsApp</h1>
${body}
</body>
</html>`;
};

/**
 * Normaliza um destinatário WhatsApp (telefone E.164/nacional com DDI ou JID explícito)
 * para uso administrativo seguro.
 *
 * @param {string} rawRecipient
 * @returns {string}
 */
export const normalizeDirectRecipientJid = (rawRecipient) => {
  const trimmed = String(rawRecipient || "").trim();
  if (!trimmed) {
    throw new Error("Campo 'to' obrigatorio.");
  }

  if (trimmed.includes("@")) {
    const validJid = /^[0-9a-zA-Z._:-]+@(s\.whatsapp\.net|lid|g\.us)$/.test(trimmed);
    if (!validJid) {
      throw new Error("JID de destino invalido.");
    }
    return trimmed;
  }

  const digits = trimmed.replace(/\D/g, "");
  if (digits.length < 10 || digits.length > 15) {
    throw new Error("Numero de telefone invalido. Informe DDI + DDD + numero (ex: 5511981640373).");
  }

  return `${digits}@s.whatsapp.net`;
}

/**
 * Inicia servidor HTTP leve para /healthz, /readyz, POST /api/admin/notify e POST /api/admin/send.
 */
export function startHealthAndAdminServer({
  port = 3091,
  host = "0.0.0.0",
  webhookSecret = "",
  checkDatabase = () => ({ ok: true, latencyMs: 0 }),
  getWhatsappState = () => ({
    connected: false,
    loggedOut: false,
    reconnectAttempt: 0,
    recentDisconnects3m: 0,
    lastConnectedAt: null,
    lastDisconnectedAt: null,
    lastDisconnectReason: null,
  }),
  sendAdminMessage = async () => ({ ok: false, error: "not_initialized" }),
  sendDirectMessage = async () => ({ ok: false, error: "not_initialized" }),
  sendSommelierResult = async () => ({ ok: false, error: "not_initialized" }),
  sommelierConfig = null,
  getQrState = () => ({ qr: null, updatedAt: null }),
  supabaseConfigured = false,
} = {}) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://localhost");
    const pathname = url.pathname;

    // 0. Pareamento WhatsApp: QR Code como pagina HTML e PNG.
    //    O QR concede acesso total a conta, entao exige o segredo quando configurado.
    if (req.method === "GET" && (pathname === "/qr" || pathname === "/qr.png")) {
      const token = extractRequestToken(req, url);
      if (webhookSecret && !verifyBearerSecret(token, webhookSecret)) {
        return sendJson(res, 401, {
          ok: false,
          error: "Informe o GABOT_WEBHOOK_SECRET via ?token= ou Authorization: Bearer.",
        });
      }

      const qrState = getQrState() || { qr: null, updatedAt: null };

      if (pathname === "/qr") {
        return sendHtml(res, 200, buildQrPage(qrState, getWhatsappState() || {}, token));
      }

      if (!qrState.qr) {
        return sendJson(res, 404, { ok: false, error: "Nenhum QR Code pendente." });
      }

      try {
        const png = await renderQrPng(qrState.qr);
        res.writeHead(200, {
          "Content-Type": "image/png",
          "Cache-Control": "no-store",
          "Content-Length": png.length,
        });
        return res.end(png);
      } catch (err) {
        return sendJson(res, 500, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // 1. Liveness barato
    if (req.method === "GET" && (pathname === "/healthz" || pathname === "/api/healthz")) {
      return sendJson(res, 200, {
        status: "ok",
        timestamp: new Date().toISOString(),
      });
    }

    // 2. Readiness detalhado (SQLite + Baileys + Supabase)
    if (req.method === "GET" && (pathname === "/readyz" || pathname === "/api/readyz")) {
      let dbCheck = { ok: false, latencyMs: 0, error: null };
      const t0 = performance.now();
      try {
        const resDb = checkDatabase();
        dbCheck = {
          ok: Boolean(resDb?.ok ?? true),
          latencyMs: Math.round(performance.now() - t0),
          error: null,
        };
      } catch (err) {
        dbCheck = {
          ok: false,
          latencyMs: Math.round(performance.now() - t0),
          error: err instanceof Error ? err.message : String(err),
        };
      }

      const wpp = getWhatsappState() || {};
      const wppConnected = Boolean(wpp.connected);
      const wppLoggedOut = Boolean(wpp.loggedOut);

      let overallStatus = "ok";
      let httpCode = 200;

      if (!dbCheck.ok || wppLoggedOut) {
        overallStatus = "down";
        httpCode = 503;
      } else if (!wppConnected) {
        overallStatus = "degraded";
        httpCode = 200;
      }

      return sendJson(res, httpCode, {
        status: overallStatus,
        version: APP_VERSION,
        uptimeSeconds: Math.floor(process.uptime()),
        timestamp: new Date().toISOString(),
        checks: {
          database: {
            status: dbCheck.ok ? "ok" : "down",
            latencyMs: dbCheck.latencyMs,
            ...(dbCheck.error ? { error: dbCheck.error } : {}),
          },
          whatsapp: {
            status: wppLoggedOut ? "down" : wppConnected ? "ok" : "degraded",
            connected: wppConnected,
            loggedOut: wppLoggedOut,
            reconnectAttempt: wpp.reconnectAttempt ?? 0,
            recentDisconnects3m: wpp.recentDisconnects3m ?? 0,
            lastConnectedAt: wpp.lastConnectedAt ?? null,
            lastDisconnectedAt: wpp.lastDisconnectedAt ?? null,
            lastDisconnectReason: wpp.lastDisconnectReason ?? null,
          },
          supabase: {
            configured: Boolean(supabaseConfigured),
          },
          adminWebhook: {
            configured: Boolean(webhookSecret),
          },
        },
      });
    }

    // 3. Webhook autenticado para publicacao no grupo WhatsApp ADM
    if (req.method === "POST" && pathname === "/api/admin/notify") {
      if (!webhookSecret) {
        return sendJson(res, 503, {
          ok: false,
          error: "GABOT_WEBHOOK_SECRET nao configurado no servidor.",
        });
      }

      const authHeader = String(req.headers.authorization || "");
      const token = authHeader.startsWith("Bearer ")
        ? authHeader.slice(7).trim()
        : "";

      if (!verifyBearerSecret(token, webhookSecret)) {
        return sendJson(res, 401, {
          ok: false,
          error: "Token Bearer invalido ou ausente.",
        });
      }

      let payload;
      try {
        payload = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, err.statusCode || 400, {
          ok: false,
          error: err.message,
        });
      }

      let formatted;
      try {
        formatted = formatAdminNotificationPayload(payload);
      } catch (err) {
        return sendJson(res, 400, {
          ok: false,
          error: err.message,
        });
      }

      if (formatted.skip) {
        return sendJson(res, 200, {
          ok: true,
          skipped: true,
          reason: formatted.reason,
        });
      }

      try {
        const result = await sendAdminMessage(formatted.text);
        if (!result || result.ok === false) {
          return sendJson(res, 503, {
            ok: false,
            error: result?.error || "Cliente WhatsApp indisponivel para envio.",
          });
        }
        return sendJson(res, 200, {
          ok: true,
          delivered: true,
        });
      } catch (err) {
        return sendJson(res, 502, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // 4. Endpoint autenticado para envio ativo a um JID/numero especifico (ex.: destravar sessao 1:1)
    if (req.method === "POST" && pathname === "/api/admin/send") {
      if (!webhookSecret) {
        return sendJson(res, 503, {
          ok: false,
          error: "GABOT_WEBHOOK_SECRET nao configurado no servidor.",
        });
      }

      const authHeader = String(req.headers.authorization || "");
      const token = authHeader.startsWith("Bearer ")
        ? authHeader.slice(7).trim()
        : "";

      if (!verifyBearerSecret(token, webhookSecret)) {
        return sendJson(res, 401, {
          ok: false,
          error: "Token Bearer invalido ou ausente.",
        });
      }

      let payload;
      try {
        payload = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, err.statusCode || 400, {
          ok: false,
          error: err.message,
        });
      }

      let targetJid;
      try {
        targetJid = normalizeDirectRecipientJid(payload?.to);
      } catch (err) {
        return sendJson(res, 400, {
          ok: false,
          error: err.message,
        });
      }

      const rawText = typeof payload?.text === "string" ? payload.text.trim() : "";
      if (!rawText) {
        return sendJson(res, 400, {
          ok: false,
          error: "Campo 'text' obrigatorio.",
        });
      }

      try {
        const result = await sendDirectMessage(targetJid, rawText.slice(0, 4000));
        if (!result || result.ok === false) {
          return sendJson(res, 503, {
            ok: false,
            error: result?.error || "Cliente WhatsApp indisponivel para envio.",
          });
        }
        return sendJson(res, 200, {
          ok: true,
          delivered: true,
          to: result.to || targetJid,
        });
      } catch (err) {
        return sendJson(res, 502, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (req.method === "POST" && pathname === "/api/sommelier/result") {
      const secret = sommelierConfig?.webhookSecret || "";
      if (!secret) {
        return sendJson(res, 503, { ok: false, error: "SOMMELIER_WEBHOOK_SECRET nao configurado." });
      }

      let raw;
      try {
        raw = await readRawBody(req);
      } catch (err) {
        return sendJson(res, err.statusCode || 400, { ok: false, error: err.message });
      }

      if (!verifySommelierSignature(raw, String(req.headers["x-sommelier-signature"] || ""), secret)) {
        return sendJson(res, 401, { ok: false, error: "Assinatura invalida." });
      }

      let payload;
      try {
        payload = parseJsonBody(raw);
      } catch (err) {
        return sendJson(res, err.statusCode || 400, { ok: false, error: err.message });
      }

      const meta = payload?.metadata && typeof payload.metadata === "object" ? payload.metadata : {};
      const chatId = String(meta.chatId || "");
      const messageId = String(meta.messageId || "");
      const groupAllowed = chatId.endsWith("@g.us") && (!sommelierConfig.groupId || chatId === sommelierConfig.groupId);
      if (!groupAllowed || !verifyTicket(chatId, messageId, meta.ticket, secret)) {
        return sendJson(res, 403, { ok: false, error: "Destino nao autorizado." });
      }

      try {
        const result = await sendSommelierResult(chatId, buildResultText(payload), {
          messageId,
          participant: typeof meta.requester === "string" ? meta.requester : undefined,
          text: typeof meta.quotedText === "string" ? meta.quotedText : "",
        });
        if (!result || result.ok === false) {
          return sendJson(res, 503, { ok: false, error: result?.error || "Cliente WhatsApp indisponivel." });
        }
        return sendJson(res, 200, { ok: true, delivered: true });
      } catch (err) {
        return sendJson(res, 502, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    }

    return sendJson(res, 404, { error: "Not Found" });
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.removeListener("error", reject);
      const addr = server.address();
      const boundPort = typeof addr === "object" && addr ? addr.port : port;
      console.log(`[HealthServer] Escutando em http://${host}:${boundPort} (/healthz, /readyz, /api/admin/notify)`);
      resolve({
        server,
        port: boundPort,
        close: () =>
          new Promise((resClose) => {
            server.close(() => resClose());
          }),
      });
    });
  });
}
