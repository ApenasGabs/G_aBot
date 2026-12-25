import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { setupDatabase } from "../src/db/schema.js";
import {
  APPROVED_LABEL,
  CURADORIA_MARKER,
  buildCuradoriaComment,
  createDevpediaPublisher,
  mergeIssueBodyFields,
  publishDirectFromEvaluation,
} from "../src/services/devpedia.js";
import {
  classifyApprovalReaction,
  createDevpediaReviewBoard,
  createIssueMessageStore,
  createReviewCardStore,
  formatReviewGroupMessage,
  isAuthorizedApprover,
  parseIssueNumber,
  parseReviewCard,
  parseTagsFromMarkdownSection,
  parseTagsList,
} from "../src/services/devpediaReviewBoard.js";
import { initWhatsappBot } from "../src/bot/whatsapp.js";

const ANYTYPE_CFG = {
  enabled: true,
  apiUrl: "http://172.17.0.1:31009",
  apiKey: "test-key",
  apiVersion: "2025-11-08",
  spaceId: "space-1",
  typeKey: "avaliacao_devpedia",
  pollIntervalMs: 60_000,
  statusPropertyKey: "review_status",
  statusKeys: {
    ready: "pronto_revisao",
    awaiting: "aguardando_aprovacao",
    published: "publicado",
    rejected: "rejeitado",
    error: "erro",
  },
  statusTagIds: {
    pronto_revisao: "tag-ready",
    aguardando_aprovacao: "tag-awaiting",
    publicado: "tag-published",
    rejeitado: "tag-rejected",
    erro: "tag-error",
  },
};

const jsonRes = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
  text: async () => JSON.stringify(body),
});

test("publishDirectFromEvaluation publica todas as ferramentas validas direto com suggestedBy (sem filtrar por veredito)", async () => {
  const calls = [];
  const fakePublisher = {
    enabled: true,
    publish: async (args) => {
      calls.push(args);
      return { status: "created", name: args.repoUrl.split("/").pop(), number: 40 + calls.length, url: `https://github.com/ApenasGabs/devpedia/issues/${40 + calls.length}` };
    },
  };

  const payload = {
    status: "done",
    result: {
      source: { kind: "instagram", url: "https://instagram.com/reel/abc" },
      tools: [
        { repo: { url: "https://github.com/acme/alpha", description: "Tool A" }, verdict: { level: "green" } },
        { repo: { url: "https://github.com/acme/beta", description: "Tool B" }, verdict: { level: "red" } },
      ],
    },
  };

  const out = await publishDirectFromEvaluation(payload, fakePublisher, { suggestedBy: "ApenasGabs" });
  assert.equal(out.published.length, 2);
  assert.equal(out.skipped.length, 0);
  assert.equal(calls[0].suggestedBy, "ApenasGabs");
  assert.equal(calls[1].verdictLevel, "red");
});

test("mergeIssueBodyFields faz merge seguro de tags, preenche categoria vazia e preserva outras secoes", () => {
  const original = [
    "### Link principal",
    "",
    "https://github.com/acme/demo",
    "",
    "### O que é",
    "",
    "Uma ferramenta de teste",
    "",
    "### Categoria principal",
    "",
    "_No response_",
    "",
    "### Tags",
    "",
    "- [x] open-source",
    "",
    "### Sugerido por",
    "",
    "@ApenasGabs",
  ].join("\n");

  const merged = mergeIssueBodyFields(original, {
    tags: ["open-source", "self-hosted", "MCP Server", "@evil-mention"],
    category: "IA, LLMs & Agentes",
  });

  assert.deepEqual(merged.tags, ["open-source", "self-hosted", "mcp-server", "evil-mention"]);
  assert.match(merged.body, /### Categoria principal\n\nIA, LLMs & Agentes/);
  assert.match(merged.body, /- \[x\] self-hosted/);
  assert.match(merged.body, /- \[x\] mcp-server/);
  assert.match(merged.body, /### Sugerido por\n\n@ApenasGabs/);

  // Se categoria ja estiver preenchida, nao sobrescreve
  const preserved = mergeIssueBodyFields(merged.body, {
    tags: ["docker"],
    category: "Outra Categoria",
  });
  assert.match(preserved.body, /### Categoria principal\n\nIA, LLMs & Agentes/);
  assert.match(preserved.body, /- \[x\] docker/);
});

test("buildCuradoriaComment sanitiza mencoes/HTML e inclui marker idempotente", () => {
  const comment = buildCuradoriaComment({
    tags: ["self-hosted", "docker"],
    radar: "testar",
    considerations: "- Atenção @everyone sobre #123 <script>x</script>\n- Roda bem no homelab",
  });
  assert.ok(comment.includes(CURADORIA_MARKER));
  assert.ok(comment.includes("`radar:testar`"));
  assert.ok(!comment.includes("<script>"));
  assert.ok(!comment.includes("@everyone"));
});

test("createDevpediaPublisher.approveAndEnrich atualiza tags, comenta curadoria e aplica aprovado + radar", async () => {
  const requests = [];
  const fetchFn = async (url, init = {}) => {
    const method = init.method || "GET";
    requests.push({ method, url, body: init.body ? JSON.parse(init.body) : null });
    if (method === "GET" && url.endsWith("/issues/23")) {
      return jsonRes(200, {
        number: 23,
        state: "open",
        title: "LichtFeld Studio",
        labels: [{ name: "ferramenta" }],
        html_url: "https://github.com/ApenasGabs/devpedia/issues/23",
        body: "### Link principal\n\nhttps://github.com/acme/lichtfeld\n\n### Categoria principal\n\n_No response_\n\n### Tags\n\n_No response_",
      });
    }
    if (method === "PATCH" && url.endsWith("/issues/23")) {
      return jsonRes(200, { number: 23 });
    }
    if (method === "GET" && url.includes("/issues/23/comments")) {
      return jsonRes(200, []);
    }
    if (method === "POST" && url.endsWith("/issues/23/comments")) {
      return jsonRes(201, { id: 901 });
    }
    if (method === "POST" && url.endsWith("/issues/23/labels")) {
      return jsonRes(200, [{ name: APPROVED_LABEL }, { name: "radar:avaliar" }]);
    }
    throw new Error(`Unexpected request ${method} ${url}`);
  };

  const publisher = createDevpediaPublisher({
    config: { enabled: true, token: "ghp_test", repo: "ApenasGabs/devpedia", siteUrl: "https://devpedia-pi.vercel.app" },
    fetchFn,
    logger: { log() {}, warn() {} },
  });

  const res = await publisher.approveAndEnrich({
    issueNumber: 23,
    tags: ["roda-local", "open-source"],
    category: "IA, LLMs & Agentes",
    radar: "avaliar",
    considerations: "Ótima ferramenta para render 3D local.",
  });

  assert.equal(res.status, "approved");
  assert.equal(res.devpediaUrl, "https://devpedia-pi.vercel.app/#/ferramenta/lichtfeld-studio");
  assert.deepEqual(res.tags, ["roda-local", "open-source"]);
  assert.equal(res.radar, "avaliar");

  const patchReq = requests.find((r) => r.method === "PATCH" && r.url.endsWith("/issues/23"));
  assert.ok(patchReq.body.body.includes("- [x] roda-local"));
  assert.ok(patchReq.body.body.includes("IA, LLMs & Agentes"));

  const labelsReq = requests.find((r) => r.method === "POST" && r.url.endsWith("/labels"));
  assert.deepEqual(labelsReq.body.labels, ["aprovado", "radar:avaliar"]);
});

test("parsers do board Anytype extraem issue, tags (prop + markdown) e consideracoes", () => {
  assert.equal(parseIssueNumber(null, "https://github.com/ApenasGabs/devpedia/issues/22"), 22);
  assert.deepEqual(
    parseTagsList("- `self-hosted` — roda local\n- mcp-server: protocolo de agentes\ndocker, cli"),
    ["self-hosted", "mcp-server", "docker", "cli"],
  );

  const card = parseReviewCard({
    id: "obj-22",
    name: "mitnc",
    properties: [
      { key: "review_status", select: { key: "pronto_revisao" } },
      { key: "github_issue", url: "https://github.com/ApenasGabs/devpedia/issues/22" },
      { key: "devpedia_tags", text: "curso-recurso, licença" },
      { key: "devpedia_radar", select: { key: "avaliar" } },
      { key: "agent_log", text: "2026-12-22 muse: criada" },
    ],
    markdown: "## Considerações\nNão é open source OSI; avaliar como recurso.\n\n## Tags sugeridas\n- `nao-osi` — licença proprietária restrita",
  });

  assert.equal(card.issueNumber, 22);
  assert.deepEqual(card.tags, ["curso-recurso", "licença", "nao-osi"]);
  assert.equal(card.radar, "avaliar");
  assert.match(card.considerations, /Não é open source OSI/);

  const msg = formatReviewGroupMessage(card);
  assert.match(msg, /Curadoria DevPedia — mitnc/);
  assert.match(msg, /`curso-recurso`/);
  assert.match(msg, /Reaja com \*👍\*/);
});

test("isAuthorizedApprover (fail-closed) e classifyApprovalReaction", () => {
  assert.equal(classifyApprovalReaction("👍"), "approve");
  assert.equal(classifyApprovalReaction("👍🏽"), "approve");
  assert.equal(classifyApprovalReaction("👎"), "reject");
  assert.equal(classifyApprovalReaction("❌"), "reject");
  assert.equal(classifyApprovalReaction(""), null);
  assert.equal(classifyApprovalReaction("😂"), null);

  // Fail-closed quando lista esta vazia
  assert.equal(isAuthorizedApprover({ participant: "5519971271952@s.whatsapp.net" }, []), false);
  // Aceita telefone, device suffix e participantAlt (@lid -> pn)
  assert.equal(isAuthorizedApprover({ participant: "5519971271952:4@s.whatsapp.net" }, ["5519971271952"]), true);
  assert.equal(
    isAuthorizedApprover({ participant: "99999@lid", participantAlt: "5519971271952@s.whatsapp.net" }, ["5519971271952"]),
    true,
  );
  assert.equal(isAuthorizedApprover({ participant: "111222333@lid" }, ["111222333@lid"]), true);
  assert.equal(
    isAuthorizedApprover({ fromMe: true, selfJids: ["5519971271952:1@s.whatsapp.net"] }, ["5519971271952"]),
    true,
  );
  // Bloqueia terceiros
  assert.equal(isAuthorizedApprover({ participant: "5511999999999@s.whatsapp.net" }, ["5519971271952"]), false);
});

test("fluxo completo SQLite: poll envia consideracoes citando msg original, ignora terceiros, aprova no 👍 e bloqueia duplo clique", async () => {
  const db = new Database(":memory:");
  setupDatabase(db);
  const issueMsgStore = createIssueMessageStore(db);
  const cardStore = createReviewCardStore(db);

  issueMsgStore.save({
    issueNumber: 19,
    chatId: "sommelier@g.us",
    messageId: "orig-msg-19",
    requesterJid: "5511888888888@s.whatsapp.net",
    quotedText: "https://github.com/acme/homelab-diagram",
    toolName: "homelab-diagram",
    issueUrl: "https://github.com/ApenasGabs/devpedia/issues/19",
  });

  const anytypePatches = [];
  let currentStatusKey = "pronto_revisao";
  const fakeAnytype = {
    searchByType: async () => [
      {
        id: "card-19",
        name: "homelab-diagram",
        properties: [
          { key: "review_status", select: { key: currentStatusKey } },
          ...(currentStatusKey === "aguardando_aprovacao" ? [{ key: "whatsapp_msg_id", text: "bot-msg-1" }] : []),
        ],
      },
    ],
    getObject: async () => ({
      id: "card-19",
      name: "homelab-diagram",
      properties: [
        { key: "review_status", select: { key: currentStatusKey } },
        { key: "github_issue", url: "https://github.com/ApenasGabs/devpedia/issues/19" },
        { key: "github_issue_number", number: 19 },
        { key: "devpedia_tags", text: "self-hosted, docker" },
        { key: "devpedia_radar", select: { key: "testar" } },
        { key: "agent_log", text: "2026-12-22 muse: analisado" },
      ],
      markdown: "## Considerações\nGera diagramas de rede automaticamente via Docker.",
    }),
    updateProperties: async (id, properties) => {
      anytypePatches.push({ id, properties });
      const statusProp = properties.find((p) => p.key === "review_status");
      if (statusProp?.select === "tag-awaiting") currentStatusKey = "aguardando_aprovacao";
      if (statusProp?.select === "tag-published") currentStatusKey = "publicado";
      return { ok: true };
    },
  };

  const sentMessages = [];
  const approvedCalls = [];
  const fakePublisher = {
    enabled: true,
    approveAndEnrich: async (args) => {
      approvedCalls.push(args);
      await new Promise((r) => setTimeout(r, 15));
      return {
        status: "approved",
        issueNumber: args.issueNumber,
        name: "homelab-diagram",
        slug: "homelab-diagram",
        issueUrl: "https://github.com/ApenasGabs/devpedia/issues/19",
        devpediaUrl: "https://devpedia-pi.vercel.app/#/ferramenta/homelab-diagram",
        tags: args.tags,
        radar: args.radar,
      };
    },
  };

  const board = createDevpediaReviewBoard({
    anytypeConfig: ANYTYPE_CFG,
    anytypeClient: fakeAnytype,
    publisher: fakePublisher,
    cardStore,
    issueMsgStore,
    approverJids: ["5519971271952"],
    resolveGroupId: async () => "sommelier@g.us",
    sendGroupReply: async (chatId, text, quoted) => {
      const id = `bot-msg-${sentMessages.length + 1}`;
      sentMessages.push({ id, chatId, text, quoted });
      return { ok: true, to: chatId, messageId: id };
    },
    logger: { log() {}, warn() {} },
    now: () => Date.parse("2026-12-22T12:00:00Z"),
  });

  // 1) Primeiro poll envia no grupo citando mensagem original
  const poll1 = await board.pollOnce();
  assert.equal(poll1.notified, 1);
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].quoted.messageId, "orig-msg-19");
  assert.match(sentMessages[0].text, /homelab-diagram/);
  assert.match(sentMessages[0].text, /`self-hosted`, `docker`/);
  // Atualiza Anytype preservando log do Muse
  assert.equal(anytypePatches.length, 1);
  assert.deepEqual(
    anytypePatches[0].properties.find((p) => p.key === "review_status"),
    { key: "review_status", select: "tag-awaiting" },
  );
  assert.match(
    anytypePatches[0].properties.find((p) => p.key === "agent_log").text,
    /2026-12-22 muse: analisado\n2026-12-22 gabot: consideracoes enviadas/,
  );

  // 2) Segundo poll nao duplica envio nem re-patcha card ja em aguardando_aprovacao
  const poll2 = await board.pollOnce();
  assert.equal(poll2.notified, 0);
  assert.equal(poll2.reconciled, 0);
  assert.equal(sentMessages.length, 1);

  // 3) Reacao 👍 de outro participante e ignorada
  const unauth = await board.handleReaction({
    chatId: "sommelier@g.us",
    targetMessageId: "bot-msg-1",
    emoji: "👍",
    participant: "5511888888888@s.whatsapp.net",
  });
  assert.equal(unauth.handled, false);
  assert.equal(unauth.reason, "unauthorized");
  assert.equal(approvedCalls.length, 0);

  // 4) Duplo clique concorrente 👍 do Gabriel executa aprovacao apenas 1 vez
  const [r1, r2] = await Promise.all([
    board.handleReaction({
      chatId: "sommelier@g.us",
      targetMessageId: "bot-msg-1",
      emoji: "👍",
      participant: "5519971271952@s.whatsapp.net",
    }),
    board.handleReaction({
      chatId: "sommelier@g.us",
      targetMessageId: "bot-msg-1",
      emoji: "👍",
      participant: "5519971271952@s.whatsapp.net",
    }),
  ]);
  assert.equal(approvedCalls.length, 1);
  assert.ok([r1.reason, r2.reason].includes("published"));
  assert.ok([r1.reason, r2.reason].includes("in_flight"));
  assert.equal(cardStore.getByObjectId("card-19").status, "published");
  assert.equal(anytypePatches.length, 2);
  assert.deepEqual(
    anytypePatches[1].properties.find((p) => p.key === "review_status"),
    { key: "review_status", select: "tag-published" },
  );
  assert.match(sentMessages[1].text, /publicada no DevPedia/);

  db.close();
});

test("issue aberta direto no GitHub envia no grupo via resolveGroupId e 👎 marca rejeitado sem tocar no GitHub", async () => {
  const db = new Database(":memory:");
  setupDatabase(db);
  const cardStore = createReviewCardStore(db);
  const issueMsgStore = createIssueMessageStore(db);

  const anytypePatches = [];
  let approveCalled = false;
  const board = createDevpediaReviewBoard({
    anytypeConfig: ANYTYPE_CFG,
    anytypeClient: {
      searchByType: async () => [{ id: "card-22", name: "mitnc", properties: [{ key: "review_status", select: { key: "pronto_revisao" } }] }],
      getObject: async () => ({
        id: "card-22",
        name: "mitnc",
        properties: [
          { key: "review_status", select: { key: "pronto_revisao" } },
          { key: "github_issue", url: "https://github.com/ApenasGabs/devpedia/issues/22" },
        ],
        markdown: "## Considerações\nÉ apenas um texto de licença, não uma ferramenta executável.",
      }),
      updateProperties: async (id, properties) => {
        anytypePatches.push({ id, properties });
      },
    },
    publisher: {
      enabled: true,
      approveAndEnrich: async () => {
        approveCalled = true;
        return { status: "approved" };
      },
    },
    cardStore,
    issueMsgStore,
    approverJids: ["5519971271952"],
    resolveGroupId: async () => "sommelier@g.us",
    sendGroupReply: async (chatId, text, quoted) => ({ ok: true, to: chatId, messageId: "msg-22", text, quoted }),
    logger: { log() {}, warn() {} },
  });

  const polled = await board.pollOnce();
  assert.equal(polled.notified, 1);

  const res = await board.handleReaction({
    chatId: "sommelier@g.us",
    targetMessageId: "msg-22",
    emoji: "👎",
    participant: "5519971271952@s.whatsapp.net",
  });
  assert.equal(res.handled, true);
  assert.equal(res.reason, "rejected");
  assert.equal(approveCalled, false);
  assert.equal(cardStore.getByObjectId("card-22").status, "rejected");
  assert.deepEqual(
    anytypePatches.at(-1).properties.find((p) => p.key === "review_status"),
    { key: "review_status", select: "tag-rejected" },
  );

  db.close();
});

test("card sem issue valida vai para status erro no Anytype e falha no GitHub mantem awaiting_approval para retry", async () => {
  const db = new Database(":memory:");
  setupDatabase(db);
  const cardStore = createReviewCardStore(db);

  const patches = [];
  const board = createDevpediaReviewBoard({
    anytypeConfig: ANYTYPE_CFG,
    anytypeClient: {
      searchByType: async () => [
        { id: "card-bad", name: "Sem issue", properties: [{ key: "review_status", select: { key: "pronto_revisao" } }] },
        { id: "card-ok", name: "RetryTool", properties: [{ key: "review_status", select: { key: "pronto_revisao" } }] },
      ],
      getObject: async (id) =>
        id === "card-bad"
          ? { id, name: "Sem issue", properties: [{ key: "review_status", select: { key: "pronto_revisao" } }], markdown: "Teste" }
          : {
              id,
              name: "RetryTool",
              properties: [
                { key: "review_status", select: { key: "pronto_revisao" } },
                { key: "github_issue_number", number: 55 },
              ],
              markdown: "## Considerações\nBoa ferramenta.",
            },
      updateProperties: async (id, properties) => patches.push({ id, properties }),
    },
    publisher: {
      enabled: true,
      approveAndEnrich: async () => ({ status: "failed", error: "GitHub HTTP 502" }),
    },
    cardStore,
    approverJids: ["5519971271952"],
    resolveGroupId: async () => "sommelier@g.us",
    sendGroupReply: async () => ({ ok: true, messageId: "msg-55" }),
    logger: { log() {}, warn() {} },
  });

  const polled = await board.pollOnce();
  assert.equal(polled.errors, 1);
  assert.equal(polled.notified, 1);
  assert.equal(patches[0].id, "card-bad");
  assert.deepEqual(
    patches[0].properties.find((p) => p.key === "review_status"),
    { key: "review_status", select: "tag-error" },
  );

  const failedApprove = await board.handleReaction({
    chatId: "sommelier@g.us",
    targetMessageId: "msg-55",
    emoji: "👍",
    participant: "5519971271952@s.whatsapp.net",
  });
  assert.equal(failedApprove.reason, "publish_failed");
  // Continua awaiting_approval para o Gabriel tentar 👍 novamente
  assert.equal(cardStore.getByObjectId("card-ok").status, "awaiting_approval");

  db.close();
});

test("initWhatsappBot encaminha messages.reaction e reactionMessage e retorna messageId em sendGroupReply", async () => {
  const db = new Database(":memory:");
  setupDatabase(db);
  const listeners = new Map();
  const receivedReactions = [];

  const fakeSock = {
    user: { id: "5519971271952:1@s.whatsapp.net" },
    ev: {
      on: (event, fn) => listeners.set(event, fn),
      removeAllListeners: () => {},
    },
    ws: { close: () => {} },
    end: () => {},
    sendMessage: async () => ({ key: { id: "sent-id-999" } }),
  };

  const controller = await initWhatsappBot({
    repo: { getAllActiveUsers: () => [] },
    db,
    authDir: "/tmp/nonexistent-auth-dir",
    logsGroupsDir: "/tmp",
    logsUsersDir: "/tmp",
    onSommelierReaction: (evt) => receivedReactions.push(evt),
    createSocket: () => fakeSock,
    fetchVersion: async () => ({ version: [2, 3000, 100000], isLatest: true }),
    authStateFactory: () => ({ state: { creds: {}, keys: {} }, saveCreds: async () => {} }),
    startupWaitMs: 0,
  });

  await listeners.get("connection.update")({ connection: "open" });

  const sent = await controller.sendGroupReply("sommelier@g.us", "Teste");
  assert.equal(sent.ok, true);
  assert.equal(sent.messageId, "sent-id-999");

  await listeners.get("messages.reaction")([
    {
      key: { remoteJid: "sommelier@g.us", id: "sent-id-999" },
      reaction: { text: "👍", key: { participant: "5519971271952@s.whatsapp.net", fromMe: false } },
    },
  ]);

  await listeners.get("messages.upsert")({
    type: "notify",
    messages: [
      {
        key: { remoteJid: "sommelier@g.us", participant: "5519971271952@s.whatsapp.net", fromMe: false },
        message: { reactionMessage: { key: { remoteJid: "sommelier@g.us", id: "sent-id-999" }, text: "👎" } },
      },
    ],
  });

  assert.equal(receivedReactions.length, 2);
  assert.equal(receivedReactions[0].emoji, "👍");
  assert.equal(receivedReactions[0].targetMessageId, "sent-id-999");
  assert.equal(receivedReactions[1].emoji, "👎");

  controller.dispose();
  db.close();
});

test("parseTagsFromMarkdownSection ignora prosa/tabelas/virgulas na evidencia e parseReviewCard ignora archived e normaliza emojis em headings", () => {
  const tags = parseTagsFromMarkdownSection(
    [
      "Com base no README, sugiro estas tags:",
      "- **self-hosted** — tem docker-compose.yml, roda no Dell",
      "- `mcp-server` — expoe tools via stdio, SSE",
      "- roda-local: funciona offline, sem nuvem",
      "- [x] docker",
      "| eixo | valor |",
    ].join("\n"),
  );
  assert.deepEqual(tags, ["self-hosted", "mcp-server", "roda-local", "docker"]);

  // Card arquivado deve ser ignorado
  assert.equal(
    parseReviewCard({
      id: "archived-1",
      archived: true,
      properties: [{ key: "review_status", select: { key: "pronto_revisao" } }],
    }),
    null,
  );

  // Heading com emoji e dois-pontos funciona normalmente
  const card = parseReviewCard({
    id: "emoji-1",
    name: "ToolX",
    properties: [
      { key: "review_status", select: { key: "pronto_revisao" } },
      { key: "github_issue_number", number: 31 },
    ],
    markdown: "## 📝 Considerações:\nMuito bom para automação.\n\n## 🏷️ Tags sugeridas:\n- **cli** — interface de terminal, rapida",
  });
  assert.equal(card.considerations, "Muito bom para automação.");
  assert.deepEqual(card.tags, ["cli"]);
});

test("approveAndEnrich bloqueia PRs e issues fechadas e adiciona label ferramenta se estiver faltando", async () => {
  const calls = [];
  const fetchFn = async (url, init = {}) => {
    const method = init.method || "GET";
    calls.push({ method, url, body: init.body ? JSON.parse(init.body) : null });
    if (url.endsWith("/issues/10")) {
      return jsonRes(200, { number: 10, state: "open", pull_request: { url: "..." }, title: "PR #10", body: "" });
    }
    if (url.endsWith("/issues/11")) {
      return jsonRes(200, { number: 11, state: "closed", title: "Closed", body: "" });
    }
    if (method === "GET" && url.endsWith("/issues/12")) {
      return jsonRes(200, {
        number: 12,
        state: "open",
        title: "NoToolLabel",
        labels: [],
        html_url: "https://github.com/ApenasGabs/devpedia/issues/12",
        body: "### Link principal\n\nhttps://github.com/acme/x\n\n### Categoria principal\n\nBackend & APIs\n\n### Tags\n\n_No response_",
      });
    }
    if (method === "PATCH" && url.endsWith("/issues/12")) return jsonRes(200, { number: 12 });
    if (method === "GET" && url.includes("/issues/12/comments")) return jsonRes(200, []);
    if (method === "POST" && url.endsWith("/issues/12/comments")) return jsonRes(201, { id: 55 });
    if (method === "POST" && url.endsWith("/issues/12/labels")) return jsonRes(200, []);
    throw new Error(`Unexpected ${method} ${url}`);
  };

  const publisher = createDevpediaPublisher({
    config: { enabled: true, token: "ghp_test", repo: "ApenasGabs/devpedia" },
    fetchFn,
    logger: { log() {}, warn() {} },
  });

  const prRes = await publisher.approveAndEnrich({ issueNumber: 10, tags: ["cli"] });
  assert.equal(prRes.status, "failed");
  assert.match(prRes.error, /Pull Request/);

  const closedRes = await publisher.approveAndEnrich({ issueNumber: 11, tags: ["cli"] });
  assert.equal(closedRes.status, "failed");
  assert.match(closedRes.error, /não está aberta/);

  const okRes = await publisher.approveAndEnrich({ issueNumber: 12, tags: ["cli"], category: "Outra" });
  assert.equal(okRes.status, "approved");
  const labelCall = calls.find((c) => c.method === "POST" && c.url.endsWith("/issues/12/labels"));
  assert.deepEqual(labelCall.body.labels, ["ferramenta", "aprovado"]);
  // Comentario reflete a categoria preservada da issue ("Backend & APIs"), nao a sobrescrita descartada
  const commentCall = calls.find((c) => c.method === "POST" && c.url.endsWith("/issues/12/comments"));
  assert.match(commentCall.body.body, /Backend & APIs/);
  assert.doesNotMatch(commentCall.body.body, /Outra/);
});

test("reidratacao de aguardando_aprovacao, reconciliacao de PATCH falho, isolamento de erro no batch e preservacao de agent_log", async () => {
  const db = new Database(":memory:");
  setupDatabase(db);
  const cardStore = createReviewCardStore(db);

  // Simula card que ja foi enviado ao WhatsApp mas cujo PATCH anterior no Anytype falhou
  cardStore.upsert({
    anytypeObjectId: "card-reconcile",
    issueNumber: 70,
    toolName: "ReconcileTool",
    status: "awaiting_approval",
    whatsappChatId: "sommelier@g.us",
    whatsappMsgId: "msg-70",
    tags: ["cli"],
  });

  const patches = [];
  let sendCount = 0;
  let failGetObjectForRehydrated = false;

  const board = createDevpediaReviewBoard({
    anytypeConfig: ANYTYPE_CFG,
    anytypeClient: {
      searchByType: async () => [
        {
          id: "card-rehydrated",
          name: "RehydratedTool",
          properties: [
            { key: "review_status", select: { key: "aguardando_aprovacao" } },
            { key: "github_issue_number", number: 71 },
            { key: "whatsapp_msg_id", text: "msg-71" },
          ],
        },
        {
          id: "card-reconcile",
          name: "ReconcileTool",
          properties: [
            { key: "review_status", select: { key: "pronto_revisao" } },
            { key: "github_issue_number", number: 70 },
            { key: "agent_log", text: "2026-12-22 muse: criada" },
          ],
        },
        {
          id: "card-throw",
          name: "ThrowTool",
          properties: [{ key: "review_status", select: { key: "pronto_revisao" } }],
        },
        {
          id: "card-after-throw",
          name: "AfterThrowTool",
          properties: [{ key: "review_status", select: { key: "pronto_revisao" } }],
        },
      ],
      getObject: async (id) => {
        if (id === "card-rehydrated") {
          if (failGetObjectForRehydrated) throw new Error("Anytype timeout");
          return {
            id,
            name: "RehydratedTool",
            properties: [
              { key: "review_status", select: { key: "aguardando_aprovacao" } },
              { key: "github_issue_number", number: 71 },
              { key: "whatsapp_msg_id", text: "msg-71" },
              { key: "devpedia_tags", text: "docker" },
            ],
            markdown: "## Considerações\nReidratado com sucesso.",
          };
        }
        return {
          id,
          name: id,
          properties: [
            { key: "review_status", select: { key: "pronto_revisao" } },
            { key: "github_issue_number", number: id === "card-throw" ? 72 : 73 },
          ],
          markdown: "## Considerações\nTeste batch.",
        };
      },
      updateProperties: async (id, properties) => {
        patches.push({ id, properties });
      },
    },
    publisher: {
      enabled: true,
      approveAndEnrich: async ({ issueNumber, tags }) => ({
        status: "approved",
        issueNumber,
        name: "RehydratedTool",
        slug: "rehydratedtool",
        devpediaUrl: "https://devpedia-pi.vercel.app/#/ferramenta/rehydratedtool",
        tags,
        radar: "",
      }),
    },
    cardStore,
    approverJids: ["5519971271952"],
    resolveGroupId: async () => "sommelier@g.us",
    sendGroupReply: async (chatId, text, quoted) => {
      sendCount++;
      if (text.includes("card-throw")) throw new Error("Socket blip");
      return { ok: true, to: chatId, messageId: `sent-${sendCount}`, quoted };
    },
    logger: { log() {}, warn() {} },
  });

  const polled = await board.pollOnce();
  assert.equal(polled.rehydrated, 1);
  assert.equal(polled.reconciled, 1);
  assert.equal(polled.errors, 1);
  assert.equal(polled.notified, 1); // card-after-throw continuou mesmo apos excecao no card-throw
  assert.ok(cardStore.getByMessage("sommelier@g.us", "msg-71"));

  // Aprovar card reidratado com falha transitoria de getObject NAO deve sobrescrever agent_log com string vazia
  failGetObjectForRehydrated = true;
  let lastQuoted = null;
  const boardWithCapture = createDevpediaReviewBoard({
    anytypeConfig: ANYTYPE_CFG,
    anytypeClient: {
      getObject: async () => {
        throw new Error("transient");
      },
      updateProperties: async (id, properties) => {
        patches.push({ id, properties });
      },
    },
    publisher: {
      enabled: true,
      approveAndEnrich: async ({ issueNumber, tags }) => ({
        status: "approved",
        issueNumber,
        name: "RehydratedTool",
        slug: "rehydratedtool",
        devpediaUrl: "https://devpedia-pi.vercel.app/#/ferramenta/rehydratedtool",
        tags,
        radar: "",
      }),
    },
    cardStore,
    approverJids: ["5519971271952"],
    resolveGroupId: async () => "sommelier@g.us",
    sendGroupReply: async (_chatId, _text, quoted) => {
      lastQuoted = quoted;
      return { ok: true, messageId: "confirm-71" };
    },
    logger: { log() {}, warn() {} },
  });

  const res = await boardWithCapture.handleReaction({
    chatId: "sommelier@g.us",
    targetMessageId: "msg-71",
    emoji: "👍",
    participant: "5519971271952@s.whatsapp.net",
  });
  assert.equal(res.reason, "published");
  // Quoted reply na mensagem do proprio bot usa fromMe: true
  assert.equal(lastQuoted.fromMe, true);
  // PATCH no Anytype nao enviou agent_log vazio quando getObject falhou
  const lastPatch = patches.at(-1);
  assert.equal(lastPatch.id, "card-rehydrated");
  assert.equal(
    lastPatch.properties.some((p) => p.key === "agent_log"),
    false,
  );

  // start() recusa iniciar quando approverJids esta vazio (fail-closed)
  const noApproverBoard = createDevpediaReviewBoard({
    anytypeConfig: ANYTYPE_CFG,
    anytypeClient: { searchByType: async () => [] },
    publisher: { enabled: true },
    approverJids: [],
    logger: { log() {}, warn() {} },
  });
  assert.equal(noApproverBoard.start(), false);

  db.close();
});

test("initWhatsappBot resolve @lid via lidMapping.getPNForLID, repassa fromMe em sendGroupReply e limpa messages.reaction no dispose", async () => {
  const db = new Database(":memory:");
  setupDatabase(db);
  const listeners = new Map();
  const removed = [];
  const sentCalls = [];
  const receivedReactions = [];

  const fakeSock = {
    user: { id: "5519999999999:1@s.whatsapp.net" },
    signalRepository: {
      lidMapping: {
        getPNForLID: async (lid) => (lid === "424242@lid" ? "5519971271952@s.whatsapp.net" : null),
      },
    },
    ev: {
      on: (event, fn) => listeners.set(event, fn),
      removeAllListeners: (event) => removed.push(event),
    },
    ws: { close: () => {} },
    end: () => {},
    sendMessage: async (jid, content, options) => {
      sentCalls.push({ jid, content, options });
      return { key: { id: "sent-lid-1" } };
    },
  };

  const controller = await initWhatsappBot({
    repo: { getAllActiveUsers: () => [] },
    db,
    authDir: "/tmp/nonexistent-auth-dir",
    logsGroupsDir: "/tmp",
    logsUsersDir: "/tmp",
    onSommelierReaction: (evt) => receivedReactions.push(evt),
    createSocket: () => fakeSock,
    fetchVersion: async () => ({ version: [2, 3000, 100000], isLatest: true }),
    authStateFactory: () => ({ state: { creds: {}, keys: {} }, saveCreds: async () => {} }),
    startupWaitMs: 0,
  });

  await listeners.get("connection.update")({ connection: "open" });

  await controller.sendGroupReply("sommelier@g.us", "Confirmado", {
    messageId: "bot-own-msg",
    fromMe: true,
    text: "Original",
  });
  assert.equal(sentCalls[0].options.quoted.key.fromMe, true);
  assert.equal(sentCalls[0].options.quoted.key.participant, undefined);

  await listeners.get("messages.reaction")([
    {
      key: { remoteJid: "sommelier@g.us", id: "bot-own-msg" },
      reaction: { text: "👍", key: { participant: "424242@lid", fromMe: false } },
    },
  ]);

  assert.equal(receivedReactions.length, 1);
  assert.equal(receivedReactions[0].participant, "424242@lid");
  assert.equal(receivedReactions[0].participantAlt, "5519971271952@s.whatsapp.net");
  assert.equal(isAuthorizedApprover(receivedReactions[0], ["5519971271952"]), true);

  controller.dispose();
  assert.ok(removed.includes("messages.reaction"));
  db.close();
});

test("preserva todas as tags (>25) no parse e na mensagem do grupo sem truncar tags nem rodape", () => {
  const allFiftyTags = Array.from({ length: 50 }, (_, i) => `integracao-grafo-aresta-${String(i + 1).padStart(2, "0")}`);
  const firstThirty = allFiftyTags.slice(0, 30);
  // Inclui 2 tags sobrepostas (29 e 30) para validar deduplicacao real entre propriedade e markdown
  const bodyTagsWithOverlap = allFiftyTags.slice(28);

  // parseTagsList via CSV e array nao corta em 25
  assert.deepEqual(parseTagsList(allFiftyTags.join(", ")), allFiftyTags);
  assert.deepEqual(parseTagsList(allFiftyTags), allFiftyTags);

  // parseTagsFromMarkdownSection nao corta em 25
  const mdBullets = allFiftyTags.map((t) => `- \`${t}\` — evidencia da ${t}`).join("\n");
  assert.deepEqual(parseTagsFromMarkdownSection(mdBullets), allFiftyTags);

  // parseReviewCard preserva todas as 50 tags combinadas (prop + body) deduplicando sobreposicoes
  const card = parseReviewCard({
    id: "obj-32-echo",
    name: "Echo",
    properties: [
      { key: "review_status", select: { key: "pronto_revisao" } },
      { key: "github_issue", url: "https://github.com/ApenasGabs/devpedia/issues/32" },
      { key: "devpedia_tags", text: firstThirty.join(", ") },
    ],
    markdown: [
      "## Considerações",
      "A".repeat(3200),
      "",
      "## Tags sugeridas",
      ...bodyTagsWithOverlap.map((t) => `- \`${t}\` — aresta de grafo`),
    ].join("\n"),
  });

  assert.equal(card.tags.length, 50);
  assert.deepEqual(card.tags, allFiftyTags);

  // formatReviewGroupMessage com tags realistas (>1500 chars) reduz dinamicamente considerations (<2200),
  // preserva todas as 50 tags e o rodape de reacao dentro de 3800 chars
  const msg = formatReviewGroupMessage(card);
  for (const tag of allFiftyTags) {
    assert.ok(msg.includes(`\`${tag}\``), `Faltou a tag ${tag} na mensagem do grupo`);
  }
  assert.match(msg, /📝 \*Considerações:\*\nA+…\n\n👉 Reaja com \*👍\* nesta mensagem para publicar no DevPedia/);
  assert.ok(msg.length <= 3800, `Mensagem excedeu limite: ${msg.length}`);
  const notesMatch = msg.match(/📝 \*Considerações:\*\n(A+…)/);
  assert.ok(notesMatch && notesMatch[1].length < 2200, "Orcamento dinamico de considerations deveria ser menor que 2200");

  // Fallback notesBudget < 2: quando tags quase esgotam 3800 chars, omite consideracoes e preserva tags + rodape
  const hugeTags = Array.from({ length: 130 }, (_, i) => `aresta-taxonomia-completa-${String(i + 1).padStart(3, "0")}`);
  const hugeMsg = formatReviewGroupMessage({
    ...card,
    tags: hugeTags,
    considerations: "Consideracoes que nao cabem no restante do limite.",
  });
  assert.ok(!hugeMsg.includes("📝 *Considerações:*"));
  assert.ok(hugeMsg.includes(`\`${hugeTags[0]}\``));
  assert.ok(hugeMsg.includes(`\`${hugeTags[hugeTags.length - 1]}\``));
  assert.match(hugeMsg, /👉 Reaja com \*👍\* nesta mensagem para publicar no DevPedia/);
});
