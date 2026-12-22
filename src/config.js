import dotenv from "dotenv";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");

dotenv.config({ path: path.join(ROOT_DIR, ".env"), quiet: true });

const buildOllamaInstances = () => {
  const defaultBaseUrl = process.env.COUPON_AI_BASE_URL || "http://localhost:11434";

  const defaultInstances = {
    local: {
      baseUrl: defaultBaseUrl,
      startCommand:
        process.env.OLLAMA_LOCAL_START_COMMAND ||
        "(systemctl start ollama >/dev/null 2>&1 || nohup ollama serve >/tmp/ollama-serve.log 2>&1 &)",
      stopCommand:
        process.env.OLLAMA_LOCAL_STOP_COMMAND ||
        "(systemctl stop ollama >/dev/null 2>&1 || pkill -f 'ollama serve')",
      restartCommand:
        process.env.OLLAMA_LOCAL_RESTART_COMMAND ||
        "(systemctl restart ollama >/dev/null 2>&1 || (pkill -f 'ollama serve'; nohup ollama serve >/tmp/ollama-serve.log 2>&1 &))",
    },
  };

  const rawJson = process.env.OLLAMA_INSTANCES_JSON;
  if (!rawJson) {
    return defaultInstances;
  }

  try {
    const parsed = JSON.parse(rawJson);
    if (!parsed || typeof parsed !== "object") {
      return defaultInstances;
    }

    return {
      ...defaultInstances,
      ...parsed,
    };
  } catch (error) {
    console.log("OLLAMA_INSTANCES_JSON invalido. Usando configuracao padrao.");
    return defaultInstances;
  }
};

export const PATHS = {
  root: ROOT_DIR,
  authDir: path.join(ROOT_DIR, "auth_info"),
  dataDir: path.join(ROOT_DIR, "data"),
  logsDir: path.join(ROOT_DIR, "data", "logs"),
  logsGroupsDir: path.join(ROOT_DIR, "data", "logs", "groups"),
  logsUsersDir: path.join(ROOT_DIR, "data", "logs", "users"),
  backupsDir: path.join(ROOT_DIR, "data", "backups"),
  dbPath: path.join(ROOT_DIR, "data", "bot.db"),
};

export const BOT_CONFIG = {
  dispatchIntervalMs: 1300,
  browserIdentity: ["G_aBot", "Chrome", "1.0.0"],
  adminGroupId: process.env.BOT_ADMIN_GROUP_ID || "",
  phoneNumber: process.env.BOT_PHONE_NUMBER || "",
  allowSystemReboot: process.env.BOT_ALLOW_SYSTEM_REBOOT === "true",
  allowSudoCommands: process.env.BOT_ALLOW_SUDO_COMMANDS === "true",
  sudoPassword: process.env.BOT_SUDO_PASSWORD || "",
  logsEnabled: process.env.BOT_LOGS_ENABLED !== "false",
  ollamaAutoStart: process.env.OLLAMA_AUTO_START !== "false",
  ollamaAutoPullModels: process.env.OLLAMA_AUTO_PULL_MODELS !== "false",
  ollamaFallbackModels: (process.env.OLLAMA_FALLBACK_MODELS || "qwen2.5:1.5b,llama3.2:1b,gemma2:2b")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean),
  ollamaDefaultInstance: process.env.OLLAMA_DEFAULT_INSTANCE || "local",
  ollamaInstances: buildOllamaInstances(),
  notifyRoutineLifecycle: process.env.BOT_NOTIFY_ROUTINE_LIFECYCLE === "true",
  healthPort: parseInt(process.env.BOT_HEALTH_PORT || "3091", 10),
  healthHost: process.env.BOT_HEALTH_HOST || "0.0.0.0",
  webhookSecret: (process.env.GABOT_WEBHOOK_SECRET || "").trim(),
  qrToken: (process.env.GABOT_QR_TOKEN || "").trim(),
};

export const SOMMELIER_CONFIG = {
  enabled: process.env.SOMMELIER_ENABLED !== "false" && Boolean(process.env.SOMMELIER_API_URL),
  apiUrl: (process.env.SOMMELIER_API_URL || "").trim(),
  apiToken: (process.env.SOMMELIER_API_TOKEN || "").trim(),
  webhookSecret: (process.env.SOMMELIER_WEBHOOK_SECRET || "").trim(),
  callbackUrl: (process.env.SOMMELIER_CALLBACK_URL || "").trim(),
  groupId: (process.env.SOMMELIER_GROUP_ID || "").trim(),
  groupName: process.env.SOMMELIER_GROUP_NAME || "Sommelier de ferramentas",
  rateLimitMax: parseInt(process.env.SOMMELIER_RATE_LIMIT_MAX || "5", 10),
  rateLimitWindowMs: parseInt(process.env.SOMMELIER_RATE_LIMIT_WINDOW_MIN || "10", 10) * 60 * 1000,
};

const VERDICT_LEVELS = ["green", "yellow", "red"];

const devpediaAppId = (process.env.DEVPEDIA_APP_ID || "").trim();
const devpediaAppPrivateKey = (process.env.DEVPEDIA_APP_PRIVATE_KEY || "").trim();
const devpediaAppPrivateKeyPath = (process.env.DEVPEDIA_APP_PRIVATE_KEY_PATH || "").trim();
const devpediaGithubToken = (process.env.DEVPEDIA_GITHUB_TOKEN || "").trim();

const parseCsvList = (raw) =>
  String(raw || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

const approverJidsFromEnv = parseCsvList(process.env.DEVPEDIA_APPROVER_JIDS);
const defaultApproverJids =
  approverJidsFromEnv.length > 0
    ? approverJidsFromEnv
    : parseCsvList(process.env.BOT_PHONE_NUMBER);

export const DEVPEDIA_CONFIG = {
  enabled:
    process.env.DEVPEDIA_ENABLED !== "false" &&
    Boolean((devpediaAppId && (devpediaAppPrivateKey || devpediaAppPrivateKeyPath)) || devpediaGithubToken),
  appId: devpediaAppId,
  appPrivateKey: devpediaAppPrivateKey,
  appPrivateKeyPath: devpediaAppPrivateKeyPath,
  token: devpediaGithubToken,
  repo: (process.env.DEVPEDIA_REPO || "ApenasGabs/devpedia").trim(),
  siteUrl: (process.env.DEVPEDIA_SITE_URL || "https://devpedia-pi.vercel.app").trim().replace(/\/+$/, ""),
  directPublish: process.env.DEVPEDIA_DIRECT_PUBLISH !== "false",
  approverJids: defaultApproverJids,
  approverSource:
    approverJidsFromEnv.length > 0
      ? "DEVPEDIA_APPROVER_JIDS"
      : defaultApproverJids.length > 0
        ? "BOT_PHONE_NUMBER"
        : "none",
  autoLevels: (process.env.DEVPEDIA_AUTO_LEVELS || "green,yellow")
    .split(",")
    .map((level) => level.trim().toLowerCase())
    .filter((level) => VERDICT_LEVELS.includes(level)),
};

const anytypeApiKey = (process.env.DEVPEDIA_ANYTYPE_API_KEY || process.env.ANYTYPE_API_KEY || "").trim();
const anytypeSpaceId = (
  process.env.DEVPEDIA_ANYTYPE_SPACE_ID ||
  process.env.ANYTYPE_SPACE_ID ||
  "bafyreiesudr3yvac65l3vtyfyu7oesc6cpkr2p5cluqhnhjgvch5shuugy.n5psirv676ui"
).trim();

export const DEVPEDIA_ANYTYPE_CONFIG = {
  enabled: process.env.DEVPEDIA_ANYTYPE_ENABLED !== "false" && Boolean(anytypeApiKey && anytypeSpaceId),
  apiUrl: (process.env.DEVPEDIA_ANYTYPE_API_URL || process.env.ANYTYPE_API_URL || "http://172.17.0.1:31009")
    .trim()
    .replace(/\/+$/, ""),
  apiKey: anytypeApiKey,
  apiVersion: (process.env.DEVPEDIA_ANYTYPE_API_VERSION || "2025-11-08").trim(),
  spaceId: anytypeSpaceId,
  typeKey: (process.env.DEVPEDIA_ANYTYPE_TYPE_KEY || "avaliacao_devpedia").trim(),
  pollIntervalMs: Math.max(10_000, parseInt(process.env.DEVPEDIA_ANYTYPE_POLL_MS || "60000", 10) || 60_000),
  statusPropertyKey: "review_status",
  statusKeys: {
    ready: "pronto_revisao",
    awaiting: "aguardando_aprovacao",
    published: "publicado",
    rejected: "rejeitado",
    error: "erro",
  },
  statusTagIds: {
    pronto_revisao:
      process.env.DEVPEDIA_ANYTYPE_TAG_PRONTO || "bafyreigauhpm27uzf3wiizdg6knchdfqv57bjp6ae347kbvp37ikybe74a",
    aguardando_aprovacao:
      process.env.DEVPEDIA_ANYTYPE_TAG_AGUARDANDO || "bafyreia3omxlhwzf2joy343ciotcxvann6xktxtnedllqm6776bucvgclu",
    publicado:
      process.env.DEVPEDIA_ANYTYPE_TAG_PUBLICADO || "bafyreigfqmamoqjilltqyemwzqx73xvdk3kkmo3t344h4f5q3lscjoh2tq",
    rejeitado:
      process.env.DEVPEDIA_ANYTYPE_TAG_REJEITADO || "bafyreied6hv2sowfuxc6vd6bul5wgus25hrjymdqc75faja62hwlq7ipqi",
    erro:
      process.env.DEVPEDIA_ANYTYPE_TAG_ERRO || "bafyreibx7psteoufzp2ntks4mgmvubb6uiemvqrgw2wuayo2q3y7lxni4u",
  },
};

export const BACKUP_CONFIG = {
  intervalMs: 24 * 60 * 60 * 1000,
  maxFiles: 30,
  processedOffersTtlDays: parseInt(process.env.PROCESSED_OFFERS_TTL_DAYS || "7", 10),
};

export const SUPABASE_CONFIG = {
  url: process.env.SUPABASE_URL || "",
  key: process.env.SUPABASE_KEY || "",
  debounceMs: 5 * 60 * 1000, // 5 minutos de debounce
};
