import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  WAMessageStubType,
} from "@whiskeysockets/baileys";
import { useSqliteAuthState } from "./sqliteAuthState.js";
import { createBaileysLogger } from "./baileysLogger.js";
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

const disconnectTimestamps = [];

const baileysLogger = createBaileysLogger({ level: "warn" });

const RECONNECT_BASE_DELAY_MS = 5000;
const RECONNECT_MAX_DELAY_MS = 120000;
const FAST_RECONNECT_DELAY_MS = 2000;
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
 * Mapeia status code do Baileys para descrição legível
 *
 * @param {number} code - Status code
 * @returns {string} Descrição
 */
const describeStatusCode = (code) => {
  const descriptions = {
    [DisconnectReason.loggedOut]: "Sessão deslogada pelo WhatsApp (401)",
    [DisconnectReason.connectionClosed]: "Conexão fechada (428)",
    [DisconnectReason.connectionLost]: "Conexão perdida (408)",
    [DisconnectReason.connectionReplaced]: "Conexão substituída por outro dispositivo (440)",
    [DisconnectReason.timedOut]: "Timeout de conexão (408)",
    [DisconnectReason.badSession]: "Sessão inválida (500)",
    [DisconnectReason.restartRequired]: "Restart obrigatório (515)",
    [DisconnectReason.multideviceMismatch]: "Incompatibilidade de multi-device (411)",
  };
  return descriptions[code] || `Código desconhecido (${code})`;
};

export async function initWhatsappBot({
  repo,
  db,
  authDir,
  logsGroupsDir,
  logsUsersDir,
}) {
  let client = null;
  const sommelierLimiter = createRateLimiter({
    max: SOMMELIER_CONFIG.rateLimitMax,
    windowMs: SOMMELIER_CONFIG.rateLimitWindowMs,
  });
  let ready = false;
  let loggedOut = false;
  let reconnectAttempt = 0;
  let lastConnectedAt = null;
  let lastDisconnectedAt = null;
  let lastDisconnectReason = null;
  const groupNameCache = new Map();
  const privateUserNameCache = new Map();
  const ciphertextRecoveryCooldowns = new Map();

  const connect = async () => {
    // Carregar auth state do SQLite
    const { state, saveCreds, clearState } = await useSqliteAuthState(db);
    const { version } = await fetchLatestBaileysVersion();

    connLog(`Iniciando conexão (tentativa ${reconnectAttempt + 1}, versão WA: ${version.join(".")})`);

    client = makeWASocket({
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

    // Verifica me.id ao invés de registered — registered fica false após desconexão longa
    const isNewDevice = !state.creds.me?.id;
    if (isNewDevice) {
      connLog("Device novo detectado. Escaneie o QR Code que aparecerá a seguir.");
    } else {
      connLog(`Sessão existente encontrada (${state.creds.me.id}). Reconectando...`);
    }

    const dispatchQueue = createDispatchQueue(async (job) => {
      await client.sendMessage(job.chatId, { text: job.text });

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

    client.ev.on("creds.update", saveCreds);

    client.ev.on("connection.update", async (update) => {
      const { connection, qr, lastDisconnect } = update;

      if (qr && !state.creds.me?.id) {
        setPendingQr(qr);
        connLog(
          `Escaneie o QR code com seu WhatsApp (ou abra http://<host>:${BOT_CONFIG.healthPort}/qr):`,
        );
        qrcode.generate(qr, { small: true });
      }

      if (connection === "open" || connection === "close") {
        clearPendingQr();
      }

      if (connection === "open") {
        ready = true;
        loggedOut = false;
        lastConnectedAt = new Date().toISOString();
        reconnectAttempt = 0; // Reset backoff ao conectar com sucesso
        connLog("✅ Conexão estabelecida com sucesso");

        // Notifica grupo admin apenas em recuperacao de crash-loop (ou se ciclo rotineiro estiver explicitamente habilitado)
        if (BOT_CONFIG.adminGroupId) {
          setTimeout(async () => {
            try {
              const timestamp = new Date().toLocaleString("pt-BR", {
                timeZone: "America/Sao_Paulo",
              });

              const fs = await import("fs");
              const flagPath = authDir + "/loop_crash.flag";
              const recoveredFromCrashLoop = fs.existsSync(flagPath);

              if (recoveredFromCrashLoop) {
                fs.unlinkSync(flagPath);
                await client.sendMessage(BOT_CONFIG.adminGroupId, {
                  text: `⚠️ Bot recuperado de um loop de falhas (reinício forçado pelo sistema após 3 quedas)\nHorário: ${timestamp}`,
                });
              } else if (BOT_CONFIG.notifyRoutineLifecycle) {
                await client.sendMessage(BOT_CONFIG.adminGroupId, {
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
        ready = false;
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const errorMessage = lastDisconnect?.error?.message || "desconhecido";
        const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
        loggedOut = !shouldReconnect;
        lastDisconnectedAt = new Date().toISOString();
        lastDisconnectReason = describeStatusCode(statusCode);

        connLog(`Desconectado | Status: ${lastDisconnectReason} | Motivo: ${errorMessage}`);

        // Notifica grupo admin sobre desconexão (só se for logout definitivo)
        if (BOT_CONFIG.adminGroupId && !shouldReconnect) {
          try {
            const timestamp = new Date().toLocaleString("pt-BR", {
              timeZone: "America/Sao_Paulo",
            });
            await client.sendMessage(BOT_CONFIG.adminGroupId, {
              text: `⚠️ Bot desconectado (logout)\nHorário: ${timestamp}\nStatus: ${describeStatusCode(statusCode)}`,
            });
          } catch (error) {
            console.log(
              "Erro ao enviar notificação de desconexão:",
              error.message,
            );
          }
        }

        if (shouldReconnect) {
          const now = Date.now();
          disconnectTimestamps.push(now);
          // Manter apenas nos ultimos 3 minutos
          while (disconnectTimestamps.length > 0 && now - disconnectTimestamps[0] > 180000) {
            disconnectTimestamps.shift();
          }

          if (disconnectTimestamps.length >= 3) {
             connLog("Detectado loop de reconexão (3 falhas em 3min). Reiniciando processo via PM2.");
             import("fs").then(fs => {
               if (!fs.existsSync(authDir)) fs.mkdirSync(authDir, { recursive: true });
               fs.writeFileSync(authDir + "/loop_crash.flag", "1");
               process.exit(1);
             });
             return;
          }

          // Calcular delay baseado no tipo de erro
          let delay;
          if (statusCode === DisconnectReason.connectionLost || statusCode === DisconnectReason.timedOut) {
            // Timeout/perda de rede: reconectar rápido
            delay = FAST_RECONNECT_DELAY_MS;
          } else if (statusCode === DisconnectReason.restartRequired) {
            // Restart obrigatório: recarregar auth com delay moderado
            delay = getReconnectDelay(Math.min(reconnectAttempt, 2)); // max ~20s
            connLog("Restart obrigatório detectado. Auth será recarregado na próxima tentativa.");
          } else if (statusCode === DisconnectReason.connectionReplaced) {
            // Conexão substituída: delay longo para evitar conflito
            delay = getReconnectDelay(3); // ~40s
            connLog("Conexão substituída por outro dispositivo. Aguardando antes de reconectar.");
          } else {
            // Default: backoff exponencial
            delay = getReconnectDelay(reconnectAttempt);
          }

          connLog(`Reconectando em ${(delay / 1000).toFixed(0)}s... (tentativa ${reconnectAttempt + 1})`);
          reconnectAttempt++;
          setTimeout(connect, delay);
        } else {
          connLog("❌ Sessão deslogada pelo WhatsApp. É necessário parear novamente via QR Code.");
          clearState(); // Limpa as chaves automaticamente do banco de dados
          connLog("A sessão antiga foi excluída automaticamente do banco de dados. Reinicie o bot para gerar um novo QR Code: pm2 restart gabot");
        }
      }
    });

    client.ev.on("messages.upsert", async ({ messages, type }) => {
      if (!ready) return;
      if (type !== "notify" && type !== "append") return;

      for (const msg of messages) {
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
            const quotedMsg = msg;
            void handleSommelierMessage({
              chatId,
              messageId: msg.key.id,
              authorId,
              text,
              reply: (replyText) => client.sendMessage(chatId, { text: replyText }, { quoted: quotedMsg }),
              config: SOMMELIER_CONFIG,
              limiter: sommelierLimiter,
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
  };

  await connect();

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
    sendGroupReply: async (jid, text, quoted = null) => {
      if (!client || !ready) {
        return { ok: false, error: "Sessao WhatsApp reconectando ou offline." };
      }
      const options = quoted?.messageId
        ? {
            quoted: {
              key: { remoteJid: jid, id: quoted.messageId, participant: quoted.participant || undefined, fromMe: false },
              message: { conversation: quoted.text || "" },
            },
          }
        : undefined;
      await client.sendMessage(jid, { text }, options);
      return { ok: true, to: jid };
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
    getHealthState: () => {
      const now = Date.now();
      const recentDisconnects3m = disconnectTimestamps.filter(
        (ts) => now - ts <= 180000,
      ).length;
      return {
        connected: ready,
        loggedOut,
        reconnectAttempt,
        recentDisconnects3m,
        lastConnectedAt,
        lastDisconnectedAt,
        lastDisconnectReason,
      };
    },
  };

  // Retorna o controlador resiliente (mantem compatibilidade com .sendMessage)
  return new Promise((resolve) => {
    const checkReady = setInterval(() => {
      if (ready && client) {
        clearInterval(checkReady);
        resolve(botController);
      }
    }, 100);

    // Timeout de 30s para dar tempo ao pairing code sem travar o startup
    setTimeout(() => {
      clearInterval(checkReady);
      resolve(botController);
    }, 30000);
  });
}
