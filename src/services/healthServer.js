import { buildResultText, createDeliveryDeduper, deliveryKey, verifySommelierSignature, verifyTicket } from "./sommelier.js";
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

const formatConnectedNumber = (jid) => {
  if (!jid || typeof jid !== "string") return "";
  const base = jid.split("@")[0] || "";
  return base.split(":")[0] || "";
};

const formatDisplayTimestamp = (iso) => {
  if (!iso) return "";
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return String(iso);
  return parsed.toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" });
};

/**
 * Monta a pagina HTML de pareamento e manutencao de sessao (auto-refresh a cada 5s).
 *
 * @param {{ qr: string | null, updatedAt: string | null }} qrState
 * @param {{
 *   connected?: boolean,
 *   loggedOut?: boolean,
 *   paused?: boolean,
 *   needsManualReset?: boolean,
 *   inCooldown?: boolean,
 *   cooldownAttempt?: number,
 *   nextRetryAt?: string | null,
 *   waVersion?: string | null,
 *   waVersionSource?: string | null,
 *   isResetting?: boolean,
 *   connectedJid?: string | null,
 *   failedReconnectAttempts?: number,
 *   reconnectAttempt?: number,
 *   lastDisconnectCode?: number | string | null,
 *   lastDisconnectReason?: string | null,
 *   lastDisconnectAt?: string | null,
 *   lastDisconnectedAt?: string | null,
 *   lastConnectedAt?: string | null,
 * }} wpp
 * @param {string} token
 * @returns {string}
 */
export const buildQrPage = (qrState, wpp, token) => {
  const state = wpp || {};
  const connected = Boolean(state.connected);
  const loggedOut = Boolean(state.loggedOut);
  const paused = Boolean(state.paused);
  const needsManualReset = Boolean(state.needsManualReset);
  const inCooldown = Boolean(state.inCooldown);
  const isResetting = Boolean(state.isResetting);
  const nextRetryAt = state.nextRetryAt || null;
  const waVersion = state.waVersion ? String(state.waVersion) : "";
  const waVersionSource = state.waVersionSource ? String(state.waVersionSource) : "";
  const failedAttempts = Number.isFinite(Number(state.failedReconnectAttempts))
    ? Math.max(0, Number(state.failedReconnectAttempts))
    : 0;
  const lastDisconnectCode =
    state.lastDisconnectCode !== undefined && state.lastDisconnectCode !== null
      ? String(state.lastDisconnectCode)
      : "";
  const lastDisconnectReason = state.lastDisconnectReason
    ? String(state.lastDisconnectReason)
    : "";
  const lastDisconnectAt = state.lastDisconnectAt || state.lastDisconnectedAt || null;
  const connectedNumber = formatConnectedNumber(state.connectedJid);

  const tokenQuery = token ? `token=${encodeURIComponent(token)}&` : "";

  let badgeClass = "badge-warn";
  let badgeText = "⏳ Conectando / Aguardando QR";
  if (isResetting) {
    badgeClass = "badge-info";
    badgeText = "🔄 Resetando sessão...";
  } else if (connected) {
    badgeClass = "badge-ok";
    badgeText = connectedNumber
      ? `✅ WhatsApp conectado (${connectedNumber})`
      : "✅ WhatsApp conectado";
  } else if (qrState?.qr) {
    badgeClass = "badge-info";
    badgeText = "📱 Aguardando leitura do QR Code";
  } else if (loggedOut) {
    badgeClass = "badge-danger";
    badgeText = "🔴 Sessão deslogada (401)";
  } else if (paused || needsManualReset) {
    badgeClass = "badge-danger";
    badgeText = "⚠️ Reconexão automática pausada";
  } else if (inCooldown) {
    badgeClass = "badge-warn";
    badgeText = "⏳ Em cooldown — reconexão automática ativa";
  }

  let qrSection;
  if (connected) {
    qrSection = [
      `<p class="status-note">✅ WhatsApp conectado${connectedNumber ? ` (<strong>${escapeHtml(connectedNumber)}</strong>)` : ""}. Nenhum QR Code pendente.</p>`,
    ].join("\n");
  } else if (qrState?.qr) {
    const cacheBuster = encodeURIComponent(qrState.updatedAt || "");
    qrSection = [
      `<div class="qr-box"><img src="/qr.png?${escapeHtml(tokenQuery)}v=${cacheBuster}" alt="QR Code de pareamento do WhatsApp" width="320" height="320"></div>`,
      `<p class="status-note">Abra o WhatsApp &gt; Aparelhos conectados &gt; Conectar um aparelho.</p>`,
      `<p class="meta-note">Gerado em ${escapeHtml(formatDisplayTimestamp(qrState.updatedAt) || "-")}. O QR muda a cada ~20s; a página atualiza automaticamente.</p>`,
    ].join("\n");
  } else if (paused || needsManualReset || loggedOut) {
    qrSection = `<p class="status-note">⏳ Aguardando QR Code — a reconexão automática foi pausada para manter esta tela acessível. Clique em <strong>Apagar sessão antiga e gerar novo QR</strong> ou tente reconectar abaixo.</p>`;
  } else if (inCooldown) {
    qrSection = `<p class="status-note">⏳ Reconexão automática em modo cooldown${nextRetryAt ? ` (próxima tentativa prevista para <strong>${escapeHtml(formatDisplayTimestamp(nextRetryAt))}</strong>)` : ""}. Você pode aguardar ou clicar em <strong>Tentar reconectar</strong> agora.</p>`;
  } else {
    qrSection = `<p class="status-note">⏳ Aguardando QR Code... (se já existir sessão salva, o bot tenta reconectar sem QR)</p>`;
  }

  const disconnectSummaryParts = [];
  if (lastDisconnectCode) {
    disconnectSummaryParts.push(`Código ${lastDisconnectCode}`);
  }
  if (lastDisconnectReason) {
    disconnectSummaryParts.push(lastDisconnectReason);
  }
  const disconnectSummary = disconnectSummaryParts.length > 0
    ? disconnectSummaryParts.join(" — ")
    : "Nenhuma desconexão recente";

  const disabledAttr = isResetting ? " disabled" : "";
  const actionButtons = connected
    ? `<button type="button" class="btn btn-danger-outline" data-action="reset"${disabledAttr}>Desconectar / Trocar número</button>`
    : [
        `<button type="button" class="btn btn-danger" data-action="reset"${disabledAttr}>Apagar sessão antiga e gerar novo QR</button>`,
        `<button type="button" class="btn btn-secondary" data-action="reconnect"${disabledAttr}>Tentar reconectar</button>`,
      ].join("\n      ");

  return `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<noscript><meta http-equiv="refresh" content="5"></noscript>
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>G_aBot — Pareamento WhatsApp</title>
<style>
*,*::before,*::after{box-sizing:border-box}
html,body{margin:0;padding:0;max-width:100%;overflow-x:hidden}
body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#0d1117;color:#e6edf3;line-height:1.5;padding:1.25rem .875rem}
.container{width:100%;max-width:520px;margin:0 auto}
.card{background:#161b22;border:1px solid #30363d;border-radius:14px;padding:1.25rem;box-shadow:0 8px 24px rgba(0,0,0,.35)}
header{text-align:center;margin-bottom:1rem}
h1{margin:0 0 .65rem;font-size:1.35rem;font-weight:700;color:#f0f6fc}
.badge{display:inline-block;padding:.35rem .75rem;border-radius:999px;font-size:.875rem;font-weight:600;max-width:100%;word-break:break-word}
.badge-ok{background:#123320;color:#56d364;border:1px solid #238636}
.badge-info{background:#102a43;color:#79c0ff;border:1px solid #1f6feb}
.badge-warn{background:#342608;color:#e3b341;border:1px solid #9e6a03}
.badge-danger{background:#3d1319;color:#ff7b72;border:1px solid #da3633}
.qr-section{text-align:center;margin:1rem 0}
.qr-box{display:inline-block;max-width:100%;background:#fff;padding:10px;border-radius:12px}
img{display:block;margin:0 auto;background:#fff;padding:8px;border-radius:8px;max-width:100%;height:auto;box-sizing:border-box}
.status-note{margin:.75rem 0 .25rem;color:#e6edf3;font-size:.95rem;word-break:break-word}
.meta-note{margin:.25rem 0 0;color:#8b949e;font-size:.82rem;word-break:break-word}
.diagnostics{margin:1rem 0;padding:.875rem;background:#0d1117;border:1px solid #21262d;border-radius:10px;text-align:left;font-size:.875rem}
.diag-row{display:flex;justify-content:space-between;align-items:flex-start;gap:.75rem;padding:.35rem 0;border-bottom:1px solid #21262d}
.diag-row:last-child{border-bottom:none;padding-bottom:0}
.diag-row:first-child{padding-top:0}
.diag-label{color:#8b949e;flex:0 0 auto}
.diag-value{color:#e6edf3;font-weight:600;text-align:right;word-break:break-word;min-width:0}
.actions{display:flex;flex-direction:column;gap:.65rem;margin-top:1rem}
.btn{width:100%;min-height:44px;padding:.7rem 1rem;border-radius:10px;font-size:.95rem;font-weight:600;cursor:pointer;border:1px solid transparent;transition:opacity .15s ease,background .15s ease}
.btn:focus-visible{outline:2px solid #58a6ff;outline-offset:2px}
.btn:disabled{opacity:.55;cursor:not-allowed}
.btn-danger{background:#da3633;color:#fff;border-color:#f85149}
.btn-danger:hover:not(:disabled){background:#b62324}
.btn-danger-outline{background:transparent;color:#ff7b72;border-color:#da3633}
.btn-danger-outline:hover:not(:disabled){background:#3d1319}
.btn-secondary{background:#21262d;color:#f0f6fc;border-color:#30363d}
.btn-secondary:hover:not(:disabled){background:#30363d}
.feedback{margin-top:.85rem;padding:.75rem .9rem;border-radius:10px;font-size:.875rem;text-align:left;word-break:break-word;display:none}
.feedback.is-visible{display:block}
.feedback.is-info{background:#102a43;color:#79c0ff;border:1px solid #1f6feb}
.feedback.is-ok{background:#123320;color:#56d364;border:1px solid #238636}
.feedback.is-error{background:#3d1319;color:#ff7b72;border:1px solid #da3633}
.hint{margin-top:.85rem;color:#8b949e;font-size:.78rem;text-align:center}
@media(min-width:520px){body{padding:2rem 1rem}.card{padding:1.5rem}.actions{flex-direction:row}.btn{flex:1 1 0}}
</style>
</head>
<body>
<main class="container">
  <section class="card" aria-label="Status e manutenção da sessão WhatsApp">
    <header>
      <h1>G_aBot — Pareamento WhatsApp</h1>
      <span class="badge ${badgeClass}">${escapeHtml(badgeText)}</span>
    </header>
    <div class="qr-section">
      ${qrSection}
    </div>
    <section class="diagnostics" aria-label="Diagnóstico da conexão">
      <div class="diag-row">
        <span class="diag-label">Tentativas falhas de reconexão:</span>
        <span class="diag-value">${failedAttempts}</span>
      </div>
      <div class="diag-row">
        <span class="diag-label">Última desconexão:</span>
        <span class="diag-value">${escapeHtml(disconnectSummary)}</span>
      </div>
      ${lastDisconnectAt ? `<div class="diag-row"><span class="diag-label">Horário da última queda:</span><span class="diag-value">${escapeHtml(formatDisplayTimestamp(lastDisconnectAt))}</span></div>` : ""}
      ${nextRetryAt && !connected ? `<div class="diag-row"><span class="diag-label">Próxima tentativa automática:</span><span class="diag-value">${escapeHtml(formatDisplayTimestamp(nextRetryAt))}</span></div>` : ""}
      ${waVersion ? `<div class="diag-row"><span class="diag-label">Versão WA:</span><span class="diag-value">${escapeHtml(waVersionSource ? `${waVersion} (${waVersionSource})` : waVersion)}</span></div>` : ""}
      ${state.lastConnectedAt ? `<div class="diag-row"><span class="diag-label">Última conexão OK:</span><span class="diag-value">${escapeHtml(formatDisplayTimestamp(state.lastConnectedAt))}</span></div>` : ""}
    </section>
    <div class="actions">
      ${actionButtons}
    </div>
    <div id="action-feedback" class="feedback" role="status" aria-live="polite"></div>
    <p class="hint">Resetar a sessão apaga apenas as credenciais do WhatsApp. Ofertas, cupons, filtros e grupos são preservados.</p>
  </section>
</main>
<script>
(function () {
  var REFRESH_MS = 5000;
  var actionInFlight = false;
  var refreshTimer = null;
  var buttons = Array.prototype.slice.call(document.querySelectorAll("[data-action]"));
  var feedbackEl = document.getElementById("action-feedback");

  function scheduleRefresh(delayMs) {
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = setTimeout(function () {
      if (!actionInFlight) window.location.reload();
    }, typeof delayMs === "number" ? delayMs : REFRESH_MS);
  }

  function showFeedback(kind, message) {
    if (!feedbackEl) return;
    feedbackEl.className = "feedback is-visible is-" + kind;
    feedbackEl.textContent = message;
  }

  function setBusy(busy, activeBtn, label) {
    actionInFlight = busy;
    buttons.forEach(function (btn) {
      btn.disabled = busy;
      if (busy && btn === activeBtn) {
        btn.setAttribute("data-orig-label", btn.textContent);
        btn.textContent = label;
      } else if (!busy && btn.getAttribute("data-orig-label")) {
        btn.textContent = btn.getAttribute("data-orig-label");
        btn.removeAttribute("data-orig-label");
      }
    });
  }

  function getAuthHeaders() {
    var params = new URLSearchParams(window.location.search);
    var token = params.get("token") || "";
    var headers = { "Content-Type": "application/json" };
    if (token) headers.Authorization = "Bearer " + token;
    return headers;
  }

  buttons.forEach(function (btn) {
    btn.addEventListener("click", function () {
      if (actionInFlight) return;
      var action = btn.getAttribute("data-action");
      if (refreshTimer) {
        clearTimeout(refreshTimer);
        refreshTimer = null;
      }

      if (action === "reset") {
        var confirmed = window.confirm(
          "Deseja apagar a sessão atual do WhatsApp e gerar um novo QR Code? Ofertas, cupons e grupos serão mantidos."
        );
        if (!confirmed) {
          scheduleRefresh();
          return;
        }
      }

      var endpoint = action === "reset" ? "/api/whatsapp/reset-session" : "/api/whatsapp/reconnect";
      var busyLabel = action === "reset" ? "Resetando sessão..." : "Reconectando...";
      setBusy(true, btn, busyLabel);
      showFeedback("info", action === "reset" ? "Limpando sessão antiga e solicitando novo QR Code..." : "Solicitando nova tentativa de reconexão...");

      fetch(endpoint, {
        method: "POST",
        headers: getAuthHeaders(),
        body: "{}",
      })
        .then(function (res) {
          return res.json().catch(function () { return {}; }).then(function (data) {
            return { ok: res.ok, status: res.status, data: data };
          });
        })
        .then(function (result) {
          if (result.ok) {
            showFeedback("ok", (result.data && result.data.message) || "Operação concluída! Atualizando página...");
            setTimeout(function () { window.location.reload(); }, 1200);
            return;
          }
          var errMsg = (result.data && result.data.error) || ("Erro HTTP " + result.status);
          showFeedback("error", errMsg);
          setBusy(false, btn);
          scheduleRefresh();
        })
        .catch(function (err) {
          showFeedback("error", "Falha de comunicação com o servidor: " + (err && err.message ? err.message : "erro desconhecido"));
          setBusy(false, btn);
          scheduleRefresh();
        });
    });
  });

  scheduleRefresh();
})();
</script>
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
  qrSecret = "",
  checkDatabase = () => ({ ok: true, latencyMs: 0 }),
  getWhatsappState = () => ({
    connected: false,
    loggedOut: false,
    paused: false,
    needsManualReset: false,
    inCooldown: false,
    cooldownAttempt: 0,
    nextRetryAt: null,
    waVersion: null,
    waVersionSource: null,
    isResetting: false,
    reconnectAttempt: 0,
    failedReconnectAttempts: 0,
    recentDisconnects3m: 0,
    lastConnectedAt: null,
    lastDisconnectedAt: null,
    lastDisconnectAt: null,
    lastDisconnectCode: null,
    lastDisconnectReason: null,
  }),
  resetWhatsappSession = async () => ({
    ok: false,
    statusCode: 503,
    error: "Controlador WhatsApp indisponivel para reset.",
  }),
  reconnectWhatsapp = async () => ({
    ok: false,
    statusCode: 503,
    error: "Controlador WhatsApp indisponivel para reconexao.",
  }),
  sendAdminMessage = async () => ({ ok: false, error: "not_initialized" }),
  sendDirectMessage = async () => ({ ok: false, error: "not_initialized" }),
  sendSommelierResult = async () => ({ ok: false, error: "not_initialized" }),
  sommelierConfig = null,
  onSommelierResult = null,
  sommelierDeliveries = createDeliveryDeduper(),
  // Acoplado ao tool-sommelier (deliverWebhook: 3 tentativas x 10s, backoff 1s e 4s): a 2a tentativa chega em ~11s
  // e a 3a em ~24s. O timeout precisa estourar entre elas (< ~24s) para a 3a tentativa encontrar a falha e reenviar.
  sommelierSendTimeoutMs = 20000,
  getQrState = () => ({ qr: null, updatedAt: null }),
  supabaseConfigured = false,
} = {}) {
  let sessionActionInFlight = null;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://localhost");
    const pathname = url.pathname;

    // 0. Pareamento WhatsApp: QR Code como pagina HTML e PNG.
    //    Protegido opcionalmente por GABOT_QR_TOKEN (desacoplado de GABOT_WEBHOOK_SECRET).
    if (req.method === "GET" && (pathname === "/qr" || pathname === "/qr.png")) {
      const token = extractRequestToken(req, url);
      if (qrSecret && !verifyBearerSecret(token, qrSecret)) {
        return sendJson(res, 401, {
          ok: false,
          error: "Informe o GABOT_QR_TOKEN via ?token= ou Authorization: Bearer.",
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

    // 0b. Manutencao de sessao WhatsApp via web (/qr): reset e reconexao manual
    if (
      req.method === "POST" &&
      (pathname === "/api/whatsapp/reset-session" || pathname === "/api/whatsapp/reconnect")
    ) {
      const token = extractRequestToken(req, url);
      if (qrSecret && !verifyBearerSecret(token, qrSecret)) {
        return sendJson(res, 401, {
          ok: false,
          error: "Informe o GABOT_QR_TOKEN via ?token= ou Authorization: Bearer.",
        });
      }

      const actionName = pathname === "/api/whatsapp/reset-session" ? "reset" : "reconnect";
      if (sessionActionInFlight) {
        return sendJson(res, 409, {
          ok: false,
          inProgress: true,
          error: `Operação '${sessionActionInFlight}' já está em andamento. Aguarde a conclusão.`,
        });
      }

      sessionActionInFlight = actionName;
      try {
        const result =
          actionName === "reset"
            ? await resetWhatsappSession()
            : await reconnectWhatsapp();

        if (!result || result.ok === false) {
          const status = result?.statusCode || (result?.inProgress ? 409 : 503);
          return sendJson(res, status, {
            ok: false,
            ...(result?.inProgress ? { inProgress: true } : {}),
            error: result?.error || "Nao foi possivel concluir a operacao na sessao WhatsApp.",
            ...(result?.session ? { session: result.session } : {}),
          });
        }

        return sendJson(res, 200, {
          ok: true,
          action: actionName,
          message: result.message || "Operacao concluida com sucesso.",
          ...(result.alreadyConnected ? { alreadyConnected: true } : {}),
          ...(result.epoch !== undefined ? { epoch: result.epoch } : {}),
          session: result.session || getWhatsappState() || {},
        });
      } catch (err) {
        return sendJson(res, 500, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        sessionActionInFlight = null;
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
            paused: Boolean(wpp.paused),
            needsManualReset: Boolean(wpp.needsManualReset),
            inCooldown: Boolean(wpp.inCooldown),
            cooldownAttempt: wpp.cooldownAttempt ?? 0,
            nextRetryAt: wpp.nextRetryAt ?? null,
            waVersion: wpp.waVersion ?? null,
            waVersionSource: wpp.waVersionSource ?? null,
            isResetting: Boolean(wpp.isResetting),
            reconnectAttempt: wpp.reconnectAttempt ?? 0,
            failedReconnectAttempts: wpp.failedReconnectAttempts ?? 0,
            recentDisconnects3m: wpp.recentDisconnects3m ?? 0,
            lastConnectedAt: wpp.lastConnectedAt ?? null,
            lastDisconnectedAt: wpp.lastDisconnectedAt ?? null,
            lastDisconnectAt: wpp.lastDisconnectAt ?? wpp.lastDisconnectedAt ?? null,
            lastDisconnectCode: wpp.lastDisconnectCode ?? null,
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

      const quoted = {
        messageId,
        participant: typeof meta.requester === "string" ? meta.requester : undefined,
        text: typeof meta.quotedText === "string" ? meta.quotedText : "",
      };
      // Chave calculada so apos assinatura + ticket validos: payload forjado nao envenena o dedupe.
      // A funcao nunca lanca: reentregas que aguardam a entrega em andamento recebem o mesmo status.
      const { duplicate, result: outcome } = await sommelierDeliveries.run(deliveryKey(payload, chatId, messageId), async () => {
        // Timeout proprio: um envio travado nao pode prender as reentregas do sommelier (3 x 10s) e perder o
        // veredito. Estourou -> 503 sem memorizar, e a proxima tentativa envia de novo (prefere duplicar a perder).
        let timer;
        const timeout = new Promise((resolve) => {
          timer = setTimeout(() => resolve({ ok: false, error: "Timeout ao enviar no WhatsApp." }), sommelierSendTimeoutMs);
          timer.unref?.();
        });
        try {
          const sent = await Promise.race([sendSommelierResult(chatId, buildResultText(payload), quoted), timeout]);
          if (!sent || sent.ok === false) {
            return { ok: false, status: 503, error: sent?.error || "Cliente WhatsApp indisponivel." };
          }
        } catch (err) {
          return { ok: false, status: 502, error: err instanceof Error ? err.message : String(err) };
        } finally {
          clearTimeout(timer);
        }
        if (typeof onSommelierResult === "function") {
          // Pos-entrega, uma unica vez por job e nao bloqueante: falhas aqui (ex.: GitHub) nunca afetam a resposta.
          void Promise.resolve()
            .then(() => onSommelierResult(payload, { chatId, quoted }))
            .catch((err) => console.warn("[Sommelier] Pos-processamento falhou:", err?.message || err));
        }
        return { ok: true, status: 200 };
      });
      if (!outcome.ok) return sendJson(res, outcome.status, { ok: false, error: outcome.error });
      return sendJson(res, 200, duplicate ? { ok: true, delivered: true, duplicate: true } : { ok: true, delivered: true });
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
