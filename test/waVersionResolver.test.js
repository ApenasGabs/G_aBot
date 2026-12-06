import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { clearSqliteAuthState } from "../src/bot/sqliteAuthState.js";
import {
  compareWaVersions,
  createWaVersionResolver,
  formatWaVersion,
  isValidWaVersion,
  readCachedWaVersion,
  writeCachedWaVersion,
} from "../src/bot/waVersionResolver.js";
import { setupDatabase } from "../src/db/schema.js";

const createTestDb = () => {
  const db = new Database(":memory:");
  setupDatabase(db);
  return db;
};

test("helpers validam, comparam e formatam tuplas de versao WA", () => {
  assert.equal(isValidWaVersion([2, 3000, 1057583332]), true);
  assert.equal(isValidWaVersion([2, 3000]), false);
  assert.equal(isValidWaVersion([2, -1, 10]), false);
  assert.equal(isValidWaVersion("2.3000.1"), false);

  assert.ok(compareWaVersions([2, 3000, 1057583332], [2, 3000, 1035194821]) > 0);
  assert.ok(compareWaVersions([2, 3000, 1035194821], [2, 3000, 1057583332]) < 0);
  assert.equal(compareWaVersions([2, 3000, 1057583332], [2, 3000, 1057583332]), 0);

  assert.equal(formatWaVersion([2, 3000, 1057583332]), "2.3000.1057583332");
  assert.equal(formatWaVersion(null), null);
});

test("resolve prioriza fetchLatestWaWebVersion e persiste no SQLite sem ser apagado por clearSqliteAuthState", async () => {
  const db = createTestDb();
  let baileysCalls = 0;

  try {
    const resolver = createWaVersionResolver({
      db,
      fetchWaWebVersion: async () => ({
        version: [2, 3000, 1057583332],
        isLatest: true,
      }),
      fetchBaileysVersion: async () => {
        baileysCalls += 1;
        return { version: [2, 3000, 1035194821], isLatest: false };
      },
    });

    const result = await resolver.resolve();
    assert.deepEqual(result, {
      version: [2, 3000, 1057583332],
      source: "wa_web",
      isLatest: true,
    });
    assert.equal(baileysCalls, 0);
    assert.deepEqual(readCachedWaVersion(db), [2, 3000, 1057583332]);

    // Reset de sessao limpa apenas creds/keys, mantendo wa_runtime_meta intacta
    db.prepare("INSERT INTO wa_auth_creds (id, data) VALUES (1, ?)").run('{"me":{"id":"1"}}');
    clearSqliteAuthState(db);
    assert.deepEqual(readCachedWaVersion(db), [2, 3000, 1057583332]);

    // Nao regride versao persistida para uma menor
    assert.equal(writeCachedWaVersion(db, [2, 3000, 1035194821]), false);
    assert.deepEqual(readCachedWaVersion(db), [2, 3000, 1057583332]);
  } finally {
    db.close();
  }
});

test("resolve faz fallback para fetchLatestBaileysVersion apenas quando isLatest === true", async () => {
  const db = createTestDb();

  try {
    const resolver = createWaVersionResolver({
      db,
      fetchWaWebVersion: async () => {
        throw new Error("timeout wa web");
      },
      fetchBaileysVersion: async () => ({
        version: [2, 3000, 1056491763],
        isLatest: true,
      }),
    });

    const result = await resolver.resolve();
    assert.deepEqual(result, {
      version: [2, 3000, 1056491763],
      source: "baileys",
      isLatest: true,
    });
    assert.deepEqual(readCachedWaVersion(db), [2, 3000, 1056491763]);
  } finally {
    db.close();
  }
});

test("resolve reutiliza cache SQLite/memoria e evita regressao quando ambos endpoints retornam 404/isLatest:false", async () => {
  const db = createTestDb();

  try {
    // Simula cache previamente gravado de uma sessao anterior bem-sucedida
    writeCachedWaVersion(db, [2, 3000, 1057583332]);

    const resolver = createWaVersionResolver({
      db,
      fetchWaWebVersion: async () => ({
        version: [2, 3000, 1035194821],
        isLatest: false,
        error: new Error("network down"),
      }),
      fetchBaileysVersion: async () => ({
        version: [2, 3000, 1035194821],
        isLatest: false,
        error: new Error("Not Found (404)"),
      }),
    });

    const result = await resolver.resolve();
    assert.deepEqual(result, {
      version: [2, 3000, 1057583332],
      source: "cache",
      isLatest: false,
    });
  } finally {
    db.close();
  }
});

test("resolve usa maior fallback do pacote se nao ha cache e lanca erro se tudo falhar sem versao", async () => {
  const db = createTestDb();

  try {
    const fallbackResolver = createWaVersionResolver({
      db,
      fetchWaWebVersion: async () => ({
        version: [2, 3000, 1040000000],
        isLatest: false,
      }),
      fetchBaileysVersion: async () => ({
        version: [2, 3000, 1035194821],
        isLatest: false,
      }),
    });

    const fallbackRes = await fallbackResolver.resolve();
    assert.deepEqual(fallbackRes, {
      version: [2, 3000, 1040000000],
      source: "fallback",
      isLatest: false,
    });

    const brokenResolver = createWaVersionResolver({
      db,
      fetchWaWebVersion: async () => {
        throw new Error("wa web down");
      },
      fetchBaileysVersion: async () => {
        throw new Error("github 404");
      },
    });

    await assert.rejects(() => brokenResolver.resolve(), /github 404/);
  } finally {
    db.close();
  }
});
