import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { handlePrivateCommand } from "../src/bot/commands.js";
import { createRepo } from "../src/db/repo.js";
import { setupDatabase } from "../src/db/schema.js";

function createInMemoryRepo() {
  const db = new Database(":memory:");
  setupDatabase(db);
  return { db, repo: createRepo(db) };
}

async function runCommand({ repo, text }) {
  const replies = [];
  await handlePrivateCommand({
    client: {
      async sendMessage() {},
    },
    repo,
    chatId: "u1",
    name: "Gabs",
    text,
    sendPrivateReply: async (_chatId, messageText) => {
      replies.push(messageText);
    },
  });
  return replies;
}

test("/cupons e alias now exibem cupons recentes usando store_name persistido no banco", async () => {
  const { db, repo } = createInMemoryRepo();

  repo.upsertCoupon({
    code: "AFFBF01",
    groupId: "g1",
    groupName: "XT OFERTAS #7",
    messageText: "Mouse Gamer em oferta com cupom AFFBF01",
    isExhausted: false,
    storeName: "AliExpress",
  });

  repo.upsertCoupon({
    code: "MUNDOIA10",
    groupId: "g2",
    groupName: "Ofertas Gerais",
    messageText: "Use MUNDOIA10 hoje",
    isExhausted: false,
    storeName: "Loja Detectada IA",
  });

  for (const input of ["/cupons", "now", "cupons", "c6", "cc1"]) {
    const replies = await runCommand({ repo, text: input });
    assert.equal(replies.length, 1);
    assert.match(replies[0], /Cupons recentes:/);
    assert.match(replies[0], /AFFBF01 \| AliExpress/);
    assert.match(replies[0], /MUNDOIA10 \| Loja Detectada IA/);
  }

  db.close();
});

test("/cupons faz fallback para detectStoreFromText quando store_name esta como Desconhecido", async () => {
  const { db, repo } = createInMemoryRepo();

  repo.upsertCoupon({
    code: "AMAZON15",
    groupId: "g1",
    groupName: "Promos Gerais",
    messageText: "Cupom AMAZON15 valido na Amazon Brasil",
    isExhausted: false,
    storeName: "Desconhecido",
  });

  const replies = await runCommand({ repo, text: "/cupons" });
  assert.equal(replies.length, 1);
  assert.match(replies[0], /AMAZON15 \| Amazon/);

  db.close();
});

test("/cupons informa quando nenhum cupom possui loja identificada", async () => {
  const { db, repo } = createInMemoryRepo();

  repo.upsertCoupon({
    code: "SEMNOME10",
    groupId: "g1",
    groupName: "Grupo Generico",
    messageText: "Use SEMNOME10 para desconto",
    isExhausted: false,
    storeName: "Loja nao identificada",
  });

  const replies = await runCommand({ repo, text: "/cupons" });
  assert.equal(replies.length, 1);
  assert.equal(replies[0], "Nenhum cupom com loja identificada no momento.");

  db.close();
});

test("/cupons respeita limite de 15 linhas mesmo com cupons sem loja intercalados", async () => {
  const { db, repo } = createInMemoryRepo();

  for (let i = 1; i <= 18; i += 1) {
    repo.upsertCoupon({
      code: `VALIDO${i}`,
      groupId: "g1",
      groupName: "Grupo VIP",
      messageText: `Cupom VALIDO${i}`,
      isExhausted: false,
      storeName: "Mercado Livre",
    });
  }

  for (let i = 1; i <= 5; i += 1) {
    repo.upsertCoupon({
      code: `SEMLOJA${i}`,
      groupId: "g1",
      groupName: "Grupo Generico",
      messageText: `Cupom SEMLOJA${i}`,
      isExhausted: false,
      storeName: "Desconhecido",
    });
  }

  const replies = await runCommand({ repo, text: "/cupons" });
  assert.equal(replies.length, 1);
  const couponLines = replies[0]
    .split("\n")
    .filter((line) => line.includes(" | Mercado Livre"));
  assert.equal(couponLines.length, 15);

  db.close();
});
