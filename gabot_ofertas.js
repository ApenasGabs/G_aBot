import Database from "better-sqlite3";
import { mkdir } from "node:fs/promises";
import { initWhatsappBot } from "./src/bot/whatsapp.js";
import {
  BACKUP_CONFIG,
  BOT_CONFIG,
  DEVPEDIA_ANYTYPE_CONFIG,
  DEVPEDIA_CONFIG,
  PATHS,
  SOMMELIER_CONFIG,
  SUPABASE_CONFIG,
} from "./src/config.js";
import { createRepo } from "./src/db/repo.js";
import { setupDatabase } from "./src/db/schema.js";
import { getAIConfig, isAIEnabled } from "./src/services/aiCouponParser.js";
import {
  buildPublishReply,
  createDevpediaPublisher,
  createGithubUserStore,
  createPublishPromptFlow,
  publishDirectFromEvaluation,
} from "./src/services/devpedia.js";
import {
  createDevpediaReviewBoard,
  createIssueMessageStore,
  createReviewCardStore,
} from "./src/services/devpediaReviewBoard.js";
import { startBackupScheduler } from "./src/services/backupService.js";
import { startHealthAndAdminServer } from "./src/services/healthServer.js";
import { getPendingQr } from "./src/services/qrState.js";
import { ensureOllamaOnline, getOllamaInstanceStatus } from "./src/services/ollamaManager.js";
import { flushAllPending, syncFromSupabaseOnBoot } from "./src/services/supabaseSync.js";

const BAILEYS_JSON_ERROR_PATTERN = "Unexpected non-whitespace character after JSON";
const ERROR_STACK_MAX_LENGTH = 500;

let wppClient = null;
let botRepo = null;
let botDb = null;
let healthHttpServer = null;
let devpediaReviewBoard = null;

/**
 * Envia notificacao de erro critico ao grupo admin via WhatsApp
 *
 * @param {string} origin - Origem do erro (ex: "uncaughtException")
 * @param {Error | unknown} error - O erro capturado
 */
const notifyAdminError = (origin, error) => {
  if (!wppClient || !BOT_CONFIG.adminGroupId) return;

  const timestamp = new Date().toLocaleString("pt-BR", {
    timeZone: "America/Sao_Paulo",
  });

  const errorMessage = error instanceof Error ? error.message : String(error);
  const errorStack = error instanceof Error && error.stack
    ? error.stack.substring(0, ERROR_STACK_MAX_LENGTH)
    : "Stack indisponivel";

  const text = [
    `[ERRO CRITICO] ${origin}`,
    `Horario: ${timestamp}`,
    `Mensagem: ${errorMessage}`,
    "",
    `Stack:\n${errorStack}`,
  ].join("\n");

  wppClient
    .sendMessage(BOT_CONFIG.adminGroupId, { text })
    .catch((sendError) => {
      console.error("Falha ao notificar grupo admin sobre erro critico:", sendError.message);
    });
};

process.on("uncaughtException", (error) => {
  if (error instanceof SyntaxError && error.message.includes(BAILEYS_JSON_ERROR_PATTERN)) {
    console.warn("[AVISO] No offline ignorado (JSON malformado do Baileys):", error.message);
    return;
  }
  console.error("[uncaughtException]", error);
  notifyAdminError("uncaughtException", error);
});

process.on("unhandledRejection", (reason) => {
  const message = reason instanceof Error ? reason.message : String(reason);
  if (message.includes(BAILEYS_JSON_ERROR_PATTERN)) {
    console.warn("[AVISO] Rejeicao de no offline ignorada (JSON malformado do Baileys):", message);
    return;
  }
  console.error("[unhandledRejection]", reason);
  notifyAdminError("unhandledRejection", reason);
});

async function notifyShutdown() {
  if (!BOT_CONFIG.notifyRoutineLifecycle) return;
  if (wppClient && BOT_CONFIG.adminGroupId) {
    try {
      const timestamp = new Date().toLocaleString('pt-BR', { 
        timeZone: 'America/Sao_Paulo' 
      });
      await wppClient.sendMessage(BOT_CONFIG.adminGroupId, {
        text: `🔄 Bot reiniciando...\nHorário: ${timestamp}`
      });
      console.log("Notificação de reinício enviada ao grupo admin");
      // Aguarda 1s para garantir envio
      await new Promise(resolve => setTimeout(resolve, 1000));
    } catch (error) {
      console.log("Erro ao enviar notificação de reinício:", error.message);
    }
  }
}

async function main() {
  await mkdir(PATHS.dataDir, { recursive: true });
  await mkdir(PATHS.logsDir, { recursive: true });
  await mkdir(PATHS.logsGroupsDir, { recursive: true });
  await mkdir(PATHS.logsUsersDir, { recursive: true });
  await mkdir(PATHS.backupsDir, { recursive: true });
  await mkdir(PATHS.authDir, { recursive: true });

  const db = new Database(PATHS.dbPath);
  db.pragma("journal_mode = WAL");
  setupDatabase(db);
  botDb = db;

  // Instancia unica: publicacao direta, comando !publicar, comando !github e curadoria Anytype compartilham cache/stores.
  const devpediaPublisher = createDevpediaPublisher({ config: DEVPEDIA_CONFIG });
  const githubUserStore = createGithubUserStore(db);
  const issueMessageStore = createIssueMessageStore(db);
  const reviewCardStore = createReviewCardStore(db);
  const devpediaFlow = createPublishPromptFlow({
    publisher: devpediaPublisher,
    userStore: githubUserStore,
  });
  devpediaReviewBoard = createDevpediaReviewBoard({
    anytypeConfig: DEVPEDIA_ANYTYPE_CONFIG,
    publisher: devpediaPublisher,
    cardStore: reviewCardStore,
    issueMsgStore: issueMessageStore,
    approverJids: DEVPEDIA_CONFIG.approverJids,
    approverSource: DEVPEDIA_CONFIG.approverSource,
    resolveGroupId: async () => (wppClient?.getSommelierGroupId ? wppClient.getSommelierGroupId() : SOMMELIER_CONFIG.groupId || ""),
    sendGroupReply: async (chatId, text, quoted, opts) => {
      if (!wppClient?.sendGroupReply) {
        return { ok: false, error: "Bot WhatsApp ainda inicializando." };
      }
      return wppClient.sendGroupReply(chatId, text, quoted, opts);
    },
  });

  if (BOT_CONFIG.healthPort > 0) {
    healthHttpServer = await startHealthAndAdminServer({
      port: BOT_CONFIG.healthPort,
      host: BOT_CONFIG.healthHost,
      webhookSecret: BOT_CONFIG.webhookSecret,
      qrSecret: BOT_CONFIG.qrToken,
      getQrState: getPendingQr,
      checkDatabase: () => {
        const row = db.prepare("SELECT 1 AS ok").get();
        return { ok: row?.ok === 1 };
      },
      getWhatsappState: () =>
        wppClient?.getSessionStatus
          ? wppClient.getSessionStatus()
          : wppClient?.getHealthState
            ? wppClient.getHealthState()
            : {
                connected: false,
                loggedOut: false,
                paused: false,
                needsManualReset: false,
                isResetting: false,
                reconnectAttempt: 0,
                failedReconnectAttempts: 0,
                recentDisconnects3m: 0,
                lastConnectedAt: null,
                lastDisconnectedAt: null,
                lastDisconnectAt: null,
                lastDisconnectCode: null,
                lastDisconnectReason: null,
              },
      resetWhatsappSession: async () => {
        if (!wppClient?.resetSession) {
          return { ok: false, statusCode: 503, error: "Bot WhatsApp ainda inicializando." };
        }
        return wppClient.resetSession();
      },
      reconnectWhatsapp: async () => {
        if (!wppClient?.reconnect) {
          return { ok: false, statusCode: 503, error: "Bot WhatsApp ainda inicializando." };
        }
        return wppClient.reconnect();
      },
      sendAdminMessage: async (text) => {
        if (!wppClient?.sendAdminMessage) {
          return { ok: false, error: "Bot WhatsApp ainda inicializando." };
        }
        return wppClient.sendAdminMessage(text);
      },
      sendDirectMessage: async (to, text) => {
        if (!wppClient?.sendDirectMessage) {
          return { ok: false, error: "Bot WhatsApp ainda inicializando." };
        }
        return wppClient.sendDirectMessage(to, text);
      },
      sendSommelierResult: async (chatId, text, quoted) => {
        if (!wppClient?.sendGroupReply) {
          return { ok: false, error: "Bot WhatsApp ainda inicializando." };
        }
        return wppClient.sendGroupReply(chatId, text, quoted);
      },
      sommelierConfig: SOMMELIER_CONFIG,
      onSommelierResult: async (payload, { chatId, quoted }) => {
        const requesterJid = quoted?.participant || payload?.metadata?.requester || "";
        if (DEVPEDIA_CONFIG.directPublish) {
          const suggestedBy = githubUserStore.get(requesterJid);
          const { published, skipped } = await publishDirectFromEvaluation(payload, devpediaPublisher, { suggestedBy });
          for (const item of published) {
            if ((item.status === "created" || item.status === "exists") && item.number && quoted?.messageId) {
              issueMessageStore.save({
                issueNumber: item.number,
                chatId,
                messageId: quoted.messageId,
                requesterJid,
                quotedText: quoted.text || "",
                toolName: item.name || "",
                issueUrl: item.url || "",
              });
            }
          }
          const replyText = buildPublishReply({ published, skipped });
          if (replyText && wppClient?.sendGroupReply) {
            await wppClient.sendGroupReply(chatId, replyText, quoted);
          }
          return;
        }
        const prompt = devpediaFlow.offerFromEvaluation(payload, { chatId, requesterJid });
        if (prompt && wppClient?.sendGroupReply) {
          await wppClient.sendGroupReply(chatId, prompt.text, quoted, { mentions: prompt.mentions });
        }
      },
      supabaseConfigured: Boolean(SUPABASE_CONFIG.url && SUPABASE_CONFIG.key),
    });
  }

  const repo = createRepo(db);
  botRepo = repo;
  await syncFromSupabaseOnBoot(repo);
  const normalizedStats = repo.normalizeStoredKeywords();
  if (normalizedStats.removedDuplicates > 0) {
    console.log(
      `Normalizacao de filtros concluida: ${normalizedStats.updated} atualizados, ${normalizedStats.removedDuplicates} duplicados removidos.`
    );
  }

  startBackupScheduler({
    dbPath: PATHS.dbPath,
    backupsDir: PATHS.backupsDir,
    intervalMs: BACKUP_CONFIG.intervalMs,
    maxFiles: BACKUP_CONFIG.maxFiles,
    cleanupProcessedOffers: (maxAgeDays) => repo.cleanupProcessedOffers(maxAgeDays),
    processedOffersTtlDays: BACKUP_CONFIG.processedOffersTtlDays,
  });

  if (isAIEnabled()) {
    const aiConfig = getAIConfig();
    console.log(`[AI Startup] Parser IA habilitado. Base URL: ${aiConfig.baseUrl}`);

    if (BOT_CONFIG.ollamaAutoStart) {
      const ensured = await ensureOllamaOnline(BOT_CONFIG.ollamaDefaultInstance);
      if (ensured.ok) {
        console.log(`[AI Startup] ${ensured.message} (${ensured.instanceName})`);
      } else {
        console.log(`[AI Startup] Falha ao iniciar instancia ${ensured.instanceName}: ${ensured.message}`);
      }
    } else {
      const status = await getOllamaInstanceStatus(BOT_CONFIG.ollamaDefaultInstance);
      if (status.online) {
        console.log(`[AI Startup] Instancia ${status.instanceName} online com ${status.modelCount || 0} modelo(s).`);
      } else {
        console.log(`[AI Startup] Instancia ${status.instanceName} offline e OLLAMA_AUTO_START=false.`);
      }
    }
  }

  wppClient = await initWhatsappBot({
    repo,
    db, // Repassando DB para o useSqliteAuthState
    authDir: PATHS.authDir,
    logsGroupsDir: PATHS.logsGroupsDir,
    logsUsersDir: PATHS.logsUsersDir,
    devpediaPublisher,
    devpediaFlow,
    onDevpediaPublished: (item, { chatId, messageId, requesterJid, quotedText }) => {
      issueMessageStore.save({
        issueNumber: item.number,
        chatId,
        messageId,
        requesterJid,
        quotedText,
        toolName: item.name || "",
        issueUrl: item.url || "",
      });
    },
    onSommelierReaction: (reactionEvent) => devpediaReviewBoard?.handleReaction(reactionEvent),
    onControllerReady: (controller) => {
      wppClient = controller;
    },
  });

  if (devpediaReviewBoard?.enabled) {
    devpediaReviewBoard.start();
  }
}

// Handlers para encerramento gracioso (com timeout para não travar PM2)
const gracefulShutdown = async (signal) => {
  console.log(`\n${signal} recebido, encerrando...`);
  
  // Hard timeout de 3s para garantir que o processo morre
  const forceExit = setTimeout(() => {
    console.log('Timeout de shutdown atingido, forçando saída.');
    if (botDb) botDb.close();
    process.exit(0);
  }, 3000);
  forceExit.unref(); // Não impede o event loop de fechar

  try {
    if (devpediaReviewBoard) devpediaReviewBoard.stop();
    if (healthHttpServer) await healthHttpServer.close();
    if (botRepo) await flushAllPending(botRepo);
    await notifyShutdown();
    if (wppClient?.dispose) wppClient.dispose();
  } catch (error) {
    console.log('Erro durante shutdown:', error.message);
  }

  if (botDb) {
    console.log('Fechando banco de dados SQLite...');
    botDb.close();
  }
  clearTimeout(forceExit);
  process.exit(0);
};

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

main().catch((error) => {
  console.error("Erro fatal:", error.message);
  process.exit(1);
});
