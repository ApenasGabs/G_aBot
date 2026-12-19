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

export const DEVPEDIA_CONFIG = {
  enabled:
    process.env.DEVPEDIA_ENABLED !== "false" &&
    Boolean((devpediaAppId && (devpediaAppPrivateKey || devpediaAppPrivateKeyPath)) || devpediaGithubToken),
  appId: devpediaAppId,
  appPrivateKey: devpediaAppPrivateKey,
  appPrivateKeyPath: devpediaAppPrivateKeyPath,
  token: devpediaGithubToken,
  repo: (process.env.DEVPEDIA_REPO || "ApenasGabs/devpedia").trim(),
  autoLevels: (process.env.DEVPEDIA_AUTO_LEVELS || "green,yellow")
    .split(",")
    .map((level) => level.trim().toLowerCase())
    .filter((level) => VERDICT_LEVELS.includes(level)),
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
