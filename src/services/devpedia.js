import { createSign } from "node:crypto";
import { readFileSync } from "node:fs";

/**
 * Publica ferramentas avaliadas pelo tool-sommelier no devpedia (https://github.com/ApenasGabs/devpedia).
 * O devpedia so le issues com a label `ferramenta`; esta integracao cria essas issues no formato do
 * Issue Form "Sugerir ferramenta". O workflow do devpedia reavalia o link e a moderacao aplica `aprovado`.
 *
 * O repositorio e publico: nenhum dado do participante (telefone, nome, id) entra na issue —
 * apenas o @usuario-do-github explicitamente informado pelo participante (opcional).
 */

export const TOOL_LABEL = "ferramenta";
export const APPROVED_LABEL = "aprovado";
export const CURADORIA_MARKER = "<!-- devpedia:curadoria -->";
export const VALID_RADAR_RINGS = new Set(["adotar", "testar", "avaliar", "evitar"]);
export const DEFAULT_AUTO_LEVELS = ["green", "yellow"];
export const MAX_PUBLISH_TARGETS = 3;
const MAX_LIST_PAGES = 10;
const NO_RESPONSE = "_No response_";

const VERDICT_LABEL = {
  green: "🟢 vale testar",
  yellow: "🟡 com ressalvas",
  red: "🔴 hype ou abandonado",
};

// Tolerante de proposito: contas antigas do GitHub tem hifen no fim ou "--". Lixo sintaticamente valido
// (ex.: "e/ou") e barrado no publish, que confere a existencia do repositorio na API.
const OWNER_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const GITHUB_LOGIN_RE = /^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}$/i;
const NAME_RE = /^[A-Za-z0-9._-]{1,100}$/;
// Primeiro segmento de rotas do proprio GitHub que nao sao donos de repositorio.
const RESERVED_OWNERS = new Set(
  (
    "about account apps blog collections contact customer-stories enterprise events explore features " +
    "issues join login logout marketplace new notifications organizations orgs pricing pulls readme search " +
    "security settings site sponsors stars team teams topics trending users"
  ).split(" "),
);

/**
 * Normaliza `https://github.com/dono/repo[...]` ou `dono/repo` para a URL canonica do repositorio.
 * Retorna null para qualquer outra coisa (outros hosts, protocolos, rotas reservadas do GitHub).
 * Validacao apenas sintatica: a existencia do repositorio e conferida no publish.
 */
export const normalizeGithubRepo = (input) => {
  const raw = String(input || "").trim().replace(/[).,;!?]+$/, "");
  if (!raw) return null;

  let owner;
  let name;
  if (/^https?:\/\//i.test(raw)) {
    let url;
    try {
      url = new URL(raw);
    } catch {
      return null;
    }
    const host = url.hostname.toLowerCase();
    if (host !== "github.com" && host !== "www.github.com") return null;
    [owner, name] = url.pathname.split("/").filter(Boolean);
  } else {
    const parts = raw.split("/");
    if (parts.length !== 2) return null;
    [owner, name] = parts;
  }

  name = String(name || "").replace(/\.git$/i, "");
  owner = String(owner || "");
  if (!OWNER_RE.test(owner) || RESERVED_OWNERS.has(owner.toLowerCase())) return null;
  if (!NAME_RE.test(name) || name === "." || name === "..") return null;
  return { owner, name, url: `https://github.com/${owner}/${name}`, key: `${owner}/${name}`.toLowerCase() };
};

const ZWSP = "​";
// Controle C0/C1 e marcas bidi (ex.: U+202E inverte o texto exibido). O ZWSP inserido abaixo nao entra aqui.
const UNSAFE_CHARS_RE = /[\u0000-\u001F\u007F-\u009F‎‏‪-‮⁦-⁩]/g;

/**
 * Texto livre controlado por terceiros (descricao do repo, legenda) indo para uma issue publica:
 * uma linha, sem HTML, e com as construcoes que o GitHub transformaria em link/notificacao quebradas
 * por um espaco invisivel (mantem o texto legivel no site do devpedia, sem barras de escape).
 */
export const sanitizeText = (value, max = 300) =>
  String(value || "")
    .replace(/[\r\n]+/g, " ")
    .replace(UNSAFE_CHARS_RE, "")
    .replace(/[<>]/g, "")
    .replace(/^#+\s*/, "")
    .replace(/@(?=[A-Za-z0-9_-])/g, `@${ZWSP}`) // @menções
    .replace(/#(?=\d)/g, `#${ZWSP}`) // #12 e dono/repo#12 (referencias cruzadas)
    .replace(/\bGH-(?=\d)/gi, (m) => `${m.slice(0, 2)}${ZWSP}-`) // GH-12
    .replace(/\]\(/g, "] (") // [texto](url) e ![img](url)
    .replace(/:\/\//g, `:${ZWSP}//`) // autolink de URL
    .replace(/\bwww\./gi, (m) => `${m.slice(0, 3)}${ZWSP}.`) // autolink www.
    .replace(/\s{2,}/g, " ")
    .trim()
    .slice(0, max);

const safeSourceUrl = (value) => {
  try {
    const url = new URL(String(value || ""));
    const host = url.hostname.toLowerCase();
    if (url.protocol !== "https:" || !(host === "instagram.com" || host.endsWith(".instagram.com"))) return null;
    return `${url.origin}${url.pathname}`;
  } catch {
    return null;
  }
};

const OSI_LICENSES = new Set([
  "MIT", "Apache-2.0", "GPL-2.0", "GPL-3.0", "LGPL-2.1", "LGPL-3.0", "AGPL-3.0",
  "BSD-2-Clause", "BSD-3-Clause", "MPL-2.0", "ISC", "Unlicense", "0BSD", "CC0-1.0",
]);

const CATEGORY_RULES = [
  ["MCP & Servidores de Agentes", /(@modelcontextprotocol|\b(mcp(?:\s+servers?|\s+clients?)?|model\s+context\s+protocol|fastmcp)\b)/i],
  ["IA, LLMs & Agentes", /\b(llm|gpt|openai|anthropic|claude|gemini|ollama|vllm|ai\s+agents?|agentes?(?:\s+de)?\s+ia|coding\s+agents?|rag|embeddings?|machine\s+learning|agentic)\b/i],
  ["Homelab & Self-host", /\b(self-?host(?:ed|ing)?|homelab|home\s+server|docker\s+compose|coolify|dokploy|casaos|zimaos|proxmox|tailscale|reverse\s+proxy|nas)\b/i],
  ["DevOps & Infra", /\b(devops|kubernetes|k8s|helm|ci\/cd|terraform|ansible|pulumi|github\s+actions|docker|containers?)\b/i],
  ["Banco de dados & ORM", /\b(database|banco\s+de\s+dados|orm|sql|postgres(?:ql)?|sqlite|mysql|mongodb|redis|vector\s+(?:db|database))\b/i],
  ["Design, UI & Prototipação", /\b(penpot|figma|excalidraw|wirefram(?:e|ing)|design\s+tokens?|prototyping|ui\/ux|icon(?:s|\s+library))\b/i],
  ["Testes & Qualidade", /\b(test(?:ing|s)?|e2e|unit\s+tests?|playwright|vitest|jest|cypress|lint(?:er|ing)?|code\s+review)\b/i],
  ["Automação & Bots", /\b(automa(?:tion|ção|cao)|workflows?\s+automation|(?:discord|telegram|whatsapp|slack)\s+bots?|chat\s*bots?|scrap(?:er|ing)|crawler|webhooks?)\b/i],
  ["Observabilidade & SRE", /\b(observability|monitoring|metrics|logs?|tracing|grafana|prometheus|uptime|alerting)\b/i],
  ["Segurança", /\b(security|segurança|auth(?:entication|orization)?|oauth|secrets?|vulnerabilit(?:y|ies)|encryption|2fa|sso)\b/i],
  ["Mobile & PWA", /\b(mobile|android|ios|react\s+native|flutter|pwa|postmarketos|phones?|tablets?)\b/i],
  ["Frontend & UI", /\b(frontend|front-end|ui\s+(?:kit|library|components?)|component\s+library|css|design\s+system|react\s+components?)\b/i],
  ["Backend & APIs", /\b(backend|back-end|api\s+(?:server|framework)|rest(?:ful)?\s+api|graphql|web\s+framework|http\s+server|rpc)\b/i],
  ["Produtividade & DX", /\b(productivity|developer\s+experience|dev\s+tools?|command[\s-]line|cli|terminal|tui|neovim|dotfiles|note[\s-]taking)\b/i],
];

const TAG_RULES = [
  ["self-hosted", /\b(self-?host(?:ed|ing)?|homelab|docker\s+compose)\b/i],
  ["roda-local", /\b(local-first|runs?\s+locally|roda\s+local|offline|ollama|sqlite|cli|desktop)\b/i],
  ["docker", /\b(docker|dockerfile|docker\s+compose|container(?:ized)?)\b/i],
  ["mcp-server", /(@modelcontextprotocol|\bmcp(?:\s+server)?\b|model\s+context\s+protocol)/i],
  ["agente-ia", /\b(ai\s+agents?|coding\s+agents?|agentic|autonomous\s+agent)\b/i],
  ["cli", /\b(cli|command[\s-]line|terminal|tui)\b/i],
  ["biblioteca", /\b(library|sdk|package|crate|module|orm|framework)\b/i],
];

/** Normaliza `@usuario`, `usuario` ou `https://github.com/usuario` para login GitHub valido, ou null. */
export const normalizeGithubLogin = (input) => {
  const raw = String(input || "").trim();
  if (!raw) return null;
  const urlMatch = raw.match(/^(?:https?:\/\/)?(?:www\.)?github\.com\/([a-z\d-]+)\/?$/i);
  const candidate = (urlMatch ? urlMatch[1] : raw.replace(/^@/, "")).trim();
  if (!GITHUB_LOGIN_RE.test(candidate) || RESERVED_OWNERS.has(candidate.toLowerCase())) return null;
  return candidate;
};

/** `!github @usuario` ou `!github limpar` -> { action, login?, raw? } ou null se nao for o comando. */
export const parseGithubCommand = (text) => {
  const match = String(text || "").trim().match(/^!github(?:\s+([\s\S]*))?$/i);
  if (!match) return null;
  const arg = String(match[1] || "").trim();
  if (!arg) return { action: "show" };
  if (/^(limpar|remover|apagar|clear|none)$/i.test(arg)) return { action: "clear" };
  const login = normalizeGithubLogin(arg.split(/\s+/)[0]);
  return login ? { action: "set", login } : { action: "invalid", raw: arg.slice(0, 80) };
};

/** Infere Categoria principal e Tags (alinhadas a taxonomy.json do devpedia) a partir dos metadados disponiveis. */
export const inferDevpediaMetadata = ({ name = "", description = "", topics = [], license = "", language = "" } = {}) => {
  const haystack = [name, description, ...(Array.isArray(topics) ? topics : []), language].filter(Boolean).join(" ");
  let category = "";
  for (const [label, rx] of CATEGORY_RULES) {
    if (rx.test(haystack)) {
      category = label;
      break;
    }
  }
  const tags = [];
  if (OSI_LICENSES.has(String(license || "").trim())) tags.push("open-source");
  for (const [tag, rx] of TAG_RULES) {
    if (rx.test(haystack) && !tags.includes(tag)) tags.push(tag);
  }
  return { category, tags };
};

/** Sanitiza uma tag individual para uso seguro em checkboxes da issue publica do DevPedia. */
export const sanitizeTag = (value) =>
  sanitizeText(String(value || "").replace(/^\s*[-*•]\s*(?:\[[xX ]\]\s*)?/, "").replace(/`/g, ""), 40)
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9à-ÿ_-]/gi, "")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);

/** Sanitiza um bloco multi-linha (consideracoes da curadoria) mantendo quebras de linha sem injetar mencoes/links/HTML. */
export const sanitizeMarkdownBlock = (value, max = 2500) => {
  const lines = String(value || "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return "";
      const bulletMatch = trimmed.match(/^([-*•]|\d+[.)])\s+(.+)$/);
      if (bulletMatch) {
        return `- ${sanitizeText(bulletMatch[2], 320)}`;
      }
      return sanitizeText(trimmed, 320);
    });
  return lines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, max);
};

export const slugifyToolName = (text) =>
  String(text || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);

/**
 * Atualiza a secao `### Tags` (fazendo merge seguro das tags existentes com as novas) e,
 * opcionalmente, preenche `### Categoria principal` se estava vazia ou `_No response_`.
 */
export const mergeIssueBodyFields = (body, { tags = [], category = "" } = {}) => {
  const normalizedTags = [];
  const seen = new Set();
  const pushTag = (raw) => {
    const clean = sanitizeTag(raw);
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    normalizedTags.push(clean);
  };

  const rawBody = String(body || "").replace(/\r\n?/g, "\n");
  const lines = rawBody.split("\n");
  const sections = [];
  let preamble = [];
  let current = null;

  for (const line of lines) {
    const headingMatch = line.match(/^###\s+(.+?)\s*$/);
    if (headingMatch) {
      if (current) sections.push(current);
      current = { heading: headingMatch[1], lines: [] };
    } else if (current) {
      current.lines.push(line);
    } else {
      preamble.push(line);
    }
  }
  if (current) sections.push(current);

  const tagsSection = sections.find((s) => s.heading.toLowerCase() === "tags");
  if (tagsSection) {
    for (const line of tagsSection.lines) {
      const m = line.match(/^\s*-\s*\[[xX]\]\s*(.+?)\s*$/);
      if (m?.[1]) pushTag(m[1]);
    }
  }
  for (const t of Array.isArray(tags) ? tags : []) pushTag(t);

  if (normalizedTags.length > 0) {
    const checkboxes = normalizedTags.map((t) => `- [x] ${t}`);
    if (tagsSection) {
      tagsSection.lines = ["", ...checkboxes, ""];
    } else {
      sections.push({ heading: "Tags", lines: ["", ...checkboxes, ""] });
    }
  }

  const cleanCategory = sanitizeText(category, 80);
  let effectiveCategory = "";
  const catSection = sections.find((s) => s.heading.toLowerCase() === "categoria principal");
  if (catSection) {
    const currentVal = catSection.lines.join("\n").trim();
    if ((!currentVal || currentVal === NO_RESPONSE) && cleanCategory) {
      catSection.lines = ["", cleanCategory, ""];
      effectiveCategory = cleanCategory;
    } else if (currentVal && currentVal !== NO_RESPONSE) {
      effectiveCategory = currentVal;
    }
  } else if (cleanCategory) {
    sections.push({ heading: "Categoria principal", lines: ["", cleanCategory, ""] });
    effectiveCategory = cleanCategory;
  }

  const parts = [];
  const preambleText = preamble.join("\n").trim();
  if (preambleText) parts.push(preambleText);
  for (const section of sections) {
    const content = section.lines.join("\n").trim();
    parts.push(`### ${section.heading}\n\n${content || NO_RESPONSE}`);
  }

  return {
    body: parts.join("\n\n"),
    tags: normalizedTags,
    category: effectiveCategory,
  };
};

/** Monta comentario idempotente de curadoria (tags + consideracoes) para a issue do DevPedia. */
export const buildCuradoriaComment = ({ tags = [], category = "", radar = "", considerations = "" } = {}) => {
  const cleanTags = [...new Set((Array.isArray(tags) ? tags : []).map(sanitizeTag).filter(Boolean))];
  const cleanCategory = sanitizeText(category, 80);
  const cleanRadar = VALID_RADAR_RINGS.has(String(radar || "").trim().toLowerCase())
    ? String(radar).trim().toLowerCase()
    : "";
  const cleanNotes = sanitizeMarkdownBlock(considerations);

  const blocks = [CURADORIA_MARKER, "### 🍷 Curadoria aprovada (Anytype → DevPedia)"];
  if (cleanTags.length > 0) {
    blocks.push(`**Tags aplicadas:** ${cleanTags.map((t) => `\`${t}\``).join(" · ")}`);
  }
  if (cleanCategory) {
    blocks.push(`**Categoria:** ${cleanCategory}`);
  }
  if (cleanRadar) {
    blocks.push(`**Radar:** \`radar:${cleanRadar}\``);
  }
  if (cleanNotes) {
    blocks.push(`#### Considerações\n\n${cleanNotes}`);
  }
  return blocks.join("\n\n");
};

/** Monta titulo/corpo/labels no mesmo formato que o Issue Form gera (lido por scripts/lib/parseIssue.mjs). */
export const buildDevpediaIssue = ({
  repo,
  description,
  sourceUrl,
  verdictLevel,
  suggestedBy = null,
  category = "",
  tags = [],
}) => {
  const what = sanitizeText(description) || NO_RESPONSE;
  const origin = ['Sugerida pelo grupo do WhatsApp "Sommelier de ferramentas"'];
  if (VERDICT_LABEL[verdictLevel]) origin.push(`(veredito do sommelier: ${VERDICT_LABEL[verdictLevel]})`);
  const source = safeSourceUrl(sourceUrl);
  const usage = `${origin.join(" ")}.${source ? ` Fonte: ${source}` : ""}`;
  const cleanCategory = sanitizeText(category, 80) || NO_RESPONSE;
  const cleanTags = Array.isArray(tags) && tags.length > 0
    ? tags.map((t) => `- [x] ${sanitizeText(t, 40)}`).filter((line) => line !== "- [x] ").join("\n")
    : NO_RESPONSE;
  const login = normalizeGithubLogin(suggestedBy);

  const sections = [
    ["Link principal", repo.url],
    ["O que é", what],
    ["Categoria principal", cleanCategory],
    ["Tags", cleanTags || NO_RESPONSE],
    ["Alternativas ou parecidas", NO_RESPONSE],
    ["Como você usa ou por que recomenda", usage],
  ];
  if (login) sections.push(["Sugerido por", `@${login}`]);

  return {
    title: repo.name.slice(0, 80),
    body: sections.map(([heading, value]) => `### ${heading}\n\n${value}`).join("\n\n"),
    labels: [TOOL_LABEL],
  };
};

/** Le o link principal de uma issue existente do devpedia. */
export const extractIssueLink = (body) => {
  const section = String(body || "").match(/^###\s+Link principal\s*$([\s\S]*?)(?=^###\s|(?![\s\S]))/m)?.[1] || "";
  // Aceita link escrito a mao: sem esquema, entre <>, dentro de [texto](url).
  // A fronteira (?<!...) impede casar gist.github.com, notgithub.com e evil.example/github.com.
  const found = section.match(/(?<![\w./-])(?:https?:\/\/)?(?:www\.)?github\.com\/[^\s<>()[\]]+/i)?.[0];
  return found ? normalizeGithubRepo(/^https?:\/\//i.test(found) ? found : `https://${found}`) : null;
};

/** `!publicar <link GitHub | dono/repo> ...` -> { targets, invalid } ou null se nao for o comando. */
export const parsePublishCommand = (text) => {
  const match = String(text || "").trim().match(/^!publicar(?:\s+([\s\S]*))?$/i);
  if (!match) return null;
  const targets = [];
  const invalid = [];
  for (const token of String(match[1] || "").split(/\s+/).filter(Boolean)) {
    const repo = normalizeGithubRepo(token);
    if (!repo) {
      invalid.push(token.slice(0, 80));
      continue;
    }
    if (!targets.some((t) => t.key === repo.key)) targets.push(repo);
    if (targets.length >= MAX_PUBLISH_TARGETS) break;
  }
  return { targets, invalid };
};

const base64url = (value) =>
  Buffer.from(typeof value === "string" ? value : JSON.stringify(value))
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");

/**
 * Autenticacao GitHub App nativa (RS256 JWT + installation token com cache).
 * Zero dependencias externas; renova o token automaticamente 60s antes de expirar.
 */
export const createGitHubAppAuth = ({
  appId,
  privateKey = "",
  privateKeyPath = "",
  repo,
  fetchFn = fetch,
  logger = console,
  now = () => Date.now(),
}) => {
  let cachedPem = null;
  let cachedToken = null;
  let expiresAtMs = 0;
  let inFlightToken = null;

  const loadPem = () => {
    if (cachedPem) return cachedPem;
    try {
      const raw = privateKey ? privateKey.replace(/\\n/g, "\n") : readFileSync(privateKeyPath, "utf8");
      cachedPem = raw.trim();
      return cachedPem;
    } catch (err) {
      logger.warn?.(`[Devpedia] Falha ao carregar chave privada do GitHub App: ${err instanceof Error ? err.message : String(err)}`);
      throw new Error("GitHub App auth error");
    }
  };

  const signJwt = () => {
    const nowSec = Math.floor(now() / 1000);
    const header = base64url({ alg: "RS256", typ: "JWT" });
    const payload = base64url({ iss: String(appId), iat: nowSec - 60, exp: nowSec + 540 });
    const input = `${header}.${payload}`;
    try {
      const signer = createSign("RSA-SHA256");
      signer.update(input);
      const sig = signer
        .sign(loadPem())
        .toString("base64")
        .replace(/=/g, "")
        .replace(/\+/g, "-")
        .replace(/\//g, "_");
      return `${input}.${sig}`;
    } catch (err) {
      if (err instanceof Error && err.message === "GitHub App auth error") throw err;
      logger.warn?.(`[Devpedia] Falha ao assinar JWT do GitHub App: ${err instanceof Error ? err.message : String(err)}`);
      throw new Error("GitHub App auth error");
    }
  };

  const exchangeToken = async () => {
    const jwt = signJwt();
    const headers = {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${jwt}`,
      "User-Agent": "gabot-devpedia",
      "X-GitHub-Api-Version": "2022-11-28",
    };
    const instRes = await fetchFn(`https://api.github.com/repos/${repo}/installation`, {
      headers,
      signal: AbortSignal.timeout(15000),
    });
    if (!instRes.ok) throw new Error(`GitHub App installation HTTP ${instRes.status}`);
    const inst = await instRes.json();
    const tokRes = await fetchFn(`https://api.github.com/app/installations/${inst.id}/access_tokens`, {
      method: "POST",
      headers,
      signal: AbortSignal.timeout(15000),
    });
    if (!tokRes.ok) throw new Error(`GitHub App token HTTP ${tokRes.status}`);
    const tok = await tokRes.json();
    cachedToken = tok.token;
    const parsedExp = tok.expires_at ? Date.parse(tok.expires_at) : NaN;
    expiresAtMs = Number.isFinite(parsedExp) ? parsedExp : now() + 50 * 60_000;
    return cachedToken;
  };

  const getToken = async () => {
    if (cachedToken && now() < expiresAtMs - 60_000) return cachedToken;
    if (!inFlightToken) {
      inFlightToken = exchangeToken().finally(() => {
        inFlightToken = null;
      });
    }
    return inFlightToken;
  };

  return { getToken, signJwt };
};

/**
 * @param config { enabled, appId?, appPrivateKey?, appPrivateKeyPath?, token?, repo, autoLevels }
 * @returns { enabled, authMode, publish({ repoUrl, description, sourceUrl, verdictLevel, suggestedBy, category, tags }) }
 */
export const createDevpediaPublisher = ({ config, fetchFn = fetch, logger = console, now = () => Date.now() } = {}) => {
  const hasApp = Boolean(config?.appId && (config?.appPrivateKey || config?.appPrivateKeyPath));
  const hasToken = Boolean(config?.token);
  const enabled = Boolean(config?.enabled && config?.repo && (hasApp || hasToken));
  const authMode = hasApp ? "github_app" : hasToken ? "pat" : "none";
  const appAuth = hasApp
    ? createGitHubAppAuth({
        appId: config.appId,
        privateKey: config.appPrivateKey,
        privateKeyPath: config.appPrivateKeyPath,
        repo: config.repo,
        fetchFn,
        logger,
        now,
      })
    : null;
  const known = new Map(); // key -> { number, url }
  const inflight = new Map(); // chave do input -> Promise
  const canonicalInflight = new Map(); // chave canonica (apos a API) -> Promise

  const resolveBearer = async () => (appAuth ? appAuth.getToken() : config.token);

  const github = async (path, init = {}) => {
    const bearer = await resolveBearer();
    const res = await fetchFn(`https://api.github.com${path}`, {
      ...init,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${bearer}`,
        "Content-Type": "application/json",
        "User-Agent": "gabot-devpedia",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      // O grupo so recebe o status; o detalhe (pode citar permissoes do token) fica no log.
      const detail = await res.text().catch(() => "");
      logger.warn?.(`[Devpedia] GitHub HTTP ${res.status} em ${init.method || "GET"} ${path}: ${detail.slice(0, 200)}`);
      const err = new Error(`GitHub HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return res.json();
  };

  /** Confere que o repositorio existe e e publico; devolve nome/URL canonicos (segue renomeacoes) e metadados. */
  const fetchRepo = async (repo) => {
    try {
      const data = await github(`/repos/${repo.owner}/${repo.name}`);
      const canonical = normalizeGithubRepo(data?.html_url);
      return canonical
        ? {
            ...canonical,
            description: data.description || "",
            topics: Array.isArray(data.topics) ? data.topics : [],
            license: data.license?.spdx_id || "",
            language: data.language || "",
            private: Boolean(data.private),
          }
        : null;
    } catch (err) {
      if (err.status === 404) return null;
      throw err;
    }
  };

  const findExisting = async (key) => {
    if (known.has(key)) return known.get(key);
    for (let page = 1; page <= MAX_LIST_PAGES; page++) {
      const issues = await github(
        `/repos/${config.repo}/issues?state=all&labels=${TOOL_LABEL}&per_page=100&page=${page}`,
      );
      if (!Array.isArray(issues)) break;
      for (const issue of issues) {
        if (issue?.pull_request) continue;
        const link = extractIssueLink(issue?.body);
        if (link) known.set(link.key, { number: issue.number, url: issue.html_url });
      }
      if (known.has(key)) return known.get(key);
      if (issues.length < 100) return null;
    }
    logger.warn?.(`[Devpedia] Dedupe parou em ${MAX_LIST_PAGES * 100} issues; ${key} pode gerar duplicata.`);
    return null;
  };

  const doPublish = async (input, details) => {
    const cached = known.get(input.key);
    if (cached) return { status: "exists", name: input.name, ...cached };

    const repo = await fetchRepo(input);
    if (!repo || repo.private) return { status: "not_found", name: input.name, input: input.url };

    // Inputs diferentes que resolvem para o mesmo repo (renomeado) compartilham a mesma criacao.
    if (canonicalInflight.has(repo.key)) return canonicalInflight.get(repo.key);
    const task = findOrCreate(input, repo, details).finally(() => canonicalInflight.delete(repo.key));
    canonicalInflight.set(repo.key, task);
    return task;
  };

  const findOrCreate = async (input, repo, details) => {
    const existing = await findExisting(repo.key);
    if (existing) {
      known.set(input.key, existing);
      return { status: "exists", name: repo.name, ...existing };
    }
    const inferred = inferDevpediaMetadata({
      name: repo.name,
      description: details.description || repo.description,
      topics: [...(details.topics || []), ...(repo.topics || [])],
      license: details.license || repo.license,
      language: details.language || repo.language,
    });
    const mergedTags = [...new Set([...(details.tags || []), ...inferred.tags])];
    const issue = await github(`/repos/${config.repo}/issues`, {
      method: "POST",
      body: JSON.stringify(
        buildDevpediaIssue({
          repo,
          ...details,
          description: details.description || repo.description,
          category: details.category || inferred.category,
          tags: mergedTags,
        }),
      ),
    });
    const created = { number: issue.number, url: issue.html_url };
    known.set(repo.key, created);
    known.set(input.key, created);
    logger.log?.(`[Devpedia] Issue #${created.number} criada para ${repo.key} (${authMode})`);
    return { status: "created", name: repo.name, ...created };
  };

  const publish = async ({
    repoUrl,
    description = "",
    sourceUrl = "",
    verdictLevel = "",
    suggestedBy = null,
    category = "",
    tags = [],
    topics = [],
    license = "",
    language = "",
  }) => {
    if (!enabled) return { status: "disabled" };
    const repo = normalizeGithubRepo(repoUrl);
    if (!repo) return { status: "invalid", input: String(repoUrl || "").slice(0, 80) };
    if (inflight.has(repo.key)) return inflight.get(repo.key);
    const task = doPublish(repo, { description, sourceUrl, verdictLevel, suggestedBy, category, tags, topics, license, language })
      .catch((err) => ({ status: "failed", name: repo.name, error: err instanceof Error ? err.message : String(err) }))
      .finally(() => inflight.delete(repo.key));
    inflight.set(repo.key, task);
    return task;
  };

  const siteUrl = String(config?.siteUrl || "https://devpedia-pi.vercel.app").replace(/\/+$/, "");

  const approveAndEnrich = async ({ issueNumber, tags = [], category = "", radar = "", considerations = "" }) => {
    if (!enabled) return { status: "disabled" };
    const num = Number(issueNumber);
    if (!Number.isInteger(num) || num <= 0) {
      return { status: "invalid", error: "Número de issue inválido." };
    }
    try {
      const issue = await github(`/repos/${config.repo}/issues/${num}`);
      if (issue?.pull_request) {
        return { status: "failed", issueNumber: num, error: `Número #${num} pertence a um Pull Request, não a uma issue.` };
      }
      if (issue?.state && issue.state !== "open") {
        return { status: "failed", issueNumber: num, error: `Issue #${num} não está aberta (estado: ${issue.state}).` };
      }

      const merged = mergeIssueBodyFields(issue?.body || "", { tags, category });
      if (merged.body !== String(issue?.body || "").replace(/\r\n?/g, "\n").trim()) {
        await github(`/repos/${config.repo}/issues/${num}`, {
          method: "PATCH",
          body: JSON.stringify({ body: merged.body }),
        });
      }

      const validRadar = VALID_RADAR_RINGS.has(String(radar || "").trim().toLowerCase())
        ? String(radar).trim().toLowerCase()
        : "";
      const commentBody = buildCuradoriaComment({
        tags: merged.tags,
        category: merged.category,
        radar: validRadar,
        considerations,
      });
      if (merged.tags.length > 0 || String(considerations || "").trim()) {
        let existing = null;
        for (let page = 1; page <= 5; page++) {
          const comments = await github(`/repos/${config.repo}/issues/${num}/comments?per_page=100&page=${page}`);
          if (!Array.isArray(comments) || comments.length === 0) break;
          existing = comments.find((c) => typeof c?.body === "string" && c.body.includes(CURADORIA_MARKER)) || null;
          if (existing || comments.length < 100) break;
        }
        if (existing?.id) {
          await github(`/repos/${config.repo}/issues/comments/${existing.id}`, {
            method: "PATCH",
            body: JSON.stringify({ body: commentBody }),
          });
        } else {
          await github(`/repos/${config.repo}/issues/${num}/comments`, {
            method: "POST",
            body: JSON.stringify({ body: commentBody }),
          });
        }
      }

      const existingLabelNames = new Set(
        (Array.isArray(issue?.labels) ? issue.labels : [])
          .map((l) => (typeof l === "string" ? l : l?.name))
          .filter(Boolean)
          .map((name) => String(name).toLowerCase()),
      );
      const labelsToAdd = [];
      if (!existingLabelNames.has(TOOL_LABEL)) labelsToAdd.push(TOOL_LABEL);
      labelsToAdd.push(APPROVED_LABEL);
      if (validRadar) labelsToAdd.push(`radar:${validRadar}`);
      await github(`/repos/${config.repo}/issues/${num}/labels`, {
        method: "POST",
        body: JSON.stringify({ labels: labelsToAdd }),
      });

      const name = String(issue?.title || `#${num}`).trim();
      const slug = slugifyToolName(name) || String(num);
      logger.log?.(`[Devpedia] Issue #${num} aprovada e enriquecida (${merged.tags.length} tags, ${authMode})`);
      return {
        status: "approved",
        issueNumber: num,
        name,
        slug,
        issueUrl: issue?.html_url || `https://github.com/${config.repo}/issues/${num}`,
        devpediaUrl: `${siteUrl}/#/ferramenta/${slug}`,
        tags: merged.tags,
        radar: validRadar,
      };
    } catch (err) {
      return {
        status: "failed",
        issueNumber: num,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  };

  return { enabled, authMode, publish, approveAndEnrich };
};

/** Extrai ferramentas candidatas a publicacao de um payload `done` do tool-sommelier. */
export const extractPublishCandidates = (payload) => {
  if (payload?.status !== "done") return [];
  const tools = Array.isArray(payload?.result?.tools) ? payload.result.tools : [];
  const sourceUrl = payload?.result?.source?.kind === "instagram" ? payload.result.source.url : "";
  const candidates = [];
  const seen = new Set();
  for (const tool of tools) {
    const repo = normalizeGithubRepo(tool?.repo?.url || tool?.repo?.fullName);
    if (!repo || seen.has(repo.key)) continue;
    seen.add(repo.key);
    candidates.push({
      repoUrl: repo.url,
      name: repo.name,
      description: tool?.explanation?.summary?.what || tool?.repo?.description || "",
      sourceUrl,
      verdictLevel: tool?.verdict?.level || "",
      topics: Array.isArray(tool?.repo?.topics) ? tool.repo.topics : [],
      license: tool?.repo?.license || "",
      language: tool?.repo?.language || "",
    });
  }
  return candidates;
};

/** Persiste o vinculo participant_jid -> github_login em SQLite (com fallback em memoria para testes). */
export const createGithubUserStore = (db = null) => {
  const mem = new Map();
  const get = (jid) => {
    const key = String(jid || "").trim();
    if (!key) return null;
    if (db) {
      const row = db.prepare("SELECT github_login FROM devpedia_github_users WHERE participant_jid = ?").get(key);
      return row?.github_login || null;
    }
    return mem.get(key) || null;
  };
  const set = (jid, login) => {
    const key = String(jid || "").trim();
    const valid = normalizeGithubLogin(login);
    if (!key || !valid) return null;
    if (db) {
      db.prepare(
        `INSERT INTO devpedia_github_users (participant_jid, github_login, updated_at)
         VALUES (?, ?, CURRENT_TIMESTAMP)
         ON CONFLICT(participant_jid) DO UPDATE SET github_login = excluded.github_login, updated_at = CURRENT_TIMESTAMP`,
      ).run(key, valid);
    } else {
      mem.set(key, valid);
    }
    return valid;
  };
  const remove = (jid) => {
    const key = String(jid || "").trim();
    if (!key) return false;
    if (db) {
      const info = db.prepare("DELETE FROM devpedia_github_users WHERE participant_jid = ?").run(key);
      return info.changes > 0;
    }
    return mem.delete(key);
  };
  return { get, set, remove };
};

const mentionTag = (jid) => {
  const num = String(jid || "").split("@")[0].split(":")[0].trim();
  return num ? `@${num}` : "";
};

const CONFIRM_YES_RE = /^(?:sim|s|si|pode|publica|publicar|manda|bora|quero|ok|yes|👍|✅)[!.?\s]*$/i;
const CONFIRM_NO_RE = /^(?:n[aã]o|n|nao|cancelar|cancela|deixa|ignorar|no|👎|❌)[!.?\s]*$/i;
const SKIP_GITHUB_RE = /^(?:pular|pula|sem|anonimo|an[oô]nimo|nenhum|skip)[!.?\s]*$/i;

/**
 * Extrai um login GitHub de uma resposta em `awaiting_github` sem sequestrar conversas normais do grupo:
 * - Aceita `@usuario` ou `https://github.com/usuario` explicito em qualquer ponto da mensagem.
 * - Aceita token unico sem espacos apenas se nao comecar com `!`, nao for URL e nao for numero de telefone (>=7 digitos).
 * - Retorna `{ kind: "login", login }`, `{ kind: "invalid" }` (quando tentou informar `@...` ou `github.com/...` invalido) ou `{ kind: "ignore" }`.
 */
const extractGithubLoginFromReply = (text) => {
  const trimmed = String(text || "").trim();
  if (!trimmed || trimmed.startsWith("!")) return { kind: "ignore" };

  const urlMatch = trimmed.match(/(?:^|\s)(?:https?:\/\/)?(?:www\.)?github\.com\/([^\s/?#]+)\/?(?=$|\s|[.,;!?])/i);
  if (urlMatch) {
    const login = normalizeGithubLogin(urlMatch[1]);
    return login ? { kind: "login", login } : { kind: "invalid" };
  }

  const mentionMatch = trimmed.match(/(?:^|\s)@([^\s,.;!?]+)/);
  if (mentionMatch) {
    const login = normalizeGithubLogin(mentionMatch[1]);
    return login ? { kind: "login", login } : { kind: "invalid" };
  }

  // Sem @ e sem github.com: so considera se for um unico token (ex.: "ApenasGabs"), nunca frase ou telefone/URL.
  if (/\s/.test(trimmed) || /^https?:\/\//i.test(trimmed) || /^\+?\d{7,}$/.test(trimmed)) {
    return { kind: "ignore" };
  }
  const login = normalizeGithubLogin(trimmed);
  return login ? { kind: "login", login } : { kind: "ignore" };
};

/**
 * Fluxo interativo no WhatsApp:
 * 1) Ao receber avaliacao valida, pergunta mencionando o remetente se deseja publicar no DevPedia.
 * 2) Ao confirmar pela 1a vez (sem @github salvo), pergunta o @usuario-do-github e salva permanentemente.
 * 3) Nas proximas vezes, publica direto com "Sugerido por @usuario-do-github" sem perguntar de novo.
 */
export const createPublishPromptFlow = ({
  publisher,
  userStore = createGithubUserStore(),
  ttlMs = 30 * 60 * 1000,
  maxPending = 200,
  now = () => Date.now(),
} = {}) => {
  const pending = new Map(); // `${chatId}|${participantJid}` -> { step, tools, createdAt, requesterJid }

  const keyOf = (chatId, jid) => `${chatId}|${jid}`;
  const prune = () => {
    const cutoff = now() - ttlMs;
    for (const [k, v] of pending) {
      if (v.createdAt < cutoff || pending.size > maxPending) pending.delete(k);
    }
  };

  const offerFromEvaluation = (payload, { chatId, requesterJid }) => {
    if (!publisher?.enabled || !chatId || !requesterJid) return null;
    const tools = extractPublishCandidates(payload);
    if (tools.length === 0) return null;
    prune();
    pending.set(keyOf(chatId, requesterJid), {
      step: "awaiting_confirm",
      tools,
      requesterJid,
      createdAt: now(),
    });
    const names = tools.map((t) => `*${t.name}*`).join(", ");
    const who = mentionTag(requesterJid);
    const savedGithub = userStore.get(requesterJid);
    const creditHint = savedGithub ? ` como sugerido por *@${savedGithub}*` : "";
    const text =
      `📚 ${who ? `${who}, ` : ""}quer que eu publique ${names} no DevPedia${creditHint}?\n` +
      `Responda *sim* para publicar ou *não* para ignorar.`;
    return { text, mentions: [requesterJid], tools };
  };

  const publishTools = async (tools, suggestedBy) => {
    const published = [];
    for (const tool of tools) {
      published.push(await publisher.publish({ ...tool, suggestedBy }));
    }
    return buildPublishReply({ published });
  };

  const handleMessage = async ({ chatId, authorId, text, reply }) => {
    const trimmed = String(text || "").trim();
    if (!trimmed) return { handled: false };

    const ghCmd = parseGithubCommand(trimmed);
    if (ghCmd) {
      if (ghCmd.action === "show") {
        const current = userStore.get(authorId);
        await reply(
          current
            ? `👤 Seu GitHub salvo para o DevPedia é *@${current}*. Para alterar: !github @novo-usuario`
            : "👤 Você ainda não cadastrou seu @usuario-do-github. Use: !github @seu-usuario",
        );
        return { handled: true, reason: "github_show" };
      }
      if (ghCmd.action === "clear") {
        userStore.remove(authorId);
        await reply("🗑️ Seu @usuario-do-github foi removido. Na próxima publicação eu pergunto novamente.");
        return { handled: true, reason: "github_cleared" };
      }
      if (ghCmd.action === "invalid") {
        await reply(`❌ Usuário GitHub inválido: "${ghCmd.raw}". Use apenas letras, números e hífen (ex.: !github @ApenasGabs).`);
        return { handled: true, reason: "github_invalid" };
      }
      userStore.set(authorId, ghCmd.login);
      await reply(`✅ Pronto! Salvei *@${ghCmd.login}* — suas próximas publicações no DevPedia sairão como "Sugerido por @${ghCmd.login}".`);
      return { handled: true, reason: "github_saved", login: ghCmd.login };
    }

    prune();
    const key = keyOf(chatId, authorId);
    const state = pending.get(key);
    if (!state) return { handled: false };

    if (state.step === "awaiting_confirm") {
      if (CONFIRM_NO_RE.test(trimmed)) {
        pending.delete(key);
        await reply("👍 Beleza, não publiquei no DevPedia.");
        return { handled: true, reason: "confirm_declined" };
      }
      if (!CONFIRM_YES_RE.test(trimmed)) return { handled: false };

      const savedGithub = userStore.get(authorId);
      if (savedGithub) {
        pending.delete(key);
        const msg = await publishTools(state.tools, savedGithub);
        await reply(msg || "📚 Concluído no DevPedia.");
        return { handled: true, reason: "published_with_saved_github", login: savedGithub };
      }

      state.step = "awaiting_github";
      state.createdAt = now();
      const who = mentionTag(authorId);
      await reply(
        `👤 ${who ? `${who}, ` : ""}qual é o seu *@usuario-do-github* para aparecer como "Sugerido por @usuario" no DevPedia?\n` +
          `_(Só pergunto esta primeira vez! Responda com @seu-usuario ou *pular* para publicar sem crédito.)_`,
        { mentions: [authorId] },
      );
      return { handled: true, reason: "asked_github" };
    }

    if (state.step === "awaiting_github") {
      if (CONFIRM_NO_RE.test(trimmed)) {
        pending.delete(key);
        await reply("👍 Publicação cancelada.");
        return { handled: true, reason: "github_cancelled" };
      }
      if (SKIP_GITHUB_RE.test(trimmed)) {
        pending.delete(key);
        const msg = await publishTools(state.tools, null);
        await reply(msg || "📚 Publicado no DevPedia sem crédito de usuário.");
        return { handled: true, reason: "published_without_github" };
      }
      const parsed = extractGithubLoginFromReply(trimmed);
      if (parsed.kind === "ignore") return { handled: false };
      if (parsed.kind === "invalid") {
        await reply("❌ Não reconheci esse usuário do GitHub. Envie no formato *@usuario* (ou digite *pular* / *cancelar*).");
        return { handled: true, reason: "github_retry" };
      }
      const { login } = parsed;
      userStore.set(authorId, login);
      pending.delete(key);
      const msg = await publishTools(state.tools, login);
      await reply(`✅ Salvei *@${login}* (não pergunto mais nas próximas!).\n${msg}`);
      return { handled: true, reason: "published_after_github", login };
    }

    return { handled: false };
  };

  return {
    offerFromEvaluation,
    handleMessage,
    getGithubLogin: (jid) => userStore.get(jid),
    hasPending: (chatId, jid) => {
      prune();
      return pending.has(keyOf(chatId, jid));
    },
  };
};

/**
 * Publica diretamente todas as ferramentas validas de um job `done` como issues pendentes
 * (`label: ferramenta`, sem `aprovado`) no DevPedia, sem perguntar sim/nao no grupo.
 */
export const publishDirectFromEvaluation = async (payload, publisher, { suggestedBy = null } = {}) => {
  const empty = { published: [], skipped: [] };
  if (!publisher?.enabled || payload?.status !== "done") return empty;
  const candidates = extractPublishCandidates(payload);
  const published = [];
  for (const tool of candidates) {
    published.push(await publisher.publish({ ...tool, suggestedBy }));
  }
  return { published, skipped: [] };
};

/**
 * Publica automaticamente as ferramentas do job `done` cujo veredito esta em `autoLevels`.
 * @returns { published: [...resultados], skipped: [{ name, level }] }
 */
export const publishFromEvaluation = async (payload, publisher, autoLevels = DEFAULT_AUTO_LEVELS) => {
  const empty = { published: [], skipped: [] };
  if (!publisher?.enabled || payload?.status !== "done") return empty;
  const tools = Array.isArray(payload?.result?.tools) ? payload.result.tools : [];
  const sourceUrl = payload?.result?.source?.kind === "instagram" ? payload.result.source.url : "";
  const published = [];
  const skipped = [];
  const seen = new Set();
  for (const tool of tools) {
    const repo = normalizeGithubRepo(tool?.repo?.url || tool?.repo?.fullName);
    if (!repo || seen.has(repo.key)) continue;
    seen.add(repo.key);
    const level = tool?.verdict?.level;
    if (!autoLevels.includes(level)) {
      skipped.push({ name: repo.name, url: repo.url, level });
      continue;
    }
    published.push(
      await publisher.publish({
        repoUrl: repo.url,
        description: tool?.explanation?.summary?.what || tool?.repo?.description || "",
        sourceUrl,
        verdictLevel: level,
      }),
    );
  }
  return { published, skipped };
};

/** Texto curto para o grupo a partir dos resultados de publish. Retorna "" se nada a dizer. */
export const buildPublishReply = ({ published = [], skipped = [] }) => {
  const lines = [];
  for (const r of published) {
    if (r.status === "created") lines.push(`📚 *${r.name}* foi para o devpedia (aguarda moderação): ${r.url}`);
    else if (r.status === "exists") lines.push(`📚 *${r.name}* já está no devpedia: ${r.url}`);
    else if (r.status === "invalid") lines.push(`❌ Link inválido para o devpedia (só repositórios do GitHub): ${r.input}`);
    else if (r.status === "not_found") lines.push(`❌ Não achei o repositório público ${r.input} no GitHub.`);
    else if (r.status === "failed") lines.push(`❌ Não consegui enviar *${r.name}* ao devpedia (${String(r.error).slice(0, 120)})`);
  }
  for (const s of skipped) {
    lines.push(`🔕 *${s.name}* não foi ao devpedia automaticamente. Para sugerir mesmo assim: !publicar ${s.url}`);
  }
  return lines.join("\n");
};
