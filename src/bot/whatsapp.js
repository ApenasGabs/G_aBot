import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  WAMessageStubType,
} from "@whiskeysockets/baileys";
import { clearSqliteAuthState, useSqliteAuthState } from "./sqliteAuthState.js";
import { createWaVersionResolver, formatWaVersion } from "./waVersionResolver.js";
import { createBaileysLogger } from "./baileysLogger.js";
import fs from "node:fs";
import path from "node:path";
import qrcode from "qrcode-terminal";
import { BOT_CONFIG, SOMMELIER_CONFIG } from "../config.js";
import { clearPendingQr, setPendingQr } from "../services/qrState.js";
import { createRateLimiter, handleSommelierMessage, isSommelierGroup } from "../services/sommelier.js";
import {
  detectStoreFromText,
  extractCoupons,
} from "../services/couponExtractor.js";
import { logGroupMessage, logUserMessage, logExtractionTelemetry } from "../services/messageLogger.js";
import { createDispatchQueue } from "../utils/queue.js";
import {
  createOfferHash,
  detectMessageType,
  extractMessageText,
  normalizeText,
} from "../utils/text.js";
import { handlePrivateCommand } from "./commands.js";
import { buildCouponAlertMessage } from "./couponAlertMessage.js";
import { findMatches } from "./matching.js";
import { handleUnmappedPrivateMessage } from "./unmappedMessageHandler.js";

const baileysLogger = createBaileysLogger({ level: "warn" });

const RECONNECT_BASE_DELAY_MS = 5000;
const RECONNECT_MAX_DELAY_MS = 120000;
const FAST_RECONNECT_DELAY_MS = 2000;
const COOLDOWN_DELAYS_MS = [60_000, 120_000, 300_000, 600_000];
const COOLDOWN_JITTER_RATIO = 0.1;
const CIPHERTEXT_STUB_TYPE = WAMessageStubType?.CIPHERTEXT ?? 2;
const PRIVATE_CIPHERTEXT_MAX_AGE_SECONDS = 120;
const PRIVATE_CIPHERTEXT_COOLDOWN_MS = 5 * 60 * 1000;

export const PRIVATE_SESSION_RECOVERY_MESSAGE = [
  "⚠️ Recebi sua mensagem, mas o WhatsApp ainda estava sincronizando a criptografia desta nova conversa.",
  "",
  "Por favor, envie seu comando novamente (ex: *menu* ou */*).",
].join("\n");

/**
 * Trata stubs `CIPHERTEXT` em conversas privadas 1:1 quando um novo contato envia
 * mensagem sem sessão Signal estabelecida com o companion device (e o aparelho
 * principal não responde ao Placeholder Resend PDO).
 *
 * Força `assertSessions` e envia um aviso único (com cooldown por contato), o que
 * estabelece imediatamente a sessão Signal de saída/entrada com o remetente.
 *
 * @param {Object} options
 * @returns {Promise<{ recovered: boolean, reason?: string, targetJid?: string }>}
 */
export const handlePrivateCiphertextStub = async ({
  msg,
  chatId,
  client,
  logsUsersDir,
  cooldownMap,
  cooldownMs = PRIVATE_CIPHERTEXT_COOLDOWN_MS,
  maxAgeSeconds = PRIVATE_CIPHERTEXT_MAX_AGE_SECONDS,
  nowMs = Date.now(),
}) => {
  if (!msg || msg.key?.fromMe || msg.message) {
    return { recovered: false, reason: "not_stub" };
  }

  if (msg.messageStubType !== CIPHERTEXT_STUB_TYPE) {
    return { recovered: false, reason: "not_ciphertext" };
  }

  const normalizedChatId = String(chatId || msg.key?.remoteJid || "").trim();
  if (
    !normalizedChatId ||
    normalizedChatId.endsWith("@g.us") ||
    normalizedChatId.endsWith("@broadcast") ||
    normalizedChatId.endsWith("@newsletter")
  ) {
    return { recovered: false, reason: "not_private" };
  }

  const rawTs = msg.messageTimestamp;
  const msgTsSeconds = typeof rawTs === "number" ? rawTs : Number(rawTs);
  if (Number.isFinite(msgTsSeconds) && msgTsSeconds > 0) {
    const ageSeconds = Math.floor(nowMs / 1000) - msgTsSeconds;
    if (ageSeconds > maxAgeSeconds) {
      return { recovered: false, reason: "stale_message" };
    }
  }

  if (cooldownMap instanceof Map) {
    for (const [jid, ts] of cooldownMap.entries()) {
      if (nowMs - ts >= cooldownMs) {
        cooldownMap.delete(jid);
      }
    }
    const lastAttempt = cooldownMap.get(normalizedChatId);
    if (typeof lastAttempt === "number" && nowMs - lastAttempt < cooldownMs) {
      return { recovered: false, reason: "cooldown" };
    }
    cooldownMap.set(normalizedChatId, nowMs);
  }

  const altJid = String(msg.key?.remoteJidAlt || "").trim();
  const candidateJids = [normalizedChatId, altJid].filter(
    (jid, idx, arr) =>
      Boolean(jid) &&
      !jid.endsWith("@g.us") &&
      !jid.endsWith("@broadcast") &&
      !jid.endsWith("@newsletter") &&
      arr.indexOf(jid) === idx,
  );

  if (typeof client?.assertSessions === "function" && candidateJids.length > 0) {
    try {
      await client.assertSessions(candidateJids, true);
    } catch (assertErr) {
      console.warn(
        `[SESSION RECOVERY] Falha parcial em assertSessions para ${normalizedChatId}: ${assertErr.message}`,
      );
    }
  }

  let deliveredJid = null;
  let lastSendError = null;
  for (const targetJid of candidateJids) {
    try {
      await client.sendMessage(targetJid, { text: PRIVATE_SESSION_RECOVERY_MESSAGE });
      deliveredJid = targetJid;
      break;
    } catch (sendErr) {
      lastSendError = sendErr;
    }
  }

  if (!deliveredJid) {
    console.warn(
      `[SESSION RECOVERY] Nao foi possivel enviar aviso de recuperacao para ${normalizedChatId}: ${lastSendError?.message || "erro desconhecido"}`,
    );
    return { recovered: false, reason: "send_failed" };
  }

  console.warn(
    `[SESSION RECOVERY] Sessao Signal renegociada e aviso enviado para ${deliveredJid} (stubParams=${JSON.stringify(msg.messageStubParameters || [])})`,
  );

  if (logsUsersDir) {
    await logUserMessage(logsUsersDir, {
      userId: deliveredJid,
      userName: msg.pushName || null,
      direction: "out",
      context: "session_recovery",
      messageType: "text",
      text: PRIVATE_SESSION_RECOVERY_MESSAGE,
    }).catch(() => {});
  }

  return { recovered: true, targetJid: deliveredJid };
}

const formatCurrencyBRL = (cents) => {
  if (!Number.isFinite(cents) || cents <= 0) return "R$ 0,00";
  return new Intl.NumberFormat("pt-BR", {
    style: "currency",
    currency: "BRL",
  }).format(cents / 100);
};

const connLog = (message, ...args) => {
  const ts = new Date().toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" });
  console.log(`[CONN ${ts}] ${message}`, ...args);
};



/**
 * Calcula delay de reconexão com backoff exponencial
 *
 * @param {number} attempt - Número da tentativa (0-based)
 * @returns {number} Delay em ms
 */
const getReconnectDelay = (attempt) => {
  return Math.min(RECONNECT_BASE_DELAY_MS * Math.pow(2, attempt), RECONNECT_MAX_DELAY_MS);
};

/**
 * Calcula delay de cooldown progressivo (ex: 1min -> 2min -> 5min -> teto 10min)
 * com jitter positivo opcional para evitar thundering herd.
 *
 * @param {number} cooldownIndex - Indice 0-based do ciclo de cooldown
 * @param {number[]} delaysMs - Tabela de delays em ms
 * @param {number} jitterRatio - Fracao de jitter (0..0.5)
 * @param {() => number} randomFn - Gerador [0, 1)
 * @returns {number} Delay em ms
 */
const getCooldownDelay = (
  cooldownIndex,
  delaysMs = COOLDOWN_DELAYS_MS,
  jitterRatio = COOLDOWN_JITTER_RATIO,
  randomFn = Math.random,
) => {
  const validDelays = Array.isArray(delaysMs)
    ? delaysMs.filter((value) => Number.isFinite(value) && value >= 0)
    : [];
  const schedule = validDelays.length > 0 ? validDelays : COOLDOWN_DELAYS_MS;
  const idx = Math.max(0, Math.min(cooldownIndex, schedule.length - 1));
  const baseDelay = schedule[idx];
  const clampedRatio = Number.isFinite(jitterRatio)
    ? Math.max(0, Math.min(jitterRatio, 0.5))
    : 0;
  const rawRandom = typeof randomFn === "function" ? Number(randomFn()) : 0;
  const clampedRandom = Number.isFinite(rawRandom)
    ? Math.max(0, Math.min(rawRandom, 1))
    : 0;
  return baseDelay + Math.round(baseDelay * clampedRatio * clampedRandom);
};

/**
 * Mapeia status code do Baileys para descrição legível
 *
 * @param {number} code - Status code
 * @returns {string} Descrição
 */
export const describeStatusCode = (code) => {
  const descriptions = {
    [DisconnectReason.loggedOut]: "Sessão deslogada pelo WhatsApp (401)",
    403: "Acesso negado / sessão rejeitada pelo WhatsApp (403)",
    405: "Conexão rejeitada pelo servidor WhatsApp (405)",
    [DisconnectReason.connectionClosed]: "Conexão fechada (428)",
    [DisconnectReason.connectionLost]: "Conexão perdida (408)",
    [DisconnectReason.connectionReplaced]: "Conexão substituída por outro dispositivo (440)",
    [DisconnectReason.timedOut]: "Timeout de conexão (408)",
    [DisconnectReason.badSession]: "Sessão inválida (500)",
    [DisconnectReason.restartRequired]: "Restart obrigatório (515)",
    [DisconnectReason.multideviceMismatch]: "Incompatibilidade de multi-device (411)",
  };
  if (code === null || code === undefined) {
    return "Desconexão sem código informado";
  }
  return descriptions[code] || `Código desconhecido (${code})`;
};

export async function initWhatsappBot({
  repo,
  db,
  authDir,
  logsGroupsDir,
  logsUsersDir,
  devpediaPublisher = null,
  devpediaFlow = null,
  onDevpediaPublished = null,
  onSommelierReaction = null,
  createSocket = makeWASocket,
  fetchVersion = null,
  fetchWaWebVersion = fetchLatestWaWebVersion,
  fetchBaileysVersion = fetchLatestBaileysVersion,
  authStateFactory = useSqliteAuthState,
  clearAuthState = clearSqliteAuthState,
  onQrGenerated = (qr) => qrcode.generate(qr, { small: true }),
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  startupWaitMs = 30000,
  maxRecentDisconnects = 3,
  recentDisconnectWindowMs = 180000,
  cooldownDelaysMs = COOLDOWN_DELAYS_MS,
  cooldownJitterRatio = COOLDOWN_JITTER_RATIO,
  randomFn = Math.random,
  onControllerReady = null,
}) {
  let client = null;
  let connectionEpoch = 0;
  let reconnectTimer = null;
  let adminNotifyTimer = null;
  let operationInFlight = null;
  let isResetting = false;
  let disposed = false;

  const versionResolver = createWaVersionResolver({
    db,
    fetchWaWebVersion,
    fetchBaileysVersion,
    legacyFetchVersion: fetchVersion,
    logger: (message) => connLog(message),
  });

  const sommelierLimiter = createRateLimiter({
    max: SOMMELIER_CONFIG.rateLimitMax,
    windowMs: SOMMELIER_CONFIG.rateLimitWindowMs,
  });
  let sommelierGroupId = SOMMELIER_CONFIG.groupId || "";
  let ready = false;
  let loggedOut = false;
  let paused = false;
  let needsManualReset = false;
  let inCooldown = false;
  let cooldownAttempt = 0;
  let nextRetryAt = null;
  let waVersion = null;
  let waVersionSource = null;
  let reconnectAttempt = 0;
  let failedReconnectAttempts = 0;
  let lastConnectedAt = null;
  let lastDisconnectedAt = null;
  let lastDisconnectCode = null;
  let lastDisconnectReason = null;
  let connectedJid = null;
  const disconnectTimestamps = [];
  const groupNameCache = new Map();
  const privateUserNameCache = new Map();
  const ciphertextRecoveryCooldowns = new Map();

  const cancelTimers = () => {
    if (reconnectTimer !== null) {
      clearTimeoutFn(reconnectTimer);
      reconnectTimer = null;
    }
    nextRetryAt = null;
    if (adminNotifyTimer !== null) {
      clearTimeoutFn(adminNotifyTimer);
      adminNotifyTimer = null;
    }
  };

  const teardownSocket = (sock) => {
    if (!sock) return;
    try {
      if (typeof sock.ev?.removeAllListeners === "function") {
        sock.ev.removeAllListeners("connection.update");
        sock.ev.removeAllListeners("creds.update");
        sock.ev.removeAllListeners("messages.upsert");
        sock.ev.removeAllListeners("messages.reaction");
      }
    } catch (err) {
      connLog(`Aviso ao remover listeners do socket antigo: ${err?.message || err}`);
    }

    try {
      if (typeof sock.end === "function") {
        sock.end(new Error("session_superseded"));
      }
    } catch (err) {
      connLog(`Aviso ao encerrar socket antigo via end(): ${err?.message || err}`);
    }

    try {
      if (typeof sock.ws?.close === "function") {
        sock.ws.close();
      }
    } catch (err) {
      connLog(`Aviso ao fechar WebSocket antigo: ${err?.message || err}`);
    }
  };

  const removeCrashLoopFlag = () => {
    if (!authDir) return;
    try {
      const flagPath = path.join(authDir, "loop_crash.flag");
      if (fs.existsSync(flagPath)) {
        fs.unlinkSync(flagPath);
      }
    } catch (err) {
      connLog(`Aviso ao remover loop_crash.flag: ${err?.message || err}`);
    }
  };

  const getSessionStatus = () => {
    const now = Date.now();
    const recentDisconnects3m = disconnectTimestamps.filter(
      (ts) => now - ts <= recentDisconnectWindowMs,
    ).length;
    return {
      connected: ready,
      loggedOut,
      paused,
      needsManualReset,
      inCooldown,
      cooldownAttempt,
      nextRetryAt,
      waVersion,
      waVersionSource,
      isResetting,
      operationInFlight,
      connectionEpoch,
      connectedJid,
      reconnectAttempt,
      reconnectAttempts: reconnectAttempt,
      failedReconnectAttempts,
      recentDisconnects3m,
      lastConnectedAt,
      lastDisconnectedAt,
      lastDisconnectAt: lastDisconnectedAt,
      lastDisconnectCode,
      lastDisconnectReason,
    };
  };

  const scheduleReconnectOrPause = ({ myEpoch, statusCode }) => {
    if (disposed || myEpoch !== connectionEpoch) return;

    const now = Date.now();
    disconnectTimestamps.push(now);
    while (
      disconnectTimestamps.length > 0 &&
      now - disconnectTimestamps[0] > recentDisconnectWindowMs
    ) {
      disconnectTimestamps.shift();
    }

    const shouldUseCooldown = inCooldown || disconnectTimestamps.length >= maxRecentDisconnects;
    let delay;

    if (shouldUseCooldown) {
      const enteringCooldown = !inCooldown;
      inCooldown = true;
      paused = false;
      needsManualReset = false;
      delay = getCooldownDelay(
        cooldownAttempt,
        cooldownDelaysMs,
        cooldownJitterRatio,
        randomFn,
      );
      cooldownAttempt += 1;
      reconnectAttempt += 1;
      nextRetryAt = new Date(now + delay).toISOString();

      if (enteringCooldown) {
        connLog(
          `⚠️ Rajada de falhas detectada (${disconnectTimestamps.length} falhas em ${Math.round(recentDisconnectWindowMs / 60000)}min). Entrando em cooldown (ciclo ${cooldownAttempt}): próxima tentativa automática em ${(delay / 1000).toFixed(0)}s (página /qr continua acessível).`,
        );
      } else {
        connLog(
          `⏳ Cooldown ativo (ciclo ${cooldownAttempt}) — próxima tentativa automática em ${(delay / 1000).toFixed(0)}s (página /qr continua acessível).`,
        );
      }
    } else {
      if (statusCode === DisconnectReason.connectionLost || statusCode === DisconnectReason.timedOut) {
        delay = FAST_RECONNECT_DELAY_MS;
      } else if (statusCode === DisconnectReason.restartRequired) {
        delay = getReconnectDelay(Math.min(reconnectAttempt, 2));
        connLog("Restart obrigatório detectado. Auth será recarregado na próxima tentativa.");
      } else if (statusCode === DisconnectReason.connectionReplaced) {
        delay = getReconnectDelay(3);
        connLog("Conexão substituída por outro dispositivo. Aguardando antes de reconectar.");
      } else {
        delay = getReconnectDelay(reconnectAttempt);
      }

      connLog(`Reconectando em ${(delay / 1000).toFixed(0)}s... (tentativa ${reconnectAttempt + 1})`);
      reconnectAttempt += 1;
      nextRetryAt = new Date(now + delay).toISOString();
    }

    const scheduledEpoch = myEpoch;
    reconnectTimer = setTimeoutFn(() => {
      reconnectTimer = null;
      nextRetryAt = null;
      if (disposed || scheduledEpoch !== connectionEpoch) return undefined;
      return connect().catch((err) => {
        connLog(`Erro inesperado na reconexão agendada: ${err?.message || err}`);
      });
    }, delay);
  };

  const connect = async (forcedEpoch = null) => {
    if (disposed) return { ok: false, disposed: true };

    const myEpoch = forcedEpoch ?? ++connectionEpoch;
    cancelTimers();

    const previousClient = client;
    client = null;
    ready = false;
    connectedJid = null;
    teardownSocket(previousClient);

    let authResult;
    let version;
    let resolvedVersionSource = null;
    try {
      authResult = await authStateFactory(db);
      if (disposed || myEpoch !== connectionEpoch) return { ok: false, stale: true };

      const versionInfo = await versionResolver.resolve();
      if (disposed || myEpoch !== connectionEpoch) return { ok: false, stale: true };
      version = versionInfo.version;
      resolvedVersionSource = versionInfo.source || null;
      waVersion = formatWaVersion(version);
      waVersionSource = resolvedVersionSource;
    } catch (err) {
      if (disposed || myEpoch !== connectionEpoch) return { ok: false, stale: true };
      failedReconnectAttempts += 1;
      lastDisconnectedAt = new Date().toISOString();
      lastDisconnectCode = err?.output?.statusCode ?? null;
      lastDisconnectReason = `Falha ao inicializar conexão: ${err?.message || "erro desconhecido"}`;
      connLog(`Erro ao preparar conexão (epoch ${myEpoch}): ${err?.message || err}`);
      scheduleReconnectOrPause({ myEpoch, statusCode: lastDisconnectCode });
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    const { state, saveCreds, clearState } = authResult;

    connLog(
      `Iniciando conexão (epoch ${myEpoch}, tentativa ${reconnectAttempt + 1}, versão WA: ${version.join(".")}${resolvedVersionSource ? ` [${resolvedVersionSource}]` : ""})`,
    );

    const sock = createSocket({
      auth: state,
      version,
      logger: baileysLogger,
      printQRInTerminal: false,
      markOnlineOnConnect: false,
      browser: BOT_CONFIG.browserIdentity,
      syncFullHistory: false,
      keepAliveIntervalMs: 30000,
      retryRequestDelayMs: 250,

      shouldIgnoreJid: (jid) => jid?.endsWith("@broadcast"),
      getMessage: async () => undefined,
    });

    if (disposed || myEpoch !== connectionEpoch) {
      teardownSocket(sock);
      return { ok: false, stale: true };
    }

    client = sock;

    // Verifica me.id ao invés de registered — registered fica false após desconexão longa
    const isNewDevice = !state.creds.me?.id;
    if (isNewDevice) {
      connLog("Device novo detectado. Escaneie o QR Code que aparecerá a seguir.");
    } else {
      connLog(`Sessão existente encontrada (${state.creds.me.id}). Reconectando...`);
    }

    const dispatchQueue = createDispatchQueue(async (job) => {
      if (disposed || myEpoch !== connectionEpoch || !ready || client !== sock) {
        return;
      }
      await sock.sendMessage(job.chatId, { text: job.text });

      await logUserMessage(logsUsersDir, {
        userId: job.chatId,
        userName: privateUserNameCache.get(job.chatId) ?? null,
        direction: "out",
        context: job.context ?? "offer_alert",
        messageType: "text",
        text: job.text,
      });

      console.log(`Alerta enviado para ${job.chatId}`);
    }, BOT_CONFIG.dispatchIntervalMs);

    sock.ev.on("creds.update", async (...args) => {
      if (disposed || myEpoch !== connectionEpoch) return;
      await saveCreds(...args);
    });

    sock.ev.on("connection.update", async (update) => {
      if (disposed || myEpoch !== connectionEpoch) return;

      const { connection, qr, lastDisconnect } = update;

      if (qr && !state.creds.me?.id) {
        setPendingQr(qr);
        connLog(
          `Escaneie o QR code com seu WhatsApp (ou abra http://<host>:${BOT_CONFIG.healthPort}/qr):`,
        );
        onQrGenerated(qr);
      }

      if (connection === "open" || connection === "close") {
        clearPendingQr();
      }

      if (connection === "open") {
        if (disposed || myEpoch !== connectionEpoch) return;
        ready = true;
        loggedOut = false;
        paused = false;
        needsManualReset = false;
        inCooldown = false;
        cooldownAttempt = 0;
        nextRetryAt = null;
        isResetting = false;
        reconnectAttempt = 0;
        failedReconnectAttempts = 0;
        disconnectTimestamps.length = 0;
        lastConnectedAt = new Date().toISOString();
        lastDisconnectCode = null;
        lastDisconnectReason = null;
        connectedJid = sock.user?.id || state.creds.me?.id || null;
        versionResolver.rememberConfirmedVersion(version);
        clearPendingQr();
        connLog("✅ Conexão estabelecida com sucesso");

        // Notifica grupo admin apenas em recuperacao de crash-loop (ou se ciclo rotineiro estiver explicitamente habilitado)
        if (BOT_CONFIG.adminGroupId) {
          const notifyEpoch = myEpoch;
          adminNotifyTimer = setTimeoutFn(async () => {
            adminNotifyTimer = null;
            if (disposed || notifyEpoch !== connectionEpoch || !ready || client !== sock) return;
            try {
              const timestamp = new Date().toLocaleString("pt-BR", {
                timeZone: "America/Sao_Paulo",
              });

              const flagPath = authDir ? path.join(authDir, "loop_crash.flag") : "";
              const recoveredFromCrashLoop = Boolean(flagPath && fs.existsSync(flagPath));

              if (recoveredFromCrashLoop) {
                fs.unlinkSync(flagPath);
                await sock.sendMessage(BOT_CONFIG.adminGroupId, {
                  text: `⚠️ Bot recuperado de um loop de falhas (reinício forçado pelo sistema após 3 quedas)\nHorário: ${timestamp}`,
                });
              } else if (BOT_CONFIG.notifyRoutineLifecycle) {
                await sock.sendMessage(BOT_CONFIG.adminGroupId, {
                  text: `✅ Bot online\nHorário: ${timestamp}\nVersão: gabot-ofertas v0.3.3`,
                });
              }
            } catch (error) {
              console.log(
                "Erro ao enviar notificação de inicialização:",
                error.message,
              );
            }
          }, 3000); // Aguarda 3s para garantir que está pronto
        }
      }

      if (connection === "close") {
        if (disposed || myEpoch !== connectionEpoch) return;
        ready = false;
        connectedJid = null;
        const statusCode = lastDisconnect?.error?.output?.statusCode ?? null;
        const errorMessage = lastDisconnect?.error?.message || "desconhecido";
        const isLoggedOut = statusCode === DisconnectReason.loggedOut;
        const shouldReconnect = !isLoggedOut;
        loggedOut = isLoggedOut;
        failedReconnectAttempts += 1;
        lastDisconnectedAt = new Date().toISOString();
        lastDisconnectCode = statusCode;
        lastDisconnectReason = describeStatusCode(statusCode);

        connLog(`Desconectado (epoch ${myEpoch}) | Status: ${lastDisconnectReason} | Motivo: ${errorMessage}`);

        // Notifica grupo admin sobre desconexão (só se for logout definitivo)
        if (BOT_CONFIG.adminGroupId && isLoggedOut) {
          try {
            const timestamp = new Date().toLocaleString("pt-BR", {
              timeZone: "America/Sao_Paulo",
            });
            await sock.sendMessage(BOT_CONFIG.adminGroupId, {
              text: `⚠️ Bot desconectado (logout)\nHorário: ${timestamp}\nStatus: ${describeStatusCode(statusCode)}`,
            });
          } catch (error) {
            console.log(
              "Erro ao enviar notificação de desconexão:",
              error.message,
            );
          }
          if (disposed || myEpoch !== connectionEpoch) return;
        }

        if (shouldReconnect) {
          scheduleReconnectOrPause({ myEpoch, statusCode });
        } else {
          paused = true;
          needsManualReset = true;
          inCooldown = false;
          cooldownAttempt = 0;
          cancelTimers();
          connLog("❌ Sessão deslogada pelo WhatsApp (401). Limpando credenciais e pausando reconexão automática para manter /qr acessível.");
          clearState();
          connLog("Acesse a página /qr para gerar um novo QR Code e parear novamente sem abrir o terminal.");
        }
      }
    });

    const getSelfJids = () => [connectedJid, sock.user?.id, sock.user?.lid].filter(Boolean);

    const resolveParticipantAlt = async (participant, participantAlt) => {
      if (participantAlt) return participantAlt;
      if (typeof participant === "string" && participant.endsWith("@lid")) {
        const resolver = sock.signalRepository?.lidMapping?.getPNForLID;
        if (typeof resolver === "function") {
          try {
            return (await resolver.call(sock.signalRepository.lidMapping, participant)) || "";
          } catch {
            return "";
          }
        }
      }
      return "";
    };

    sock.ev.on("messages.reaction", async (reactions) => {
      if (disposed || myEpoch !== connectionEpoch || client !== sock) return;
      if (!ready || typeof onSommelierReaction !== "function" || !Array.isArray(reactions)) return;
      for (const item of reactions) {
        if (disposed || myEpoch !== connectionEpoch || client !== sock) break;
        const targetKey = item?.key;
        const reaction = item?.reaction;
        const chatId = targetKey?.remoteJid || reaction?.key?.remoteJid || "";
        const targetMessageId = targetKey?.id || "";
        if (!chatId || !targetMessageId) continue;
        const participant = reaction?.key?.participant || "";
        const participantAlt = await resolveParticipantAlt(participant, reaction?.key?.participantAlt || "");
        void Promise.resolve(
          onSommelierReaction({
            chatId,
            targetMessageId,
            emoji: reaction?.text || "",
            participant,
            participantAlt,
            remoteJid: reaction?.key?.remoteJid || chatId,
            fromMe: Boolean(reaction?.key?.fromMe),
            selfJids: getSelfJids(),
          }),
        ).catch((err) => console.warn("[Sommelier] Falha ao tratar reacao:", err?.message || err));
      }
    });

    sock.ev.on("messages.upsert", async ({ messages, type }) => {
      if (disposed || myEpoch !== connectionEpoch || client !== sock) return;
      if (!ready) return;
      if (type !== "notify" && type !== "append") return;

      for (const msg of messages) {
        if (disposed || myEpoch !== connectionEpoch || client !== sock) break;

        if (msg.message?.reactionMessage?.key?.id && typeof onSommelierReaction === "function") {
          const reactionMsg = msg.message.reactionMessage;
          const reactionChatId = reactionMsg.key?.remoteJid || msg.key?.remoteJid || "";
          if (reactionChatId) {
            const participant = msg.key?.participant || "";
            const participantAlt = await resolveParticipantAlt(participant, msg.key?.participantAlt || "");
            void Promise.resolve(
              onSommelierReaction({
                chatId: reactionChatId,
                targetMessageId: reactionMsg.key.id,
                emoji: reactionMsg.text || "",
                participant,
                participantAlt,
                remoteJid: msg.key?.remoteJid || reactionChatId,
                fromMe: Boolean(msg.key?.fromMe),
                selfJids: getSelfJids(),
              }),
            ).catch((err) => console.warn("[Sommelier] Falha ao tratar reactionMessage:", err?.message || err));
          }
          continue;
        }

        if (msg.key?.fromMe) continue;

        const chatId = msg.key?.remoteJid ?? "";
        const isGroup = chatId.endsWith("@g.us");
        const isBroadcast = chatId.endsWith("@broadcast");
        const isNewsletter = chatId.endsWith("@newsletter");
        const isMonitoredChannel = isGroup || isNewsletter;
        const isPrivate = Boolean(chatId) && !isGroup && !isBroadcast && !isNewsletter;

        if (!msg.message) {
          if (isPrivate && msg.messageStubType === CIPHERTEXT_STUB_TYPE) {
            await handlePrivateCiphertextStub({
              msg,
              chatId,
              client,
              logsUsersDir,
              cooldownMap: ciphertextRecoveryCooldowns,
            });
          }
          continue;
        }

        if (isGroup && chatId !== BOT_CONFIG.adminGroupId) {
          const messageTimestamp = typeof msg.messageTimestamp === "number"
            ? msg.messageTimestamp
            : Number(msg.messageTimestamp);
          const nowSeconds = Math.floor(Date.now() / 1000);
          const MESSAGE_AGE_LIMIT_SECONDS = 60;

          if (nowSeconds - messageTimestamp > MESSAGE_AGE_LIMIT_SECONDS) {
            console.warn(
              `[AVISO] Mensagem antiga ignorada (grupo ${chatId}, atraso de ${nowSeconds - messageTimestamp}s)`
            );
            continue;
          }
        }

        const text = extractMessageText(msg.message).trim();
        if (!text) continue;

        try {
          if (isPrivate) {
            const senderName = msg.pushName || "Desconhecido";
            privateUserNameCache.set(chatId, senderName);

            await logUserMessage(logsUsersDir, {
              userId: chatId,
              userName: senderName,
              direction: "in",
              context: "private_message",
              messageType: detectMessageType(msg.message),
              text,
            });

            const sendPrivateReply = async (targetChatId, messageText) => {
              await client.sendMessage(targetChatId, { text: messageText });
              await logUserMessage(logsUsersDir, {
                userId: targetChatId,
                userName: privateUserNameCache.get(targetChatId) ?? senderName,
                direction: "out",
                context: "command_reply",
                messageType: "text",
                text: messageText,
              });
            };

            const resolveInviteGroupName = async (inviteCode) => {
              try {
                const info = await client.groupGetInviteInfo(inviteCode);
                return info?.subject || null;
              } catch {
                return null;
              }
            };

            const notifyAdminSuggestion = async ({
              suggestionId,
              userId,
              userName,
              groupLink,
              groupName,
              suggestionText,
              suggestionType,
            }) => {
              if (!BOT_CONFIG.adminGroupId) {
                console.log(
                  "BOT_ADMIN_GROUP_ID nao configurado. Sugestao salva sem notificacao ao admin.",
                );
                return;
              }

              let message;
              if (suggestionType === "general") {
                message = [
                  "💡 Nova sugestao geral",
                  `ID: s${suggestionId}`,
                  `Usuario: ${userName || "Desconhecido"}`,
                  `Contato: ${userId}`,
                  "",
                  `Sugestao: ${suggestionText}`,
                  "",
                  "Use: ok s" + suggestionId + " ou no s" + suggestionId,
                ].join("\n");
              } else {
                message = [
                  "🔗 Nova sugestao de grupo",
                  `ID: g${suggestionId}`,
                  `Usuario: ${userName || "Desconhecido"}`,
                  `Contato: ${userId}`,
                  `Nome do grupo: ${groupName || "Nao identificado"}`,
                  `Link: ${groupLink}`,
                  "",
                  "Use: ok g" + suggestionId + " ou no g" + suggestionId,
                ].join("\n");
              }

              await client.sendMessage(BOT_CONFIG.adminGroupId, {
                text: message,
              });
            };

            await handlePrivateCommand({
              client,
              repo,
              chatId,
              name: senderName,
              text,
              sendPrivateReply,
              resolveInviteGroupName,
              notifyAdminSuggestion,
              handleUnmappedPrivateMessage,
              handleAdminCommand: async (payload) => {
                const { handleAdminCommand } =
                  await import("./adminCommands.js");
                return handleAdminCommand(payload);
              },
            });
            continue;
          }

          if (!isMonitoredChannel) continue;

          const senderName = msg.pushName || "Desconhecido";
          const authorId = msg.key.participant || chatId;

          let groupName = groupNameCache.get(chatId) ?? chatId;
          if (!groupNameCache.has(chatId)) {
            try {
              if (isGroup) {
                const groupMeta = await client.groupMetadata(chatId);
                groupName = groupMeta.subject || chatId;
              } else {
                groupName = msg.pushName || chatId;
              }
              groupNameCache.set(chatId, groupName);
            } catch {
              groupName = chatId;
            }
          }

          await logGroupMessage(logsGroupsDir, {
            groupId: chatId,
            groupName,
            author: authorId,
            authorName: senderName,
            messageType: detectMessageType(msg.message),
            text,
          });

          // Grupo "Sommelier de ferramentas": repassa links ao tool-sommelier e nao entra no fluxo de ofertas
          if (isGroup && isSommelierGroup({ chatId, groupName }, SOMMELIER_CONFIG)) {
            sommelierGroupId = chatId;
            const quotedMsg = msg;
            void handleSommelierMessage({
              chatId,
              messageId: msg.key.id,
              authorId,
              text,
              reply: (replyText, opts = {}) =>
                client.sendMessage(
                  chatId,
                  { text: replyText, ...(opts?.mentions?.length ? { mentions: opts.mentions } : {}) },
                  { quoted: quotedMsg },
                ),
              config: SOMMELIER_CONFIG,
              limiter: sommelierLimiter,
              publisher: devpediaPublisher,
              publishFlow: devpediaFlow,
              onPublished: onDevpediaPublished,
            }).catch((err) => console.warn("[Sommelier] Falha ao tratar mensagem:", err?.message || err));
            continue;
          }

          // Processa comandos admin se for o grupo admin configurado
          if (BOT_CONFIG.adminGroupId && chatId === BOT_CONFIG.adminGroupId) {
            const textLower = text.toLowerCase().trim();
            console.log(`[ADMIN DEBUG] Mensagem no grupo admin: "${text}"`);
            console.log(
              `[ADMIN DEBUG] Admin Group ID configurado: ${BOT_CONFIG.adminGroupId}`,
            );
            console.log(`[ADMIN DEBUG] Chat ID atual: ${chatId}`);
            console.log(
              `[ADMIN DEBUG] IDs são iguais: ${chatId === BOT_CONFIG.adminGroupId}`,
            );

            const isAdminCommand =
              textLower.startsWith("/adm") ||
              textLower.startsWith("/admin") ||
              /^adm[0-9a-z]/.test(textLower) ||
              /^ok\s+/.test(textLower) ||
              /^no\s+/.test(textLower) ||
              textLower === "stats" ||
              textLower === "ia" ||
              textLower.startsWith("ia ") ||
              textLower === "sys" ||
              textLower.startsWith("sys ") ||
              textLower === "terminal" ||
              textLower.startsWith("terminal ") ||
              textLower === "logs" ||
              textLower === "gruposbot" ||
              textLower.startsWith(".");

            if (isAdminCommand) {
              console.log(
                `[ADMIN DEBUG] Comando admin detectado: "${textLower}"`,
              );
              const { handleAdminCommand } = await import("./adminCommands.js");
              await handleAdminCommand({
                client,
                repo,
                chatId,
                text,
              });
              console.log(`[ADMIN DEBUG] Comando admin processado com sucesso`);
              continue;
            } else {
              console.log(`[ADMIN DEBUG] Mensagem não é comando admin`);
            }
          } else if (BOT_CONFIG.adminGroupId) {
          } else {
            console.log(`[ADMIN DEBUG] BOT_ADMIN_GROUP_ID não configurado`);
          }

          // Extrair cupons da mensagem (com suporte a IA)
          const extractionResult = await extractCoupons(text, groupName);
          const {
            coupons,
            isExhausted,
            source,
            aiStore,
            summaryWithAI,
            summaryWithoutAI,
            telemetry,
          } = extractionResult;

          const detectedStore = detectStoreFromText(text, groupName, aiStore);

          if (coupons.length > 0) {

            
          // Salvar log estruturado
          await logExtractionTelemetry(logsGroupsDir, {
            groupId: chatId,
            groupName,
            text,
            source,
            detectedStore,
            coupons,
            telemetry
          });

            const allCouponInterests = repo.listAllCouponInterests();
            const contextNormalized = normalizeText(`${groupName} ${text}`);
            const normalizedDetectedStore = normalizeText(detectedStore);

            for (const rawCouponItem of coupons) {
              try {
                const couponItem =
                  typeof rawCouponItem === "string"
                    ? { code: rawCouponItem }
                    : rawCouponItem;

                if (!couponItem || !couponItem.code) {
                  continue;
                }

                const result = repo.upsertCoupon({
                  code: couponItem.code,
                  groupId: chatId,
                  groupName,
                  messageText: text ? text.substring(0, 500) : null,
                  isExhausted,
                  storeName: detectedStore,
                });

                if (result.skipped) {
                  continue;
                }

                // Dispara somente quando o cupom eh novo globalmente e ainda ativo
                if (!result.isNewGlobal || isExhausted) {
                  continue;
                }

                repo.incrementCouponStoreMetric(detectedStore, "detected", 1);

                const interestedUsers = allCouponInterests.filter((interest) => {
                  const byContext = contextNormalized.includes(
                    interest.store_normalized,
                  );
                  const byDetectedStore =
                    normalizedDetectedStore !== "loja nao identificada" &&
                    interest.store_normalized === normalizedDetectedStore;
                  return byContext || byDetectedStore;
                });

                if (interestedUsers.length > 0) {
                  repo.incrementCouponStoreMetric(detectedStore, "matched", 1);
                }

                for (const interest of interestedUsers) {
                  const couponAlert = buildCouponAlertMessage({
                    couponItem,
                    groupName,
                    detectedStore,
                    interestStoreName: interest.store_name,
                    alertMode: interest.alert_mode,
                  });

                  dispatchQueue.enqueue({
                    chatId: interest.user_id,
                    text: couponAlert,
                    context: "coupon_alert",
                  });
                }
              } catch (couponErr) {
                console.error("[WhatsApp] Erro ao processar cupom individual:", {
                  message: couponErr.message,
                  stack: couponErr.stack,
                  code: couponErr.code,
                  rawCouponItem,
                  chatId,
                });
              }
            }

            const storeAbbreviations = {
              "Mercado Livre": "ML",
              "Amazon": "AMZN",
              "Shopee": "SHP",
              "AliExpress": "ALI",
              "Magazine Luiza": "MGLU",
              "Casas Bahia": "CB",
              "Kabum": "KBM",
              "Loja nao identificada": "?",
              "Desconhecido": "?"
            };

            console.log("\n🛒 --- ÚLTIMOS CUPONS ---");
            repo.listRecentCoupons(5).forEach((c, i) => {
              const storeStr = storeAbbreviations[c.store_name] || c.store_name.substring(0, 4).toUpperCase();
              const firstSeen = new Date(c.first_seen_timestamp).toLocaleTimeString("pt-BR", { timeZone: "America/Sao_Paulo", hour: '2-digit', minute:'2-digit' });
              const lastSeen = new Date(c.last_seen_timestamp).toLocaleTimeString("pt-BR", { timeZone: "America/Sao_Paulo", hour: '2-digit', minute:'2-digit' });
              console.log(`${firstSeen}~${lastSeen} 🔥${c.mention_count}-${storeStr} ${c.code}`);
            });
            console.log("-------------------------\n");
          } else if (telemetry?.isFalsePositive) {
            repo.incrementCouponStoreMetric(detectedStore, "false_positive", 1);
          }

          const normalizedOfferText = normalizeText(text);
          if (!normalizedOfferText) continue;

          const hashId = createOfferHash(text);
          const isNewOffer = repo.markOfferAsProcessed(hashId);
          if (!isNewOffer) continue;

          const allKeywords = repo.listAllKeywords();
          const matches = findMatches(normalizedOfferText, allKeywords, text);
          if (matches.size === 0) continue;

          for (const [userId, terms] of matches.entries()) {
            const uniqueTerms = [
              ...new Set(
                terms.map((entry) => {
                  if (
                    Number.isFinite(entry.maxPriceCents) &&
                    entry.maxPriceCents > 0
                  ) {
                    return `${entry.term} (<= ${formatCurrencyBRL(entry.maxPriceCents)})`;
                  }
                  return entry.term;
                }),
              ),
            ];

            const offerPriceCents = terms.find((entry) =>
              Number.isFinite(entry.offerPriceCents),
            )?.offerPriceCents;
            const alertText = [
              "Oferta encontrada!",
              `Filtros: ${uniqueTerms.join(", ")}`,
              offerPriceCents
                ? `Preco detectado: ${formatCurrencyBRL(offerPriceCents)}`
                : null,
              `De: ${senderName}`,
              `Grupo: ${groupName}`,
              "",
              text,
            ]
              .filter(Boolean)
              .join("\n");

            dispatchQueue.enqueue({
              chatId: userId,
              text: alertText,
              context: "offer_alert",
            });
          }
        } catch (error) {
          console.error("Erro ao processar mensagem:", error.message);
        }
      }
    });
    return { ok: true, epoch: myEpoch };
  };

  const resetSession = async () => {
    if (disposed) {
      return {
        ok: false,
        statusCode: 503,
        error: "Controlador WhatsApp encerrado.",
      };
    }

    if (operationInFlight) {
      return {
        ok: false,
        inProgress: true,
        statusCode: 409,
        error: `Operação '${operationInFlight}' já está em andamento. Aguarde a conclusão.`,
      };
    }

    operationInFlight = "reset";
    isResetting = true;
    const myEpoch = ++connectionEpoch;

    try {
      connLog(`[RESET] Iniciando reset da sessão WhatsApp (epoch ${myEpoch})...`);
      cancelTimers();

      const previousClient = client;
      client = null;
      ready = false;
      connectedJid = null;
      teardownSocket(previousClient);

      clearPendingQr();
      removeCrashLoopFlag();

      clearAuthState(db);

      loggedOut = false;
      paused = false;
      needsManualReset = false;
      inCooldown = false;
      cooldownAttempt = 0;
      reconnectAttempt = 0;
      failedReconnectAttempts = 0;
      disconnectTimestamps.length = 0;
      lastDisconnectCode = null;
      lastDisconnectReason = null;

      const connResult = await connect(myEpoch);
      if (connResult && connResult.ok === false && !connResult.stale) {
        return {
          ok: false,
          statusCode: 500,
          error: connResult.error || "Falha ao reiniciar pareamento após limpar sessão.",
          session: getSessionStatus(),
        };
      }

      return {
        ok: true,
        epoch: myEpoch,
        message: "Sessão antiga removida. Aguardando geração de novo QR Code.",
        session: getSessionStatus(),
      };
    } catch (err) {
      connLog(`[RESET] Erro ao resetar sessão: ${err?.message || err}`);
      return {
        ok: false,
        statusCode: 500,
        error: err instanceof Error ? err.message : String(err),
        session: getSessionStatus(),
      };
    } finally {
      isResetting = false;
      operationInFlight = null;
    }
  };

  const reconnect = async () => {
    if (disposed) {
      return {
        ok: false,
        statusCode: 503,
        error: "Controlador WhatsApp encerrado.",
      };
    }

    if (operationInFlight) {
      return {
        ok: false,
        inProgress: true,
        statusCode: 409,
        error: `Operação '${operationInFlight}' já está em andamento. Aguarde a conclusão.`,
      };
    }

    if (ready && client) {
      return {
        ok: true,
        alreadyConnected: true,
        epoch: connectionEpoch,
        message: "WhatsApp já está conectado.",
        session: getSessionStatus(),
      };
    }

    operationInFlight = "reconnect";
    const myEpoch = ++connectionEpoch;

    try {
      connLog(`[RECONNECT] Reconexão manual iniciada (epoch ${myEpoch})...`);
      cancelTimers();

      const previousClient = client;
      client = null;
      ready = false;
      connectedJid = null;
      teardownSocket(previousClient);

      clearPendingQr();
      paused = false;
      needsManualReset = false;
      inCooldown = false;
      cooldownAttempt = 0;
      loggedOut = false;
      reconnectAttempt = 0;
      disconnectTimestamps.length = 0;

      const connResult = await connect(myEpoch);
      if (connResult && connResult.ok === false && !connResult.stale) {
        return {
          ok: false,
          statusCode: 500,
          error: connResult.error || "Falha ao iniciar reconexão.",
          session: getSessionStatus(),
        };
      }

      return {
        ok: true,
        epoch: myEpoch,
        message: "Nova tentativa de reconexão iniciada.",
        session: getSessionStatus(),
      };
    } catch (err) {
      connLog(`[RECONNECT] Erro ao reconectar: ${err?.message || err}`);
      return {
        ok: false,
        statusCode: 500,
        error: err instanceof Error ? err.message : String(err),
        session: getSessionStatus(),
      };
    } finally {
      operationInFlight = null;
    }
  };

  let startupInterval = null;
  let startupTimeout = null;
  let resolveStartup = null;

  const dispose = () => {
    disposed = true;
    ++connectionEpoch;
    cancelTimers();
    if (startupInterval) {
      clearInterval(startupInterval);
      startupInterval = null;
    }
    if (startupTimeout) {
      clearTimeoutFn(startupTimeout);
      startupTimeout = null;
    }
    const previousClient = client;
    client = null;
    ready = false;
    connectedJid = null;
    teardownSocket(previousClient);
    clearPendingQr();
    if (resolveStartup) {
      const fn = resolveStartup;
      resolveStartup = null;
      fn(botController);
    }
  };

  const botController = {
    sendMessage: async (jid, content) => {
      if (!client || !ready) {
        throw new Error("Sessao WhatsApp nao esta conectada no momento.");
      }
      return client.sendMessage(jid, content);
    },
    sendAdminMessage: async (text) => {
      if (!BOT_CONFIG.adminGroupId) {
        return { ok: false, error: "BOT_ADMIN_GROUP_ID nao configurado." };
      }
      if (!client || !ready) {
        return { ok: false, error: "Sessao WhatsApp reconectando ou offline." };
      }
      await client.sendMessage(BOT_CONFIG.adminGroupId, { text });
      return { ok: true };
    },
    sendGroupReply: async (jid, text, quoted = null, opts = {}) => {
      if (!client || !ready) {
        return { ok: false, error: "Sessao WhatsApp reconectando ou offline." };
      }
      const options = quoted?.messageId
        ? {
            quoted: {
              key: {
                remoteJid: jid,
                id: quoted.messageId,
                participant: quoted.fromMe ? undefined : quoted.participant || undefined,
                fromMe: Boolean(quoted.fromMe),
              },
              message: { conversation: quoted.text || "" },
            },
          }
        : undefined;
      const content = opts?.mentions?.length ? { text, mentions: opts.mentions } : { text };
      const sent = await client.sendMessage(jid, content, options);
      return { ok: true, to: jid, messageId: sent?.key?.id || null };
    },
    getSommelierGroupId: async () => {
      if (sommelierGroupId) return sommelierGroupId;
      if (SOMMELIER_CONFIG.groupId) {
        sommelierGroupId = SOMMELIER_CONFIG.groupId;
        return sommelierGroupId;
      }
      if (!client || !ready || typeof client.groupFetchAllParticipating !== "function") return "";
      try {
        const groups = await client.groupFetchAllParticipating();
        for (const [jid, meta] of Object.entries(groups || {})) {
          if (isSommelierGroup({ chatId: jid, groupName: meta?.subject || "" }, SOMMELIER_CONFIG)) {
            sommelierGroupId = jid;
            return sommelierGroupId;
          }
        }
      } catch {
        // melhor esforco: tentara novamente no proximo ciclo
      }
      return "";
    },
    sendDirectMessage: async (targetJid, text) => {
      if (!client || !ready) {
        return { ok: false, error: "Sessao WhatsApp reconectando ou offline." };
      }
      if (typeof client.assertSessions === "function") {
        await client.assertSessions([targetJid], true).catch(() => {});
      }
      await client.sendMessage(targetJid, { text });
      if (!targetJid.endsWith("@g.us")) {
        await logUserMessage(logsUsersDir, {
          userId: targetJid,
          userName: privateUserNameCache.get(targetJid) ?? null,
          direction: "out",
          context: "admin_direct_send",
          messageType: "text",
          text,
        }).catch(() => {});
      }
      return { ok: true, to: targetJid };
    },
    getHealthState: getSessionStatus,
    getSessionStatus,
    resetSession,
    reconnect,
    dispose,
  };

  if (typeof onControllerReady === "function") {
    onControllerReady(botController);
  }

  await connect();

  if (ready || paused || inCooldown || loggedOut || disposed || startupWaitMs <= 0) {
    return botController;
  }

  // Retorna o controlador resiliente (mantem compatibilidade com .sendMessage)
  return new Promise((resolve) => {
    resolveStartup = resolve;
    startupInterval = setInterval(() => {
      if ((ready && client) || paused || inCooldown || loggedOut || disposed) {
        clearInterval(startupInterval);
        startupInterval = null;
        if (startupTimeout) {
          clearTimeoutFn(startupTimeout);
          startupTimeout = null;
        }
        resolveStartup = null;
        resolve(botController);
      }
    }, 100);

    // Timeout para dar tempo ao pairing code sem travar o startup
    startupTimeout = setTimeoutFn(() => {
      if (startupInterval) {
        clearInterval(startupInterval);
        startupInterval = null;
      }
      startupTimeout = null;
      resolveStartup = null;
      resolve(botController);
    }, startupWaitMs);
  });
}
