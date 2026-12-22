import { sanitizeTag, VALID_RADAR_RINGS } from "./devpedia.js";

/**
 * Integracao do board dedicado "Avaliacao DevPedia" no Anytype com o grupo WhatsApp
 * ("Sommelier de ferramentas") e aprovacao por reacao 👍 / 👎 restrita ao aprovador configurado.
 *
 * Fluxo:
 * 1) Muse (somente leitura no GitHub) cria card `avaliacao_devpedia` com status `pronto_revisao`.
 * 2) Poller do G_aBot detecta o card, envia tags + consideracoes no grupo (citando a msg original
 *    quando a issue veio do grupo) e move o card para `aguardando_aprovacao`.
 * 3) Reacao 👍 do aprovador autorizado -> `tool-sommelier[bot]` faz merge das tags, comenta
 *    as consideracoes, aplica `aprovado` (+ `radar:*` opcional) e move o card para `publicado`.
 * 4) Reacao 👎 / ❌ do aprovador autorizado -> nao toca no GitHub e move o card para `rejeitado`.
 */

const APPROVE_EMOJIS = new Set(["👍", "👍🏻", "👍🏼", "👍🏽", "👍🏾", "👍🏿"]);
const REJECT_EMOJIS = new Set(["👎", "👎🏻", "👎🏼", "👎🏽", "👎🏾", "👎🏿", "❌"]);
const MAX_GROUP_MESSAGE_CHARS = 3800;
const MAX_CONSIDERATIONS_IN_GROUP = 2200;
const MAX_TAGS = 25;

const formatDateIso = (now = () => Date.now()) => new Date(now()).toISOString().slice(0, 10);

const appendAgentLog = (existingLog, entry, now = () => Date.now()) => {
  const line = `${formatDateIso(now)} gabot: ${entry}`;
  const prev = String(existingLog || "").trim();
  return prev ? `${prev}\n${line}` : line;
};

/** Classifica emoji de reacao em "approve", "reject" ou null (ignorar, inclusive remocao ""). */
export const classifyApprovalReaction = (emoji) => {
  const raw = String(emoji || "").trim();
  if (!raw) return null;
  if (APPROVE_EMOJIS.has(raw)) return "approve";
  if (REJECT_EMOJIS.has(raw)) return "reject";
  return null;
};

/** Normaliza numero ou JID WhatsApp para comparacao segura (remove sufixo :device). */
export const normalizeIdentity = (value) => {
  const raw = String(value || "").trim().toLowerCase();
  if (!raw) return "";
  if (raw.endsWith("@g.us") || raw.endsWith("@broadcast") || raw.endsWith("@newsletter")) return "";
  if (raw.includes("@lid")) {
    const base = raw.split("@")[0].split(":")[0].trim();
    return base ? `lid:${base}` : "";
  }
  const userPart = raw.includes("@") ? raw.split("@")[0].split(":")[0] : raw.split(":")[0];
  const digits = userPart.replace(/\D/g, "");
  if (digits.length >= 7) return `pn:${digits}`;
  return userPart.trim();
};

/**
 * Fail-closed: so autoriza a reacao se o autor pertencer a lista `approverJids`.
 * Aceita comparacao por telefone (`5519...`), `@s.whatsapp.net` ou `@lid` (via `participant` / `participantAlt`).
 */
export const isAuthorizedApprover = (
  { participant = "", participantAlt = "", remoteJid = "", fromMe = false, selfJids = [] } = {},
  approverJids = [],
) => {
  const allowed = new Set((Array.isArray(approverJids) ? approverJids : []).map(normalizeIdentity).filter(Boolean));
  if (allowed.size === 0) return false;

  const candidates = [participant, participantAlt];
  if (!String(remoteJid || "").endsWith("@g.us")) candidates.push(remoteJid);
  if (fromMe && Array.isArray(selfJids)) candidates.push(...selfJids);

  for (const candidate of candidates) {
    const normalized = normalizeIdentity(candidate);
    if (normalized && allowed.has(normalized)) return true;
  }
  return false;
};

/** Extrai o numero da issue do campo numerico ou da URL do GitHub. */
export const parseIssueNumber = (propNumber, issueUrl) => {
  const num = Number(propNumber);
  if (Number.isInteger(num) && num > 0) return num;
  const match = String(issueUrl || "").match(/github\.com\/[a-z0-9_.-]+\/[a-z0-9_.-]+\/issues\/(\d+)/i);
  if (match?.[1]) {
    const parsed = Number(match[1]);
    if (Number.isInteger(parsed) && parsed > 0) return parsed;
  }
  return null;
};

/** Extrai tags apenas de linhas estruturadas (bullets/checkboxes) de uma secao markdown, ignorando prosa e evidencias. */
export const parseTagsFromMarkdownSection = (sectionText) => {
  const out = [];
  const seen = new Set();
  const add = (candidate) => {
    const clean = sanitizeTag(candidate);
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    out.push(clean);
  };

  for (const line of String(sectionText || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const bulletMatch = trimmed.match(/^[-*•]\s*(?:\[[xX ]\]\s*)?(.+)$/);
    if (!bulletMatch?.[1]) continue; // ignora prosa, frases introdutorias e tabelas
    const content = bulletMatch[1].trim();

    // 1) `- `self-hosted` — evidencia...`
    const backtick = content.match(/^`([^`]+)`/);
    if (backtick?.[1]) {
      add(backtick[1]);
      if (out.length >= MAX_TAGS) break;
      continue;
    }

    // 2) `- **self-hosted** — evidencia...` ou `- **self-hosted**: ...`
    const bold = content.match(/^\*\*([^*]+)\*\*/);
    if (bold?.[1]) {
      add(bold[1]);
      if (out.length >= MAX_TAGS) break;
      continue;
    }

    // 3) `- self-hosted: evidencia, com, virgulas` ou `- self-hosted — evidencia` ou `- self-hosted - evidencia`
    const labeled = content.match(/^([a-z0-9à-ÿ_-]{2,40})(?:\s*(?:[:—–]|\s-\s)\s*.*)?$/i);
    if (labeled?.[1]) {
      add(labeled[1]);
      if (out.length >= MAX_TAGS) break;
      continue;
    }
  }
  return out;
};

/** Converte texto da propriedade `devpedia_tags` (CSV, linhas, bullets, checkboxes ou backticks) em lista limpa e unica. */
export const parseTagsList = (raw) => {
  const out = [];
  const seen = new Set();
  const add = (candidate) => {
    const clean = sanitizeTag(candidate);
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    out.push(clean);
  };

  if (Array.isArray(raw)) {
    for (const item of raw) {
      add(item);
      if (out.length >= MAX_TAGS) break;
    }
    return out;
  }

  for (const line of String(raw || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^[-*•]\s*/.test(trimmed)) {
      for (const tag of parseTagsFromMarkdownSection(trimmed)) {
        add(tag);
        if (out.length >= MAX_TAGS) break;
      }
      if (out.length >= MAX_TAGS) break;
      continue;
    }
    for (const part of trimmed.split(/[,;]/)) {
      add(part);
      if (out.length >= MAX_TAGS) break;
    }
    if (out.length >= MAX_TAGS) break;
  }
  return out;
};

const normalizeHeading = (heading) =>
  String(heading || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/^[^a-z0-9]+/i, "")
    .replace(/[:\s]+$/g, "")
    .trim()
    .toLowerCase();

/** Extrai o conteudo de uma secao markdown por lista de titulos aceitos (sem acento/caixa). */
export const extractMarkdownSection = (markdown, acceptedHeadings = []) => {
  const targets = new Set(acceptedHeadings.map(normalizeHeading));
  const lines = String(markdown || "").replace(/\r\n?/g, "\n").split("\n");
  let active = false;
  let activeLevel = 0;
  const collected = [];

  for (const line of lines) {
    const m = line.match(/^(#{1,6})\s+(.+?)\s*$/);
    if (m) {
      const level = m[1].length;
      const title = normalizeHeading(m[2]);
      if (active && level <= activeLevel) break;
      if (!active && targets.has(title)) {
        active = true;
        activeLevel = level;
        continue;
      }
    }
    if (active) collected.push(line);
  }
  return collected.join("\n").trim();
};

const extractFallbackConsiderations = (markdown) => {
  const lines = String(markdown || "").replace(/\r\n?/g, "\n").split("\n");
  const ignoredHeadings = new Set(["tags", "tags sugeridas", "sugestao de regras", "sugestao de regras (opcional)", "referencias"]);
  const out = [];
  let skip = false;
  let skipLevel = 0;

  for (const line of lines) {
    const m = line.match(/^(#{1,6})\s+(.+?)\s*$/);
    if (m) {
      const level = m[1].length;
      const title = normalizeHeading(m[2]);
      if (skip && level <= skipLevel) skip = false;
      if (ignoredHeadings.has(title)) {
        skip = true;
        skipLevel = level;
        continue;
      }
    }
    if (!skip) out.push(line);
  }
  return out.join("\n").trim();
};

const findProperty = (obj, key) => {
  const props = Array.isArray(obj?.properties) ? obj.properties : [];
  return props.find((p) => p?.key === key) || null;
};

/** Converte um objeto retornado pela API do Anytype em uma estrutura normalizada de curadoria. */
export const parseReviewCard = (anytypeObject) => {
  const obj = anytypeObject?.object?.id ? anytypeObject.object : anytypeObject;
  if (!obj?.id || obj.archived) return null;

  const statusProp = findProperty(obj, "review_status");
  const issueUrlProp = findProperty(obj, "github_issue");
  const issueNumProp = findProperty(obj, "github_issue_number");
  const tagsProp = findProperty(obj, "devpedia_tags");
  const categoryProp = findProperty(obj, "devpedia_category");
  const radarProp = findProperty(obj, "devpedia_radar");
  const msgIdProp = findProperty(obj, "whatsapp_msg_id");
  const agentLogProp = findProperty(obj, "agent_log");

  const markdown = String(obj.markdown ?? obj.body ?? "").trim();
  const issueUrl = String(issueUrlProp?.url || "").trim();
  const issueNumber = parseIssueNumber(issueNumProp?.number, issueUrl);

  const tagsFromProp = parseTagsList(tagsProp?.text || "");
  const tagsSection = extractMarkdownSection(markdown, ["tags sugeridas", "tags"]);
  const tagsFromBody = tagsSection ? parseTagsFromMarkdownSection(tagsSection) : [];
  const tags = [...new Set([...tagsFromProp, ...tagsFromBody])].slice(0, MAX_TAGS);

  const rawRadar = String(radarProp?.select?.key || radarProp?.select?.name || "")
    .trim()
    .toLowerCase();
  const radar = VALID_RADAR_RINGS.has(rawRadar) ? rawRadar : "";

  const explicitConsiderations = extractMarkdownSection(markdown, ["consideracoes", "consideracoes da curadoria", "analise"]);
  const considerations = (explicitConsiderations || extractFallbackConsiderations(markdown)).trim();

  return {
    objectId: String(obj.id),
    name: String(obj.name || (issueNumber ? `Issue #${issueNumber}` : "Ferramenta")).trim(),
    statusKey: String(statusProp?.select?.key || "").trim(),
    issueNumber,
    issueUrl,
    tags,
    category: String(categoryProp?.text || "").trim(),
    radar,
    considerations,
    whatsappMsgId: String(msgIdProp?.text || "").trim(),
    agentLog: String(agentLogProp?.text || "").trim(),
  };
};

/** Formata a mensagem de curadoria enviada no grupo "Sommelier de ferramentas". */
export const formatReviewGroupMessage = (card) => {
  const lines = [`🍷 *Curadoria DevPedia — ${card.name}*`];
  if (card.issueNumber) {
    lines.push(card.issueUrl ? `🔗 Issue #${card.issueNumber}: ${card.issueUrl}` : `🔗 Issue #${card.issueNumber}`);
  } else if (card.issueUrl) {
    lines.push(`🔗 ${card.issueUrl}`);
  }

  if (Array.isArray(card.tags) && card.tags.length > 0) {
    lines.push(`🏷️ *Tags sugeridas:* ${card.tags.map((t) => `\`${t}\``).join(", ")}`);
  } else {
    lines.push("🏷️ *Tags sugeridas:* _nenhuma nova tag sugerida_");
  }

  if (card.category) lines.push(`📂 *Categoria:* ${card.category}`);
  if (card.radar) lines.push(`📡 *Radar sugerido:* ${card.radar}`);

  const notes = String(card.considerations || "").trim();
  if (notes) {
    const clipped =
      notes.length > MAX_CONSIDERATIONS_IN_GROUP
        ? `${notes.slice(0, MAX_CONSIDERATIONS_IN_GROUP - 1).trim()}…`
        : notes;
    lines.push("", "📝 *Considerações:*", clipped);
  }

  lines.push("", "👉 Reaja com *👍* nesta mensagem para publicar no DevPedia (ou *👎* para rejeitar).");
  return lines.join("\n").slice(0, MAX_GROUP_MESSAGE_CHARS);
};

/** Persiste o vinculo issue_number -> mensagem original do grupo para citar no retorno das consideracoes. */
export const createIssueMessageStore = (db = null) => {
  const mem = new Map();

  const save = ({ issueNumber, chatId, messageId, requesterJid = null, quotedText = "", toolName = "", issueUrl = "" }) => {
    const num = Number(issueNumber);
    if (!Number.isInteger(num) || num <= 0 || !chatId || !messageId) return false;
    const record = {
      issueNumber: num,
      chatId: String(chatId),
      messageId: String(messageId),
      requesterJid: requesterJid ? String(requesterJid) : null,
      quotedText: String(quotedText || "").slice(0, 200),
      toolName: String(toolName || "").slice(0, 120),
      issueUrl: String(issueUrl || "").slice(0, 300),
    };
    if (db) {
      db.prepare(
        `INSERT INTO devpedia_issue_messages (issue_number, chat_id, message_id, requester_jid, quoted_text, tool_name, issue_url)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(issue_number) DO UPDATE SET
           chat_id = excluded.chat_id,
           message_id = excluded.message_id,
           requester_jid = excluded.requester_jid,
           quoted_text = excluded.quoted_text,
           tool_name = excluded.tool_name,
           issue_url = excluded.issue_url`,
      ).run(
        record.issueNumber,
        record.chatId,
        record.messageId,
        record.requesterJid,
        record.quotedText,
        record.toolName,
        record.issueUrl,
      );
    } else {
      mem.set(num, record);
    }
    return true;
  };

  const get = (issueNumber) => {
    const num = Number(issueNumber);
    if (!Number.isInteger(num) || num <= 0) return null;
    if (db) {
      const row = db
        .prepare(
          "SELECT issue_number, chat_id, message_id, requester_jid, quoted_text, tool_name, issue_url FROM devpedia_issue_messages WHERE issue_number = ?",
        )
        .get(num);
      if (!row) return null;
      return {
        issueNumber: row.issue_number,
        chatId: row.chat_id,
        messageId: row.message_id,
        requesterJid: row.requester_jid || null,
        quotedText: row.quoted_text || "",
        toolName: row.tool_name || "",
        issueUrl: row.issue_url || "",
      };
    }
    return mem.get(num) || null;
  };

  return { save, get };
};

/** Persiste cards de curadoria do Anytype + correlacao com a mensagem de aprovacao no WhatsApp. */
export const createReviewCardStore = (db = null) => {
  const mem = new Map();

  const rowToCard = (row) => {
    if (!row) return null;
    let tags = [];
    try {
      const parsed = JSON.parse(row.tags_json || "[]");
      if (Array.isArray(parsed)) tags = parsed;
    } catch {
      tags = [];
    }
    return {
      anytypeObjectId: row.anytype_object_id,
      issueNumber: row.issue_number,
      toolName: row.tool_name || "",
      issueUrl: row.issue_url || "",
      status: row.status,
      whatsappChatId: row.whatsapp_chat_id || "",
      whatsappMsgId: row.whatsapp_msg_id || "",
      tags,
      category: row.category || "",
      radar: row.radar || "",
      considerations: row.considerations || "",
    };
  };

  const upsert = (card) => {
    const normalized = {
      anytypeObjectId: String(card.anytypeObjectId),
      issueNumber: Number(card.issueNumber),
      toolName: String(card.toolName || ""),
      issueUrl: String(card.issueUrl || ""),
      status: String(card.status || "awaiting_approval"),
      whatsappChatId: String(card.whatsappChatId || ""),
      whatsappMsgId: String(card.whatsappMsgId || ""),
      tags: Array.isArray(card.tags) ? card.tags : [],
      category: String(card.category || ""),
      radar: String(card.radar || ""),
      considerations: String(card.considerations || ""),
    };
    if (db) {
      db.prepare(
        `INSERT INTO devpedia_review_cards (
           anytype_object_id, issue_number, tool_name, issue_url, status,
           whatsapp_chat_id, whatsapp_msg_id, tags_json, category, radar, considerations, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
         ON CONFLICT(anytype_object_id) DO UPDATE SET
           issue_number = excluded.issue_number,
           tool_name = excluded.tool_name,
           issue_url = excluded.issue_url,
           status = excluded.status,
           whatsapp_chat_id = excluded.whatsapp_chat_id,
           whatsapp_msg_id = excluded.whatsapp_msg_id,
           tags_json = excluded.tags_json,
           category = excluded.category,
           radar = excluded.radar,
           considerations = excluded.considerations,
           updated_at = CURRENT_TIMESTAMP`,
      ).run(
        normalized.anytypeObjectId,
        normalized.issueNumber,
        normalized.toolName,
        normalized.issueUrl,
        normalized.status,
        normalized.whatsappChatId,
        normalized.whatsappMsgId,
        JSON.stringify(normalized.tags),
        normalized.category,
        normalized.radar,
        normalized.considerations,
      );
    } else {
      mem.set(normalized.anytypeObjectId, normalized);
    }
    return normalized;
  };

  const getByObjectId = (objectId) => {
    const key = String(objectId || "").trim();
    if (!key) return null;
    if (db) {
      return rowToCard(db.prepare("SELECT * FROM devpedia_review_cards WHERE anytype_object_id = ?").get(key));
    }
    return mem.get(key) || null;
  };

  const getByMessage = (chatId, messageId) => {
    const c = String(chatId || "").trim();
    const m = String(messageId || "").trim();
    if (!c || !m) return null;
    if (db) {
      return rowToCard(
        db
          .prepare("SELECT * FROM devpedia_review_cards WHERE whatsapp_chat_id = ? AND whatsapp_msg_id = ?")
          .get(c, m),
      );
    }
    for (const card of mem.values()) {
      if (card.whatsappChatId === c && card.whatsappMsgId === m) return card;
    }
    return null;
  };

  const updateStatus = (objectId, status) => {
    const key = String(objectId || "").trim();
    if (!key) return false;
    if (db) {
      const info = db
        .prepare("UPDATE devpedia_review_cards SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE anytype_object_id = ?")
        .run(String(status), key);
      return info.changes > 0;
    }
    const existing = mem.get(key);
    if (!existing) return false;
    mem.set(key, { ...existing, status: String(status) });
    return true;
  };

  return { upsert, getByObjectId, getByMessage, updateStatus };
};

/** Cliente REST leve para o Anytype Heart local (sem depender de MCP nem sobrescrever markdown). */
export const createAnytypeClient = ({
  apiUrl,
  apiKey,
  apiVersion = "2025-11-08",
  spaceId,
  fetchFn = fetch,
  timeoutMs = 15_000,
} = {}) => {
  const baseUrl = String(apiUrl || "").replace(/\/+$/, "");

  const request = async (path, init = {}) => {
    const res = await fetchFn(`${baseUrl}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Anytype-Version": apiVersion,
        "Content-Type": "application/json",
        ...(init.headers || {}),
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      const err = new Error(`Anytype HTTP ${res.status} em ${init.method || "GET"} ${path}: ${detail.slice(0, 160)}`);
      err.status = res.status;
      throw err;
    }
    return res.json();
  };

  const searchByType = async (typeKey) => {
    const results = [];
    let offset = 0;
    const limit = 100;
    for (let page = 0; page < 10; page++) {
      const data = await request(`/v1/spaces/${encodeURIComponent(spaceId)}/search?offset=${offset}&limit=${limit}`, {
        method: "POST",
        body: JSON.stringify({
          types: [typeKey],
          sort: { property_key: "last_modified_date", direction: "desc" },
        }),
      });
      const items = Array.isArray(data?.data) ? data.data : [];
      results.push(...items);
      if (!data?.pagination?.has_more || items.length === 0) break;
      offset += limit;
    }
    return results;
  };

  const getObject = async (objectId) => {
    const data = await request(`/v1/spaces/${encodeURIComponent(spaceId)}/objects/${encodeURIComponent(objectId)}?format=md`);
    return data?.object || data;
  };

  /** Atualiza exclusivamente propriedades do objeto (omite `markdown` para preservar blocos ricos). */
  const updateProperties = async (objectId, properties) => {
    return request(`/v1/spaces/${encodeURIComponent(spaceId)}/objects/${encodeURIComponent(objectId)}`, {
      method: "PATCH",
      body: JSON.stringify({ properties }),
    });
  };

  return { searchByType, getObject, updateProperties };
};

/**
 * Orquestra o poller do board "Avaliacao DevPedia" no Anytype e a aprovacao por reacao 👍 / 👎.
 */
export const createDevpediaReviewBoard = ({
  anytypeConfig,
  anytypeClient = null,
  publisher,
  cardStore = createReviewCardStore(),
  issueMsgStore = createIssueMessageStore(),
  approverJids = [],
  approverSource = "",
  resolveGroupId,
  sendGroupReply,
  logger = console,
  now = () => Date.now(),
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
} = {}) => {
  const enabled = Boolean(anytypeConfig?.enabled && publisher?.enabled);
  const client =
    anytypeClient ||
    (anytypeConfig?.enabled
      ? createAnytypeClient({
          apiUrl: anytypeConfig.apiUrl,
          apiKey: anytypeConfig.apiKey,
          apiVersion: anytypeConfig.apiVersion,
          spaceId: anytypeConfig.spaceId,
        })
      : null);

  const statusPropKey = anytypeConfig?.statusPropertyKey || "review_status";
  const statusKeys = anytypeConfig?.statusKeys || {
    ready: "pronto_revisao",
    awaiting: "aguardando_aprovacao",
    published: "publicado",
    rejected: "rejeitado",
    error: "erro",
  };
  const statusTagIds = anytypeConfig?.statusTagIds || {};

  let pollInFlight = false;
  let pollTimer = null;
  const actionInFlight = new Set();

  const patchCardStatus = async (
    objectId,
    statusKey,
    { whatsappMsgId = null, existingLog = "", logEntry = "", updateLog = true } = {},
  ) => {
    if (!client) return false;
    const tagId = statusTagIds[statusKey];
    const props = [];
    if (tagId) props.push({ key: statusPropKey, select: tagId });
    if (whatsappMsgId) props.push({ key: "whatsapp_msg_id", text: String(whatsappMsgId) });
    if (updateLog && logEntry) props.push({ key: "agent_log", text: appendAgentLog(existingLog, logEntry, now) });
    if (props.length === 0) return false;
    try {
      await client.updateProperties(objectId, props);
      return true;
    } catch (err) {
      logger.warn?.(`[DevpediaBoard] Falha ao atualizar card ${objectId} no Anytype:`, err?.message || err);
      return false;
    }
  };

  const pollOnce = async () => {
    if (!enabled || !client) return { checked: 0, notified: 0, skipped: 0, errors: 0, rehydrated: 0, reconciled: 0 };
    if (pollInFlight) return { checked: 0, notified: 0, skipped: 0, errors: 0, rehydrated: 0, reconciled: 0, busy: true };
    pollInFlight = true;

    let checked = 0;
    let notified = 0;
    let skipped = 0;
    let errors = 0;
    let rehydrated = 0;
    let reconciled = 0;

    try {
      const items = await client.searchByType(anytypeConfig.typeKey || "avaliacao_devpedia");
      const parsedItems = items.map(parseReviewCard).filter(Boolean);
      const readyItems = parsedItems.filter((c) => c.statusKey === statusKeys.ready);
      const awaitingItems = parsedItems.filter((c) => c.statusKey === statusKeys.awaiting && c.whatsappMsgId);
      checked = readyItems.length;

      // 1) Reidrata cards em aguardando_aprovacao se SQLite foi recriado/restaurado
      for (const summary of awaitingItems) {
        if (cardStore.getByObjectId(summary.objectId)) continue;
        try {
          const fullObj = await client.getObject(summary.objectId);
          const card = parseReviewCard(fullObj);
          if (!card || card.statusKey !== statusKeys.awaiting || !card.issueNumber || !card.whatsappMsgId) continue;
          const originMsg = issueMsgStore.get(card.issueNumber);
          const chatId = originMsg?.chatId || (typeof resolveGroupId === "function" ? await resolveGroupId() : "");
          if (!chatId) continue;
          cardStore.upsert({
            anytypeObjectId: card.objectId,
            issueNumber: card.issueNumber,
            toolName: card.name,
            issueUrl: card.issueUrl,
            status: "awaiting_approval",
            whatsappChatId: chatId,
            whatsappMsgId: card.whatsappMsgId,
            tags: card.tags,
            category: card.category,
            radar: card.radar,
            considerations: card.considerations,
          });
          rehydrated++;
        } catch (err) {
          logger.warn?.(`[DevpediaBoard] Falha ao reidratar card ${summary.objectId}:`, err?.message || err);
        }
      }

      // 2) Processa cards novos em pronto_revisao
      for (const summary of readyItems) {
        const objectId = summary.objectId;
        const existing = cardStore.getByObjectId(objectId);

        // Reconcilia caso o envio no WhatsApp tenha ocorrido mas o PATCH anterior no Anytype falhou
        if (existing && existing.status === "awaiting_approval" && existing.whatsappMsgId) {
          const ok = await patchCardStatus(objectId, statusKeys.awaiting, {
            whatsappMsgId: existing.whatsappMsgId,
            existingLog: summary.agentLog,
            logEntry: `reconciliado status aguardando_aprovacao (issue #${existing.issueNumber}, msg ${existing.whatsappMsgId})`,
            updateLog: Boolean(summary.agentLog),
          });
          if (ok) reconciled++;
          else skipped++;
          continue;
        }
        if (existing && existing.status !== "error") {
          skipped++;
          continue;
        }

        let fullObj;
        try {
          fullObj = await client.getObject(objectId);
        } catch (err) {
          errors++;
          logger.warn?.(`[DevpediaBoard] Falha ao ler card ${objectId}:`, err?.message || err);
          continue;
        }

        const card = parseReviewCard(fullObj);
        if (!card || card.statusKey !== statusKeys.ready) {
          skipped++;
          continue;
        }

        if (!card.issueNumber) {
          errors++;
          await patchCardStatus(objectId, statusKeys.error, {
            existingLog: card.agentLog,
            logEntry: "bloqueado: faltou github_issue_number ou URL github_issue valida",
          });
          continue;
        }

        const originMsg = issueMsgStore.get(card.issueNumber);
        const chatId = originMsg?.chatId || (typeof resolveGroupId === "function" ? await resolveGroupId() : "");
        if (!chatId) {
          skipped++;
          logger.warn?.(`[DevpediaBoard] Grupo Sommelier ainda indisponivel para notificar card ${objectId} (issue #${card.issueNumber}).`);
          continue;
        }

        const quoted = originMsg
          ? {
              messageId: originMsg.messageId,
              participant: originMsg.requesterJid || undefined,
              text: originMsg.quotedText || "",
            }
          : null;

        const messageText = formatReviewGroupMessage(card);
        let sent;
        try {
          sent = await sendGroupReply(chatId, messageText, quoted);
        } catch (err) {
          errors++;
          logger.warn?.(
            `[DevpediaBoard] Excecao ao enviar consideracoes da issue #${card.issueNumber} no grupo:`,
            err?.message || err,
          );
          continue;
        }
        if (!sent?.ok || !sent?.messageId) {
          errors++;
          logger.warn?.(
            `[DevpediaBoard] Nao foi possivel enviar consideracoes da issue #${card.issueNumber} no grupo: ${sent?.error || "sem messageId"}`,
          );
          continue;
        }

        // Persiste imediatamente em SQLite antes do PATCH no Anytype para evitar reenvio em caso de falha transitoria.
        cardStore.upsert({
          anytypeObjectId: objectId,
          issueNumber: card.issueNumber,
          toolName: card.name,
          issueUrl: card.issueUrl,
          status: "awaiting_approval",
          whatsappChatId: chatId,
          whatsappMsgId: sent.messageId,
          tags: card.tags,
          category: card.category,
          radar: card.radar,
          considerations: card.considerations,
        });

        await patchCardStatus(objectId, statusKeys.awaiting, {
          whatsappMsgId: sent.messageId,
          existingLog: card.agentLog,
          logEntry: `consideracoes enviadas no grupo (issue #${card.issueNumber}, msg ${sent.messageId})`,
        });

        notified++;
      }
    } catch (err) {
      errors++;
      logger.warn?.("[DevpediaBoard] Erro no poll do Anytype:", err?.message || err);
    } finally {
      pollInFlight = false;
    }

    return { checked, notified, skipped, errors, rehydrated, reconciled };
  };

  const handleReaction = async ({
    chatId,
    targetMessageId,
    emoji,
    participant = "",
    participantAlt = "",
    remoteJid = "",
    fromMe = false,
    selfJids = [],
  } = {}) => {
    const decision = classifyApprovalReaction(emoji);
    if (!decision) return { handled: false, reason: "unsupported_emoji" };

    const card = cardStore.getByMessage(chatId, targetMessageId);
    if (!card || card.status !== "awaiting_approval") {
      return { handled: false, reason: "not_pending_card" };
    }

    const authorized = isAuthorizedApprover(
      { participant, participantAlt, remoteJid, fromMe, selfJids },
      approverJids,
    );
    if (!authorized) {
      logger.warn?.(
        `[DevpediaBoard] Reacao ${emoji} ignorada na issue #${card.issueNumber}: remetente nao autorizado (${participant || participantAlt || "desconhecido"}).`,
      );
      return { handled: false, reason: "unauthorized" };
    }

    if (actionInFlight.has(card.anytypeObjectId)) {
      return { handled: true, reason: "in_flight" };
    }
    actionInFlight.add(card.anytypeObjectId);

    const quotedApproval = { messageId: targetMessageId, fromMe: true, text: card.toolName || "" };
    try {
      // Recarrega do store apos adquirir o lock para evitar race condition.
      const freshCard = cardStore.getByObjectId(card.anytypeObjectId);
      if (!freshCard || freshCard.status !== "awaiting_approval") {
        return { handled: false, reason: "already_processed" };
      }

      let latestLog = "";
      let logLoaded = false;
      if (client) {
        try {
          const obj = await client.getObject(freshCard.anytypeObjectId);
          const parsed = parseReviewCard(obj);
          if (parsed) {
            latestLog = parsed.agentLog || "";
            logLoaded = true;
          }
        } catch {
          logLoaded = false;
        }
      }

      if (decision === "reject") {
        cardStore.updateStatus(freshCard.anytypeObjectId, "rejected");
        await patchCardStatus(freshCard.anytypeObjectId, statusKeys.rejected, {
          existingLog: latestLog,
          logEntry: `rejeitada via reacao ${emoji} no WhatsApp (issue #${freshCard.issueNumber} mantida sem aprovacao)`,
          updateLog: logLoaded,
        });
        await sendGroupReply(
          chatId,
          `🗑️ *${freshCard.toolName || `Issue #${freshCard.issueNumber}`}* rejeitada — não publicada no DevPedia.`,
          quotedApproval,
        );
        return { handled: true, reason: "rejected", issueNumber: freshCard.issueNumber };
      }

      const approval = await publisher.approveAndEnrich({
        issueNumber: freshCard.issueNumber,
        tags: freshCard.tags,
        category: freshCard.category,
        radar: freshCard.radar,
        considerations: freshCard.considerations,
      });

      if (approval.status !== "approved") {
        await sendGroupReply(
          chatId,
          `❌ Não consegui publicar *${freshCard.toolName || `Issue #${freshCard.issueNumber}`}* no DevPedia (${String(approval.error || approval.status).slice(0, 120)}). Pode tentar reagir com 👍 novamente.`,
          quotedApproval,
        );
        return { handled: true, reason: "publish_failed", error: approval.error || approval.status };
      }

      cardStore.updateStatus(freshCard.anytypeObjectId, "published");
      await patchCardStatus(freshCard.anytypeObjectId, statusKeys.published, {
        existingLog: latestLog,
        logEntry: `publicada via 👍 no WhatsApp (issue #${freshCard.issueNumber}, ${approval.tags.length} tag(s)${approval.radar ? `, radar:${approval.radar}` : ""})`,
        updateLog: logLoaded,
      });

      const radarInfo = approval.radar ? ` · radar: *${approval.radar}*` : "";
      await sendGroupReply(
        chatId,
        `✅ *${approval.name}* publicada no DevPedia! (issue #${approval.issueNumber} aprovada com ${approval.tags.length} tag(s)${radarInfo})\n🔗 ${approval.devpediaUrl}`,
        quotedApproval,
      );
      return { handled: true, reason: "published", issueNumber: freshCard.issueNumber, devpediaUrl: approval.devpediaUrl };
    } finally {
      actionInFlight.delete(card.anytypeObjectId);
    }
  };

  const start = () => {
    if (!enabled || pollTimer) return false;
    const validApprovers = (Array.isArray(approverJids) ? approverJids : []).map(normalizeIdentity).filter(Boolean);
    if (validApprovers.length === 0) {
      logger.warn?.(
        "[DevpediaBoard] Poller NAO iniciado: nenhum aprovador configurado (defina DEVPEDIA_APPROVER_JIDS para autorizar 👍/👎).",
      );
      return false;
    }
    if (approverSource === "BOT_PHONE_NUMBER") {
      logger.warn?.(
        "[DevpediaBoard] DEVPEDIA_APPROVER_JIDS nao definido; usando fallback BOT_PHONE_NUMBER. Se voce aprova de outro numero, configure DEVPEDIA_APPROVER_JIDS.",
      );
    }
    const intervalMs = Math.max(10_000, Number(anytypeConfig.pollIntervalMs) || 60_000);
    pollTimer = setIntervalFn(() => {
      void pollOnce();
    }, intervalMs);
    pollTimer?.unref?.();
    logger.log?.(
      `[DevpediaBoard] Poller do Anytype ativo (tipo=${anytypeConfig.typeKey}, intervalo=${intervalMs}ms, aprovadores=${validApprovers.length}${approverSource ? `, origem=${approverSource}` : ""}).`,
    );
    return true;
  };

  const stop = () => {
    if (!pollTimer) return;
    clearIntervalFn(pollTimer);
    pollTimer = null;
  };

  return {
    enabled,
    pollOnce,
    handleReaction,
    start,
    stop,
  };
};
