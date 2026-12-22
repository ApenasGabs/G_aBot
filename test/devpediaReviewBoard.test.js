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
        title: "LichtFeld Studio",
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
  const fakeAnytype = {
    searchByType: async () => [
      {
        id: "card-19",
        name: "homelab-diagram",
        properties: [{ key: "review_status", select: { key: "pronto_revisao" } }],
      },
    ],
    getObject: async () => ({
      id: "card-19",
      name: "homelab-diagram",
      properties: [
        { key: "review_status", select: { key: "pronto_revisao" } },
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

  // 2) Segundo poll nao duplica envio
  const poll2 = await board.pollOnce();
  assert.equal(poll2.notified, 0);
  assert.equal(poll2.skipped, 1);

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
