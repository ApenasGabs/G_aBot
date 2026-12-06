import {
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
} from "@whiskeysockets/baileys";

export const WA_VERSION_META_KEY = "last_known_wa_version";

/**
 * Valida se um valor representa uma tupla de versao WA Web no formato [major, minor, patch].
 *
 * @param {unknown} version
 * @returns {version is [number, number, number]}
 */
export const isValidWaVersion = (version) =>
  Array.isArray(version) &&
  version.length === 3 &&
  version.every((part) => Number.isInteger(part) && part >= 0);

/**
 * Compara duas tuplas de versao WA Web lexicograficamente.
 * Retorna > 0 se a > b, < 0 se a < b, 0 se iguais.
 *
 * @param {[number, number, number]} a
 * @param {[number, number, number]} b
 * @returns {number}
 */
export const compareWaVersions = (a, b) => {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) {
      return a[i] - b[i];
    }
  }
  return 0;
};

/**
 * Formata uma tupla de versao WA Web para string legivel (ex: "2.3000.1057583332").
 *
 * @param {unknown} version
 * @returns {string | null}
 */
export const formatWaVersion = (version) =>
  isValidWaVersion(version) ? version.join(".") : null;

const pickHighestVersion = (candidates) => {
  let best = null;
  for (const candidate of candidates) {
    if (!isValidWaVersion(candidate)) continue;
    if (!best || compareWaVersions(candidate, best) > 0) {
      best = [...candidate];
    }
  }
  return best;
};

/**
 * Le a ultima versao WA Web valida persistida em `wa_runtime_meta`.
 *
 * @param {import("better-sqlite3").Database | null | undefined} db
 * @returns {[number, number, number] | null}
 */
export const readCachedWaVersion = (db) => {
  if (!db || typeof db.prepare !== "function") return null;
  try {
    const row = db
      .prepare("SELECT value FROM wa_runtime_meta WHERE key = ?")
      .get(WA_VERSION_META_KEY);
    if (!row || typeof row.value !== "string") return null;
    const parsed = JSON.parse(row.value);
    return isValidWaVersion(parsed) ? [...parsed] : null;
  } catch {
    return null;
  }
};

/**
 * Persiste a versao WA Web valida em `wa_runtime_meta` sem regredir para uma versao menor.
 *
 * @param {import("better-sqlite3").Database | null | undefined} db
 * @param {[number, number, number]} version
 * @returns {boolean}
 */
export const writeCachedWaVersion = (db, version) => {
  if (!db || typeof db.prepare !== "function" || !isValidWaVersion(version)) {
    return false;
  }
  try {
    const existing = readCachedWaVersion(db);
    if (existing && compareWaVersions(existing, version) > 0) {
      return false;
    }
    db.prepare(
      `INSERT INTO wa_runtime_meta (key, value, updated_at)
       VALUES (?, ?, CURRENT_TIMESTAMP)
       ON CONFLICT(key) DO UPDATE SET
         value = excluded.value,
         updated_at = CURRENT_TIMESTAMP`,
    ).run(WA_VERSION_META_KEY, JSON.stringify([...version]));
    return true;
  } catch {
    return false;
  }
};

/**
 * Cria um resolvedor resiliente da versao WA Web com prioridade:
 * 1) fetchLatestWaWebVersion (WhatsApp Web direto)
 * 2) fetchLatestBaileysVersion (somente quando isLatest === true)
 * 3) Cache em memoria / SQLite da ultima versao valida conhecida
 * 4) Fallback retornado pelo pacote (maior tupla valida disponivel)
 *
 * @param {{
 *   db?: import("better-sqlite3").Database | null,
 *   fetchWaWebVersion?: () => Promise<{ version?: number[], isLatest?: boolean, error?: unknown }>,
 *   fetchBaileysVersion?: () => Promise<{ version?: number[], isLatest?: boolean, error?: unknown }>,
 *   legacyFetchVersion?: (() => Promise<{ version?: number[], isLatest?: boolean, error?: unknown }>) | null,
 *   logger?: (message: string) => void,
 * }} options
 */
export const createWaVersionResolver = ({
  db = null,
  fetchWaWebVersion = fetchLatestWaWebVersion,
  fetchBaileysVersion = fetchLatestBaileysVersion,
  legacyFetchVersion = null,
  logger = () => {},
} = {}) => {
  let memoryCache = readCachedWaVersion(db);

  const persistHigherCache = (version) => {
    if (!isValidWaVersion(version)) return;
    if (!memoryCache || compareWaVersions(version, memoryCache) >= 0) {
      memoryCache = [...version];
    }
    writeCachedWaVersion(db, version);
  };

  const getCachedVersion = () => {
    if (memoryCache) return [...memoryCache];
    const fromDb = readCachedWaVersion(db);
    if (fromDb) {
      memoryCache = [...fromDb];
      return [...fromDb];
    }
    return null;
  };

  const rememberConfirmedVersion = (version) => {
    persistHigherCache(version);
  };

  const resolve = async () => {
    // Modo retrocompativel quando um caller/teste injeta apenas `fetchVersion`
    if (typeof legacyFetchVersion === "function") {
      let lastError = null;
      let fallbackCandidate = null;

      try {
        const res = await legacyFetchVersion();
        if (isValidWaVersion(res?.version)) {
          if (res?.isLatest !== false) {
            persistHigherCache(res.version);
            return { version: [...res.version], source: "custom", isLatest: true };
          }
          fallbackCandidate = [...res.version];
        }
      } catch (err) {
        lastError = err;
      }

      const cached = getCachedVersion();
      if (cached && (!fallbackCandidate || compareWaVersions(cached, fallbackCandidate) >= 0)) {
        logger(
          `[WA VERSION] Fonte customizada retornou fallback/erro; reutilizando versão em cache (${cached.join(".")}).`,
        );
        return { version: cached, source: "cache", isLatest: false };
      }

      if (fallbackCandidate) {
        return { version: fallbackCandidate, source: "fallback", isLatest: false };
      }

      throw lastError || new Error("Nao foi possivel resolver a versao do WhatsApp Web.");
    }

    const fallbackCandidates = [];
    let lastError = null;

    // 1. Fonte primaria: WhatsApp Web direto (fetchLatestWaWebVersion)
    if (typeof fetchWaWebVersion === "function") {
      try {
        const waWeb = await fetchWaWebVersion();
        if (isValidWaVersion(waWeb?.version)) {
          if (waWeb?.isLatest !== false) {
            persistHigherCache(waWeb.version);
            return { version: [...waWeb.version], source: "wa_web", isLatest: true };
          }
          fallbackCandidates.push([...waWeb.version]);
          logger(
            `[WA VERSION] fetchLatestWaWebVersion retornou fallback não-latest (${waWeb.version.join(".")})${waWeb?.error ? `: ${waWeb.error?.message || waWeb.error}` : ""}`,
          );
        }
      } catch (err) {
        lastError = err;
        logger(`[WA VERSION] Falha em fetchLatestWaWebVersion: ${err?.message || err}`);
      }
    }

    // 2. Fonte secundaria: Baileys JSON (somente se isLatest === true)
    if (typeof fetchBaileysVersion === "function") {
      try {
        const baileys = await fetchBaileysVersion();
        if (isValidWaVersion(baileys?.version)) {
          if (baileys?.isLatest === true) {
            persistHigherCache(baileys.version);
            return { version: [...baileys.version], source: "baileys", isLatest: true };
          }
          fallbackCandidates.push([...baileys.version]);
          logger(
            `[WA VERSION] fetchLatestBaileysVersion retornou fallback não-latest (${baileys.version.join(".")})${baileys?.error ? `: ${baileys.error?.message || baileys.error}` : ""}`,
          );
        }
      } catch (err) {
        lastError = err;
        logger(`[WA VERSION] Falha em fetchLatestBaileysVersion: ${err?.message || err}`);
      }
    }

    // 3. Cache em memoria / SQLite (evita regredir para versao hardcoded antiga)
    const cached = getCachedVersion();
    const bestFallback = pickHighestVersion(fallbackCandidates);

    if (cached && (!bestFallback || compareWaVersions(cached, bestFallback) >= 0)) {
      logger(
        `[WA VERSION] Endpoints de versão indisponíveis; reutilizando última versão válida em cache (${cached.join(".")}).`,
      );
      return { version: cached, source: "cache", isLatest: false };
    }

    // 4. Ultimo recurso: maior versao fallback disponivel
    if (bestFallback) {
      logger(
        `[WA VERSION] Nenhum cache disponível; usando versão fallback do pacote (${bestFallback.join(".")}).`,
      );
      return { version: bestFallback, source: "fallback", isLatest: false };
    }

    throw lastError || new Error("Nao foi possivel resolver a versao do WhatsApp Web.");
  };

  return {
    resolve,
    rememberConfirmedVersion,
    getCachedVersion,
  };
};
