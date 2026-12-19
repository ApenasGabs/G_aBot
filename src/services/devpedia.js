/**
 * Publica ferramentas avaliadas pelo tool-sommelier no devpedia (https://github.com/ApenasGabs/devpedia).
 * O devpedia so le issues com a label `ferramenta`; esta integracao cria essas issues no formato do
 * Issue Form "Sugerir ferramenta". O workflow do devpedia reavalia o link e a moderacao aplica `aprovado`.
 *
 * O repositorio e publico: nenhum dado do participante (telefone, nome, id) entra na issue.
 */

export const TOOL_LABEL = "ferramenta";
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

/** Monta titulo/corpo/labels no mesmo formato que o Issue Form gera (lido por scripts/lib/parseIssue.mjs). */
export const buildDevpediaIssue = ({ repo, description, sourceUrl, verdictLevel }) => {
  const what = sanitizeText(description) || NO_RESPONSE;
  const origin = ['Sugerida pelo grupo do WhatsApp "Sommelier de ferramentas"'];
  if (VERDICT_LABEL[verdictLevel]) origin.push(`(veredito do sommelier: ${VERDICT_LABEL[verdictLevel]})`);
  const source = safeSourceUrl(sourceUrl);
  const usage = `${origin.join(" ")}.${source ? ` Fonte: ${source}` : ""}`;

  const sections = [
    ["Link principal", repo.url],
    ["O que é", what],
    ["Categoria principal", NO_RESPONSE],
    ["Tags", NO_RESPONSE],
    ["Alternativas ou parecidas", NO_RESPONSE],
    ["Como você usa ou por que recomenda", usage],
  ];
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

/**
 * @param config { enabled, token, repo, autoLevels }
 * @returns { enabled, publish({ repoUrl, description, sourceUrl, verdictLevel }) }
 */
export const createDevpediaPublisher = ({ config, fetchFn = fetch, logger = console } = {}) => {
  const enabled = Boolean(config?.enabled && config?.token && config?.repo);
  const known = new Map(); // key -> { number, url }
  const inflight = new Map(); // chave do input -> Promise
  const canonicalInflight = new Map(); // chave canonica (apos a API) -> Promise

  const github = async (path, init = {}) => {
    const res = await fetchFn(`https://api.github.com${path}`, {
      ...init,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${config.token}`,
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

  /** Confere que o repositorio existe e e publico; devolve nome/URL canonicos (segue renomeacoes). */
  const fetchRepo = async (repo) => {
    try {
      const data = await github(`/repos/${repo.owner}/${repo.name}`);
      const canonical = normalizeGithubRepo(data?.html_url);
      return canonical ? { ...canonical, description: data.description || "", private: Boolean(data.private) } : null;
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
    const issue = await github(`/repos/${config.repo}/issues`, {
      method: "POST",
      body: JSON.stringify(buildDevpediaIssue({ repo, ...details, description: details.description || repo.description })),
    });
    const created = { number: issue.number, url: issue.html_url };
    known.set(repo.key, created);
    known.set(input.key, created);
    logger.log?.(`[Devpedia] Issue #${created.number} criada para ${repo.key}`);
    return { status: "created", name: repo.name, ...created };
  };

  const publish = async ({ repoUrl, description = "", sourceUrl = "", verdictLevel = "" }) => {
    if (!enabled) return { status: "disabled" };
    const repo = normalizeGithubRepo(repoUrl);
    if (!repo) return { status: "invalid", input: String(repoUrl || "").slice(0, 80) };
    if (inflight.has(repo.key)) return inflight.get(repo.key);
    const task = doPublish(repo, { description, sourceUrl, verdictLevel })
      .catch((err) => ({ status: "failed", name: repo.name, error: err instanceof Error ? err.message : String(err) }))
      .finally(() => inflight.delete(repo.key));
    inflight.set(repo.key, task);
    return task;
  };

  return { enabled, publish };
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
