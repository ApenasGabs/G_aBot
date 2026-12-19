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

const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const NAME_RE = /^[A-Za-z0-9._-]{1,100}$/;

/**
 * Normaliza `https://github.com/dono/repo[...]` ou `dono/repo` para a URL canonica do repositorio.
 * Retorna null para qualquer outra coisa (outros hosts, protocolos, caminhos reservados).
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
  if (!OWNER_RE.test(String(owner || "")) || !NAME_RE.test(name) || name === "." || name === "..") return null;
  return { owner, name, url: `https://github.com/${owner}/${name}`, key: `${owner}/${name}`.toLowerCase() };
};

/** Texto livre vindo do GitHub/Instagram: uma linha, sem HTML, sem @menções (que notificariam pessoas). */
export const sanitizeText = (value, max = 300) =>
  String(value || "")
    .replace(/[\r\n]+/g, " ")
    .replace(/[<>]/g, "")
    .replace(/^#+\s*/, "")
    .replace(/@(?=[A-Za-z0-9_-])/g, "@​")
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
  const match = String(body || "").match(/^###\s+Link principal\s*$([\s\S]*?)(?=^###\s|(?![\s\S]))/m);
  const line = match?.[1]?.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
  return line ? normalizeGithubRepo(line) : null;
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
  const inflight = new Map(); // key -> Promise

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
      const detail = await res.text().catch(() => "");
      throw new Error(`GitHub HTTP ${res.status} ${detail.slice(0, 160)}`.trim());
    }
    return res.json();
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
      if (issues.length < 100) break;
    }
    return null;
  };

  const doPublish = async (repo, details) => {
    const existing = await findExisting(repo.key);
    if (existing) return { status: "exists", name: repo.name, ...existing };
    const issue = await github(`/repos/${config.repo}/issues`, {
      method: "POST",
      body: JSON.stringify(buildDevpediaIssue({ repo, ...details })),
    });
    const created = { number: issue.number, url: issue.html_url };
    known.set(repo.key, created);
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
    else if (r.status === "invalid") lines.push(`❌ Link inválido para o devpedia: ${r.input}`);
    else if (r.status === "failed") lines.push(`❌ Não consegui enviar *${r.name}* ao devpedia (${String(r.error).slice(0, 120)})`);
  }
  for (const s of skipped) {
    lines.push(`🔕 *${s.name}* não foi ao devpedia automaticamente. Para sugerir mesmo assim: !publicar ${s.url}`);
  }
  return lines.join("\n");
};
