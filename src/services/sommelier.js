import { createHmac, timingSafeEqual } from "node:crypto";
import { buildPublishReply, parsePublishCommand } from "./devpedia.js";

/**
 * Integracao com o tool-sommelier (https://github.com/ApenasGabs/tool-sommelier).
 * O G_aBot so escuta o grupo, repassa os links para a API e devolve o veredito no grupo.
 */

const SUPPORTED_LINK_RE =
  /https?:\/\/(?:www\.)?(?:instagram\.com\/(?:[A-Za-z0-9._]+\/)?(?:reel|reels|p|tv)\/[A-Za-z0-9_-]{5,}|github\.com\/[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}|npmjs\.com\/package\/(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*|pypi\.org\/project\/[A-Za-z0-9][A-Za-z0-9._-]*)[^\s]*/gi;

export const MAX_LINKS_PER_MESSAGE = 3;

const normalizeName = (value) =>
  String(value || "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .trim()
    .toLowerCase();

export const isSommelierGroup = ({ chatId, groupName }, config) => {
  if (!config?.enabled || !String(chatId || "").endsWith("@g.us")) return false;
  if (config.groupId) return chatId === config.groupId;
  return normalizeName(groupName) === normalizeName(config.groupName);
};

export const extractSommelierLinks = (text) => {
  const links = [];
  for (const match of String(text || "").matchAll(SUPPORTED_LINK_RE)) {
    const url = match[0].replace(/[).,;!?]+$/, "");
    if (!links.includes(url)) links.push(url);
    if (links.length >= MAX_LINKS_PER_MESSAGE) break;
  }
  return links;
};

export const createRateLimiter = ({ max, windowMs, now = () => Date.now() }) => {
  const hits = new Map();
  return (key, cost = 1) => {
    const current = now();
    const recent = (hits.get(key) || []).filter((ts) => current - ts < windowMs);
    if (recent.length + cost > max) {
      hits.set(key, recent);
      return false;
    }
    for (let i = 0; i < cost; i++) recent.push(current);
    hits.set(key, recent);
    return true;
  };
};

/** Ticket assinado pelo proprio G_aBot: impede que um callback forjado mande mensagem para outro chat. */
export const createTicket = (chatId, messageId, secret) =>
  createHmac("sha256", secret).update(`${chatId}|${messageId}`).digest("hex");

const safeEqual = (a, b) => {
  const left = Buffer.from(String(a || ""));
  const right = Buffer.from(String(b || ""));
  return left.length === right.length && timingSafeEqual(left, right);
};

export const verifyTicket = (chatId, messageId, ticket, secret) =>
  Boolean(secret) && safeEqual(createTicket(chatId, messageId, secret), ticket);

/** Verifica X-Sommelier-Signature (sha256=<hmac do corpo bruto>). */
export const verifySommelierSignature = (rawBody, signature, secret) => {
  if (!secret || !signature) return false;
  const expected = `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;
  return safeEqual(expected, signature);
};

export const requestEvaluation = async ({ url, chatId, messageId, quotedText, requester }, config, fetchFn = fetch) => {
  const headers = { "Content-Type": "application/json" };
  if (config.apiToken) headers.Authorization = `Bearer ${config.apiToken}`;
  const body = {
    url,
    metadata: {
      source: "gabot",
      chatId,
      messageId,
      requester,
      quotedText: String(quotedText || "").slice(0, 200),
      ticket: createTicket(chatId, messageId, config.webhookSecret),
    },
  };
  if (config.callbackUrl) body.callbackUrl = config.callbackUrl;

  const res = await fetchFn(`${config.apiUrl.replace(/\/$/, "")}/evaluations`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`Sommelier HTTP ${res.status} ${detail.slice(0, 160)}`.trim());
  }
  return res.json();
};

/**
 * Trata uma mensagem do grupo Sommelier. Nunca lanca: erros viram resposta no grupo.
 * `reply(text)` deve responder citando a mensagem original.
 */
export const handleSommelierMessage = async ({
  chatId,
  messageId,
  authorId,
  text,
  reply,
  config,
  limiter,
  fetchFn,
  publisher = null,
  publishFlow = null,
  onPublished = null,
}) => {
  if (publishFlow) {
    const flowResult = await publishFlow.handleMessage({ chatId, authorId, text, reply });
    if (flowResult?.handled) return flowResult;
  }

  const command = parsePublishCommand(text);
  if (command) {
    return handlePublishCommand({
      command,
      chatId,
      messageId,
      authorId,
      quotedText: text,
      reply,
      config,
      limiter,
      publisher,
      publishFlow,
      onPublished,
    });
  }

  const links = extractSommelierLinks(text);
  if (links.length === 0) return { handled: false, reason: "no_links" };

  if (!limiter(authorId, links.length)) {
    await reply(`⏳ Calma, sommelier tambem descansa. Limite de ${config.rateLimitMax} links a cada ${Math.round(config.rateLimitWindowMs / 60000)} min por pessoa.`);
    return { handled: true, reason: "rate_limited" };
  }

  const accepted = [];
  const failed = [];
  for (const url of links) {
    try {
      await requestEvaluation({ url, chatId, messageId, quotedText: text, requester: authorId }, config, fetchFn);
      accepted.push(url);
    } catch (err) {
      failed.push(`${url} (${err instanceof Error ? err.message : String(err)})`);
    }
  }

  if (accepted.length > 0) {
    await reply(`🍷 Avaliando ${accepted.length === 1 ? "a ferramenta" : `${accepted.length} links`}... ja volto com o veredito.`);
  }
  if (failed.length > 0) {
    await reply(`❌ Nao consegui enviar para avaliacao:\n${failed.join("\n")}`);
  }
  return { handled: true, reason: accepted.length > 0 ? "requested" : "failed", accepted, failed };
};

/** `!publicar <link GitHub | dono/repo>`: envia a ferramenta ao devpedia sem depender do veredito. */
const handlePublishCommand = async ({
  command,
  chatId,
  messageId,
  authorId,
  quotedText = "",
  reply,
  config,
  limiter,
  publisher,
  publishFlow = null,
  onPublished = null,
}) => {
  if (!publisher?.enabled) {
    await reply("📚 A publicação no devpedia não está ativada neste bot.");
    return { handled: true, reason: "publish_disabled" };
  }
  if (command.targets.length === 0) {
    await reply("📚 Uso: !publicar https://github.com/dono/repositorio (ou dono/repositorio). Até 3 por mensagem, só GitHub. Para avaliar um Reels, mande o link sem o comando.");
    return { handled: true, reason: "publish_usage" };
  }
  if (!limiter(authorId, command.targets.length)) {
    await reply(`⏳ Calma, sommelier tambem descansa. Limite de ${config.rateLimitMax} links a cada ${Math.round(config.rateLimitWindowMs / 60000)} min por pessoa.`);
    return { handled: true, reason: "rate_limited" };
  }

  const suggestedBy = publishFlow?.getGithubLogin?.(authorId) || null;
  const published = [];
  for (const target of command.targets) {
    const item = await publisher.publish({ repoUrl: target.url, suggestedBy });
    published.push(item);
    if (typeof onPublished === "function" && (item.status === "created" || item.status === "exists") && item.number) {
      try {
        await onPublished(item, { chatId, messageId, requesterJid: authorId, quotedText });
      } catch {
        // registro auxiliar de contexto: nao bloqueia a resposta
      }
    }
  }
  const invalid = command.invalid.map((input) => ({ status: "invalid", input }));
  await reply(buildPublishReply({ published: [...published, ...invalid] }));
  return { handled: true, reason: "published", published };
};

/** Monta o texto final a partir do payload do webhook (job do tool-sommelier). */
export const buildResultText = (payload) => {
  if (payload?.status === "done" && typeof payload.text === "string" && payload.text.trim()) {
    return payload.text.trim().slice(0, 4000);
  }
  const reason = typeof payload?.error === "string" && payload.error ? payload.error : "erro desconhecido";
  return `❌ Nao consegui avaliar ${payload?.url || "esse link"}: ${reason.slice(0, 300)}`;
};

/** Chave de dedupe de uma entrega: `id` do job (UUID estavel entre tentativas) ou chatId|messageId|url. */
export const deliveryKey = (payload, chatId, messageId) => {
  const id = typeof payload?.id === "string" ? payload.id.trim() : "";
  if (id) return `job:${id.slice(0, 100)}`;
  return `msg:${chatId}|${messageId}|${String(payload?.url || "").slice(0, 300)}`;
};

/**
 * Deduplica reentregas do webhook do tool-sommelier (ate 3 tentativas, timeout de 10s).
 * - Em andamento: a reentrega aguarda a MESMA entrega e recebe o mesmo resultado.
 * - Sucesso (`ok: true`): memorizado por `ttlMs` (teto `max`, descarta os mais antigos).
 * - Falha: esquecida, para a proxima tentativa entregar de novo (nenhum veredito perdido).
 * `run(key, fn)` -> { duplicate, result }, onde `result` e o retorno de `fn()`.
 */
export const createDeliveryDeduper = ({ ttlMs = 60 * 60 * 1000, max = 1000, now = () => Date.now() } = {}) => {
  const inflight = new Map(); // key -> Promise<result>
  const delivered = new Map(); // key -> { result, at } (ordem de insercao = mais antigo primeiro)

  // Remove expirados e os mais antigos ate o mapa caber em `max` (chamado tambem logo apos cada insercao).
  const prune = () => {
    const cutoff = now() - ttlMs;
    for (const [key, entry] of delivered) {
      if (entry.at > cutoff && delivered.size <= max) break;
      delivered.delete(key);
    }
  };

  const run = async (key, fn) => {
    // Sem reservar espaco aqui: com o mapa cheio isso descartaria a chave de uma reentrega antes de checa-la.
    prune();
    const done = delivered.get(key);
    if (done) return { duplicate: true, result: done.result };
    if (inflight.has(key)) return { duplicate: true, result: await inflight.get(key) };

    const task = Promise.resolve()
      .then(fn)
      .then((result) => {
        if (result?.ok) {
          delivered.set(key, { result, at: now() });
          prune(); // entregas concorrentes terminando juntas tambem respeitam o teto
        }
        return result;
      })
      .finally(() => inflight.delete(key));
    inflight.set(key, task);
    return { duplicate: false, result: await task };
  };

  return { run, size: () => delivered.size };
};
