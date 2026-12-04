import { normalizeText } from "../utils/text.js";
import { triggerDebouncedSync } from "../services/supabaseSync.js";

export function createRepo(db) {
  const normalizeAlertMode = (mode) => {
    const normalized = String(mode || "").trim().toLowerCase();
    return normalized === "compact" ? "compact" : "full";
  };

  const sanitizeSqliteString = (value) => {
    if (value === null || value === undefined) return "";
    return String(value).replace(/\0/g, "");
  };

  const upsertUserStmt = db.prepare(`
    INSERT INTO users (chat_id, name, is_active)
    VALUES (?, ?, 1)
    ON CONFLICT(chat_id) DO UPDATE SET
      name = excluded.name,
      is_active = 1
  `);

  const findUserByChatIdStmt = db.prepare(`
    SELECT chat_id
    FROM users
    WHERE chat_id = ?
    LIMIT 1
  `);

  const getUserAlertModeStmt = db.prepare(`
    SELECT alert_mode
    FROM users
    WHERE chat_id = ?
    LIMIT 1
  `);

  const updateUserAlertModeStmt = db.prepare(`
    UPDATE users
    SET alert_mode = ?
    WHERE chat_id = ?
  `);

                                                                                                                                                                                                                                                                                                                                    const insertKeywordStmt = db.prepare(`
    INSERT INTO keywords (user_id, term, term_normalized, max_price_cents)
    VALUES (?, ?, ?, ?)
  `);

  const findKeywordByUserAndNormalizedStmt = db.prepare(`
    SELECT id, term, max_price_cents
    FROM keywords
    WHERE user_id = ? AND term_normalized = ?
    LIMIT 1
  `);

  const updateKeywordStmt = db.prepare(`
    UPDATE keywords
    SET term = ?,
        max_price_cents = ?
    WHERE id = ?
  `);

  const removeKeywordStmt = db.prepare(`
    DELETE FROM keywords
    WHERE user_id = ? AND term_normalized = ?
  `);

  const removeAllKeywordsStmt = db.prepare(`
    DELETE FROM keywords
    WHERE user_id = ?
  `);

  const listKeywordsStmt = db.prepare(`
    SELECT term, max_price_cents FROM keywords
    WHERE user_id = ?
    ORDER BY term COLLATE NOCASE
  `);

  const listAllKeywordsStmt = db.prepare(`
    SELECT k.user_id, k.term, k.term_normalized, k.max_price_cents
    FROM keywords k
    INNER JOIN users u ON u.chat_id = k.user_id
    WHERE u.is_active = 1
  `);

  const insertProcessedOfferStmt = db.prepare(`
    INSERT INTO processed_offers (hash_id)
    VALUES (?)
    ON CONFLICT(hash_id) DO NOTHING
  `);

  const cleanupProcessedOffersStmt = db.prepare(`
    DELETE FROM processed_offers
    WHERE created_at < datetime('now', '-' || ? || ' days')
  `);

  const addGroupSuggestionStmt = db.prepare(`
    INSERT INTO group_suggestions (
      user_id,
      user_name,
      group_link,
      invite_code,
      group_name,
      status
    )
    VALUES (?, ?, ?, ?, ?, 'pending')
  `);

  const findGroupSuggestionByInviteCodeStmt = db.prepare(`
    SELECT
      id,
      user_id,
      user_name,
      group_link,
      invite_code,
      group_name,
      status,
      created_at
    FROM group_suggestions
    WHERE invite_code = ?
    ORDER BY created_at DESC
    LIMIT 1
  `);

  const addGeneralSuggestionStmt = db.prepare(`
    INSERT INTO general_suggestions (
      user_id,
      user_name,
      suggestion_text,
      suggestion_type,
      status
    )
    VALUES (?, ?, ?, ?, 'pending')
  `);

  const listPendingGroupSuggestionsStmt = db.prepare(`
    SELECT
      id,
      user_id,
      user_name,
      group_link,
      invite_code,
      group_name,
      status,
      created_at
    FROM group_suggestions
    WHERE status IN ('pending', 'read')
    ORDER BY created_at DESC
    LIMIT ?
  `);

  const listPendingGeneralSuggestionsStmt = db.prepare(`
    SELECT
      id,
      user_id,
      user_name,
      suggestion_text,
      suggestion_type,
      status,
      created_at
    FROM general_suggestions
    WHERE status IN ('pending', 'read')
    ORDER BY created_at DESC
    LIMIT ?
  `);

  const listPendingGroupSuggestionsToMarkReadStmt = db.prepare(`
    SELECT id, user_id, user_name, group_name
    FROM group_suggestions
    WHERE status = 'pending'
    ORDER BY created_at DESC
    LIMIT ?
  `);

  const listPendingGeneralSuggestionsToMarkReadStmt = db.prepare(`
    SELECT id, user_id, user_name, suggestion_text
    FROM general_suggestions
    WHERE status = 'pending'
    ORDER BY created_at DESC
    LIMIT ?
  `);

  const markGroupSuggestionAsReadByIdStmt = db.prepare(`
    UPDATE group_suggestions
    SET status = 'read'
    WHERE id = ? AND status = 'pending'
  `);

  const markGeneralSuggestionAsReadByIdStmt = db.prepare(`
    UPDATE general_suggestions
    SET status = 'read'
    WHERE id = ? AND status = 'pending'
  `);

  const markPendingGroupSuggestionsAsReadTx = db.transaction((limit) => {
    const rows = listPendingGroupSuggestionsToMarkReadStmt.all(limit);
    for (const row of rows) {
      markGroupSuggestionAsReadByIdStmt.run(row.id);
    }
    return rows;
  });

  const markPendingGeneralSuggestionsAsReadTx = db.transaction((limit) => {
    const rows = listPendingGeneralSuggestionsToMarkReadStmt.all(limit);
    for (const row of rows) {
      markGeneralSuggestionAsReadByIdStmt.run(row.id);
    }
    return rows;
  });

  const updateGroupSuggestionStatusStmt = db.prepare(`
    UPDATE group_suggestions
    SET status = ?
    WHERE id = ?
  `);

  const updateGeneralSuggestionStatusStmt = db.prepare(`
    UPDATE general_suggestions
    SET status = ?
    WHERE id = ?
  `);

  const getGroupSuggestionByIdStmt = db.prepare(`
    SELECT
      id,
      user_id,
      user_name,
      group_link,
      invite_code,
      group_name,
      status,
      created_at
    FROM group_suggestions
    WHERE id = ?
    LIMIT 1
  `);

  const getGeneralSuggestionByIdStmt = db.prepare(`
    SELECT
      id,
      user_id,
      user_name,
      suggestion_text,
      suggestion_type,
      status,
      created_at
    FROM general_suggestions
    WHERE id = ?
    LIMIT 1
  `);

  const listAllKeywordRowsStmt = db.prepare(`
    SELECT id, user_id, term
    FROM keywords
    ORDER BY user_id, id
  `);

  const updateKeywordNormalizedStmt = db.prepare(`
    UPDATE keywords
    SET term_normalized = ?
    WHERE id = ?
  `);

  const deleteKeywordByIdStmt = db.prepare(`
    DELETE FROM keywords
    WHERE id = ?
  `);

  const normalizeStoredKeywordsTx = db.transaction(() => {
    const rows = listAllKeywordRowsStmt.all();
    const seen = new Set();
    let updated = 0;
    let removedDuplicates = 0;

    for (const row of rows) {
      const normalized = normalizeText(row.term || "");
      if (!normalized) {
        deleteKeywordByIdStmt.run(row.id);
        removedDuplicates += 1;
        continue;
      }

      const dedupeKey = `${row.user_id}::${normalized}`;
      if (seen.has(dedupeKey)) {
        deleteKeywordByIdStmt.run(row.id);
        removedDuplicates += 1;
        continue;
      }

      seen.add(dedupeKey);
      updateKeywordNormalizedStmt.run(normalized, row.id);
      updated += 1;
    }

    return { updated, removedDuplicates };
  });

  const upsertCouponStmt = db.prepare(`
    INSERT INTO coupons (
      code,
      code_normalized,
      group_id,
      group_name,
      message_text,
      is_exhausted,
      store_name,
      mention_count,
      first_seen_at,
      last_seen_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    ON CONFLICT(code_normalized, group_id) DO UPDATE SET
      last_seen_at = CURRENT_TIMESTAMP,
      is_exhausted = excluded.is_exhausted,
      message_text = excluded.message_text,
      store_name = excluded.store_name,
      mention_count = coupons.mention_count + 1
  `);

  const findCouponByKeyStmt = db.prepare(`
    SELECT id
    FROM coupons
    WHERE code_normalized = ? AND group_id = ?
    LIMIT 1
  `);

  const findCouponByCodeStmt = db.prepare(`
    SELECT id
    FROM coupons
    WHERE code_normalized = ?
    LIMIT 1
  `);

  const listRecentCouponsStmt = db.prepare(`
    SELECT
      code,
      COALESCE(
        MAX(CASE WHEN store_name != 'Loja nao identificada' AND store_name != 'Desconhecido' THEN store_name END),
        'Loja nao identificada'
      ) as store_name,
      MAX(message_text) as message_text,
      MAX(group_name) as group_name,
      SUM(mention_count) as mention_count,
      MAX(strftime('%s', last_seen_at)) * 1000 as last_seen_timestamp,
      MIN(strftime('%s', first_seen_at)) * 1000 as first_seen_timestamp
    FROM coupons
    WHERE is_exhausted = 0
    GROUP BY code_normalized
    ORDER BY MAX(last_seen_at) DESC
    LIMIT ?
  `);

  const searchCouponsByStoreStmt = db.prepare(`
    SELECT
      code,
      group_name,
      message_text,
      is_exhausted,
      store_name,
      mention_count,
      strftime('%s', last_seen_at) * 1000 as last_seen_timestamp
    FROM coupons
    WHERE is_exhausted = 0
      AND (
        LOWER(group_name) LIKE LOWER(?)
        OR LOWER(message_text) LIKE LOWER(?)
      )
    ORDER BY last_seen_at DESC
    LIMIT 20
  `);

  const addCouponInterestStmt = db.prepare(`
    INSERT INTO coupon_interests (user_id, store_name, store_normalized)
    VALUES (?, ?, ?)
    ON CONFLICT(user_id, store_normalized) DO NOTHING
  `);

  const removeCouponInterestStmt = db.prepare(`
    DELETE FROM coupon_interests
    WHERE user_id = ? AND store_normalized = ?
  `);

  const listCouponInterestsStmt = db.prepare(`
    SELECT store_name FROM coupon_interests
    WHERE user_id = ?
    ORDER BY store_name COLLATE NOCASE
  `);

  const listAllCouponInterestsStmt = db.prepare(`
    SELECT ci.user_id, ci.store_name, ci.store_normalized, COALESCE(u.alert_mode, 'full') as alert_mode
    FROM coupon_interests ci
    INNER JOIN users u ON u.chat_id = ci.user_id
    WHERE u.is_active = 1
  `);

  const upsertCouponStoreMetricStmt = db.prepare(`
    INSERT INTO coupon_store_metrics (
      store_normalized,
      store_name,
      detected_count,
      matched_count,
      false_positive_count,
      updated_at
    )
    VALUES (?, ?, 0, 0, 0, CURRENT_TIMESTAMP)
    ON CONFLICT(store_normalized) DO UPDATE SET
      store_name = excluded.store_name,
      updated_at = CURRENT_TIMESTAMP
  `);

  const incrementDetectedMetricStmt = db.prepare(`
    UPDATE coupon_store_metrics
    SET detected_count = detected_count + ?,
        updated_at = CURRENT_TIMESTAMP
    WHERE store_normalized = ?
  `);

  const incrementMatchedMetricStmt = db.prepare(`
    UPDATE coupon_store_metrics
    SET matched_count = matched_count + ?,
        updated_at = CURRENT_TIMESTAMP
    WHERE store_normalized = ?
  `);

  const incrementFalsePositiveMetricStmt = db.prepare(`
    UPDATE coupon_store_metrics
    SET false_positive_count = false_positive_count + ?,
        updated_at = CURRENT_TIMESTAMP
    WHERE store_normalized = ?
  `);

  const incrementCouponStoreMetricTx = db.transaction((storeName, eventType, amount = 1) => {
    const rawSafeStore = sanitizeSqliteString(storeName).trim() || "Loja nao identificada";
    const storeNormalized = normalizeText(rawSafeStore) || "loja nao identificada";
    const safeAmount = Number.isFinite(amount) ? Math.max(1, Math.floor(amount)) : 1;

    upsertCouponStoreMetricStmt.run(storeNormalized, rawSafeStore);

    if (eventType === "detected") {
      incrementDetectedMetricStmt.run(safeAmount, storeNormalized);
      return;
    }

    if (eventType === "matched") {
      incrementMatchedMetricStmt.run(safeAmount, storeNormalized);
      return;
    }

    if (eventType === "false_positive") {
      incrementFalsePositiveMetricStmt.run(safeAmount, storeNormalized);
    }
  });

  const listCouponStoreMetricsStmt = db.prepare(`
    SELECT
      store_name,
      store_normalized,
      detected_count,
      matched_count,
      false_positive_count,
      strftime('%s', updated_at) * 1000 as updated_at_timestamp
    FROM coupon_store_metrics
    ORDER BY detected_count DESC, matched_count DESC
    LIMIT ?
  `);

  const getUserRawStmt = db.prepare('SELECT * FROM users WHERE chat_id = ? LIMIT 1');
  const listKeywordsRawStmt = db.prepare('SELECT * FROM keywords WHERE user_id = ?');
  const listCouponInterestsRawStmt = db.prepare('SELECT * FROM coupon_interests WHERE user_id = ?');
  const countUsersStmt = db.prepare('SELECT COUNT(*) as count FROM users WHERE is_active = 1');
  
  const clearAllKeywordsStmt = db.prepare('DELETE FROM keywords');
  const clearAllInterestsStmt = db.prepare('DELETE FROM coupon_interests');
  
  const clearUserKeywordsStmt = db.prepare('DELETE FROM keywords WHERE user_id = ?');
  const clearUserInterestsStmt = db.prepare('DELETE FROM coupon_interests WHERE user_id = ?');
  
  const insertUserRawStmt = db.prepare(`
    INSERT INTO users (chat_id, name, is_active, alert_mode, created_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(chat_id) DO UPDATE SET
      name = excluded.name,
      is_active = excluded.is_active,
      alert_mode = excluded.alert_mode
  `);
  
  const insertKeywordRawStmt = db.prepare(`
    INSERT INTO keywords (user_id, term, term_normalized, max_price_cents)
    VALUES (?, ?, ?, ?)
  `);
  
  const insertInterestRawStmt = db.prepare(`
    INSERT INTO coupon_interests (user_id, store_name, store_normalized)
    VALUES (?, ?, ?)
  `);

  const bulkSyncTx = db.transaction((users, keywords, interests) => {
    clearAllInterestsStmt.run();
    clearAllKeywordsStmt.run();
    
    for (const u of users) {
      insertUserRawStmt.run(u.chat_id, u.name, u.is_active, u.alert_mode || 'full', u.created_at);
    }
    for (const k of keywords) {
      insertKeywordRawStmt.run(k.user_id, k.term, k.term_normalized, k.max_price_cents);
    }
    for (const i of interests) {
      insertInterestRawStmt.run(i.user_id, i.store_name, i.store_normalized);
    }
  });
  
  const syncUserTx = db.transaction((user, keywords, interests) => {
    insertUserRawStmt.run(user.chat_id, user.name, user.is_active, user.alert_mode || 'full', user.created_at);
    clearUserInterestsStmt.run(user.chat_id);
    clearUserKeywordsStmt.run(user.chat_id);
    
    for (const k of keywords) {
      insertKeywordRawStmt.run(k.user_id, k.term, k.term_normalized, k.max_price_cents);
    }
    for (const i of interests) {
      insertInterestRawStmt.run(i.user_id, i.store_name, i.store_normalized);
    }
  });

  const repo = {
    countUsers() { return countUsersStmt.get().count; },
    getUserRaw(chatId) { return getUserRawStmt.get(chatId) || null; },
    listKeywordsRaw(chatId) { return listKeywordsRawStmt.all(chatId); },
    listCouponInterestsRaw(chatId) { return listCouponInterestsRawStmt.all(chatId); },
    bulkSyncFromCloud(users, keywords, interests) { bulkSyncTx(users, keywords, interests); },
    syncUserFromCloud(user, keywords, interests) { syncUserTx(user, keywords, interests); },
    upsertUser(chatId, name) {
      const existing = findUserByChatIdStmt.get(chatId);
      upsertUserStmt.run(chatId, name || null);
      triggerDebouncedSync(chatId, repo);
      return { isNew: !existing };
    },
    getUserAlertMode(chatId) {
      const row = getUserAlertModeStmt.get(chatId);
      return normalizeAlertMode(row?.alert_mode);
    },
    setUserAlertMode(chatId, mode) {
      const normalizedMode = normalizeAlertMode(mode);
      const result = updateUserAlertModeStmt.run(normalizedMode, chatId);
      if (result.changes > 0) triggerDebouncedSync(chatId, repo);
      return {
        updated: result.changes > 0,
        mode: normalizedMode,
      };
    },
    addKeyword(chatId, term, maxPriceCents = null) {
      const cleanTerm = String(term || "").trim();
      const normalized = normalizeText(cleanTerm);
      if (!normalized) {
        return { status: "invalid" };
      }

      const normalizedMaxPrice = Number.isFinite(maxPriceCents)
        ? Math.max(1, Math.floor(maxPriceCents))
        : null;

      const existing = findKeywordByUserAndNormalizedStmt.get(chatId, normalized);
      if (!existing) {
        insertKeywordStmt.run(chatId, cleanTerm, normalized, normalizedMaxPrice);
        triggerDebouncedSync(chatId, repo);
        return { status: "added" };
      }

      const existingPrice = Number.isFinite(existing.max_price_cents)
        ? Number(existing.max_price_cents)
        : null;

      if (existing.term === cleanTerm && existingPrice === normalizedMaxPrice) {
        return { status: "duplicate" };
      }

      updateKeywordStmt.run(cleanTerm, normalizedMaxPrice, existing.id);
      triggerDebouncedSync(chatId, repo);
      return { status: "updated" };
    },
    removeKeyword(chatId, term) {
      const result = removeKeywordStmt.run(chatId, normalizeText(term));
      if (result.changes > 0) triggerDebouncedSync(chatId, repo);
      return result.changes > 0;
    },
    removeAllKeywords(chatId) {
      const result = removeAllKeywordsStmt.run(chatId);
      if (result.changes > 0) triggerDebouncedSync(chatId, repo);
      return result.changes;
    },
    listKeywords(chatId) {
      return listKeywordsStmt.all(chatId);
    },
    listAllKeywords() {
      return listAllKeywordsStmt.all();
    },
    markOfferAsProcessed(hashId) {
      if (!hashId || typeof hashId !== "string") return false;
      const cleanHash = sanitizeSqliteString(hashId).trim();
      if (!cleanHash) return false;
      try {
        const result = insertProcessedOfferStmt.run(cleanHash);
        return result.changes > 0;
      } catch (err) {
        if (err.code === "SQLITE_CONSTRAINT_PRIMARYKEY" || err.message?.includes("UNIQUE")) {
          return false;
        }
        console.error("[SQLite Repo] Erro ao marcar oferta como processada:", {
          message: err.message,
          stack: err.stack,
          code: err.code,
          hashId: cleanHash,
        });
        return false;
      }
    },
    cleanupProcessedOffers(maxAgeDays = 7) {
      const safeDays = Number.isFinite(maxAgeDays) ? Math.max(1, Math.floor(maxAgeDays)) : 7;
      const result = cleanupProcessedOffersStmt.run(safeDays);
      return result.changes;
    },
    addGroupSuggestion({ userId, userName, groupLink, inviteCode, groupName }) {
      const result = addGroupSuggestionStmt.run(
        userId,
        userName || null,
        groupLink,
        inviteCode,
        groupName || null
      );
      return Number(result.lastInsertRowid);
    },
    findGroupSuggestionByInviteCode(inviteCode) {
      return findGroupSuggestionByInviteCodeStmt.get(inviteCode) || null;
    },
    addGeneralSuggestion({ userId, userName, suggestionText, suggestionType = 'general' }) {
      const result = addGeneralSuggestionStmt.run(
        userId,
        userName || null,
        suggestionText,
        suggestionType
      );
      return Number(result.lastInsertRowid);
    },
    listPendingGroupSuggestions(limit = 20) {
      return listPendingGroupSuggestionsStmt.all(limit);
    },
    listPendingGeneralSuggestions(limit = 20) {
      return listPendingGeneralSuggestionsStmt.all(limit);
    },
    markPendingGroupSuggestionsAsRead(limit = 20) {
      return markPendingGroupSuggestionsAsReadTx(limit);
    },
    markPendingGeneralSuggestionsAsRead(limit = 20) {
      return markPendingGeneralSuggestionsAsReadTx(limit);
    },
    getGroupSuggestionById(id) {
      return getGroupSuggestionByIdStmt.get(id) || null;
    },
    getGeneralSuggestionById(id) {
      return getGeneralSuggestionByIdStmt.get(id) || null;
    },
    updateGroupSuggestionStatus(id, status) {
      const result = updateGroupSuggestionStatusStmt.run(status, id);
      return result.changes > 0;
    },
    updateGeneralSuggestionStatus(id, status) {
      const result = updateGeneralSuggestionStatusStmt.run(status, id);
      return result.changes > 0;
    },
    normalizeStoredKeywords() {
      return normalizeStoredKeywordsTx();
    },
    upsertCoupon(payload) {
      if (!payload || typeof payload !== "object") {
        return { isNewGroup: false, isNewGlobal: false, skipped: true, reason: "invalid_payload" };
      }

      const { code, groupId, groupName, messageText, isExhausted, storeName } = payload;
      const cleanCode = sanitizeSqliteString(code).trim();
      if (!cleanCode) {
        return { isNewGroup: false, isNewGlobal: false, skipped: true, reason: "empty_code" };
      }

      const normalized = normalizeText(cleanCode);
      if (!normalized) {
        return { isNewGroup: false, isNewGlobal: false, skipped: true, reason: "empty_normalized_code" };
      }

      const cleanGroupId = sanitizeSqliteString(groupId).trim();
      if (!cleanGroupId) {
        return { isNewGroup: false, isNewGlobal: false, skipped: true, reason: "empty_group_id" };
      }

      const cleanGroupName = groupName ? sanitizeSqliteString(groupName).trim() : null;
      const cleanMessageText = messageText ? sanitizeSqliteString(messageText).substring(0, 500) : null;
      const cleanStoreName = storeName ? sanitizeSqliteString(storeName).trim() || "Desconhecido" : "Desconhecido";

      try {
        const existing = findCouponByKeyStmt.get(normalized, cleanGroupId);
        const existingGlobal = findCouponByCodeStmt.get(normalized);
        upsertCouponStmt.run(
          cleanCode,
          normalized,
          cleanGroupId,
          cleanGroupName,
          cleanMessageText,
          isExhausted ? 1 : 0,
          cleanStoreName
        );
        return {
          isNewGroup: !existing,
          isNewGlobal: !existingGlobal,
        };
      } catch (err) {
        console.error("[SQLite Repo] Erro ao persistir cupom:", {
          message: err.message,
          stack: err.stack,
          code: err.code,
          couponCode: cleanCode,
          groupId: cleanGroupId,
        });
        return {
          isNewGroup: false,
          isNewGlobal: false,
          skipped: true,
          error: err.message,
        };
      }
    },
    listRecentCoupons(limit = 10) {
      return listRecentCouponsStmt.all(limit);
    },
    searchCouponsByStore(storeName) {
      const pattern = `%${storeName}%`;
      return searchCouponsByStoreStmt.all(pattern, pattern);
    },
    addCouponInterest(chatId, storeName) {
      const normalized = normalizeText(storeName);
      const result = addCouponInterestStmt.run(chatId, storeName.trim(), normalized);
      if (result.changes > 0) triggerDebouncedSync(chatId, repo);
      return result.changes > 0;
    },
    removeCouponInterest(chatId, storeName) {
      const result = removeCouponInterestStmt.run(chatId, normalizeText(storeName));
      if (result.changes > 0) triggerDebouncedSync(chatId, repo);
      return result.changes > 0;
    },
    listCouponInterests(chatId) {
      return listCouponInterestsStmt.all(chatId);
    },
    listAllCouponInterests() {
      return listAllCouponInterestsStmt.all();
    },
    incrementCouponStoreMetric(storeName, eventType, amount = 1) {
      try {
        incrementCouponStoreMetricTx(storeName, eventType, amount);
      } catch (err) {
        console.error("[SQLite Repo] Erro em transação de métricas de cupom (rollback):", {
          message: err.message,
          stack: err.stack,
          code: err.code,
          storeName,
          eventType,
        });
      }
    },
    listCouponStoreMetrics(limit = 10) {
      return listCouponStoreMetricsStmt.all(limit);
    },
  };

  return repo;
}
