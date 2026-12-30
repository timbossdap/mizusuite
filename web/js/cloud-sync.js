// ============================================================
// CLOUD ITEMS — local-first sync for documents, calendar, mail and settings
// ============================================================
// Tasks live in their own table. Everything else that used to exist only in
// localStorage is stored here as rows in public.cloud_items keyed by
// (user_id, collection, item_id). That covers Word documents/preferences,
// custom calendar events/notes/birthdays/feeds, local mail, projects, labels
// and UI preferences.
//
// Writes still land in localStorage immediately. Each changed item is queued
// in a per-user outbox and upserted when online, so offline edits keep working
// and survive a reload. Deletes are kept as tombstones so another device does
// not resurrect them.
const CloudSync = (function () {
  const OUTBOX_PREFIX = "cloud_sync_outbox_v1:";
  const INDEX_PREFIX = "cloud_sync_index_v1:";
  const ERROR_PREFIX = "cloud_sync_last_error_v1:";
  const TABLE_MIGRATION = "supabase/migration_v8_cloud_items.sql";
  const FLUSH_DEBOUNCE_MS = 700;
  const RETRY_MIN_MS = 5000;
  const RETRY_MAX_MS = 60000;
  const AUTO_REFRESH_GAP_MS = 10000;
  const BATCH_MAX_ROWS = 40;
  const BATCH_MAX_BYTES = 1500000;

  const adapters = Object.create(null);
  let activeUser = "";
  let suppressDepth = 0;
  let flushTimer = null;
  let retryTimer = null;
  let retryAttempt = 0;
  let syncPromise = null;
  let flushPromise = null;
  let lastRefreshAt = 0;
  let lastToastAt = 0;
  let lastToastMessage = "";
  let lifecycleBound = false;
  let stampSeq = 0;

  function currentUserId() {
    if (typeof currentUser !== "undefined" && currentUser && currentUser.id) {
      return String(currentUser.id);
    }
    return "";
  }

  function activeId() {
    return currentUserId() || activeUser;
  }

  function storageGet(key) {
    try {
      return localStorage.getItem(key);
    } catch (_) {
      return null;
    }
  }

  function storageSet(key, value) {
    try {
      localStorage.setItem(key, value);
      return true;
    } catch (_) {
      return false;
    }
  }

  function storageRemove(key) {
    try {
      localStorage.removeItem(key);
    } catch (_) {}
  }

  function parseJson(raw, fallback) {
    if (raw === null || raw === undefined) return fallback;
    try {
      const value = JSON.parse(raw);
      return value === null || value === undefined ? fallback : value;
    } catch (_) {
      return fallback;
    }
  }

  function readStoreJson(key, fallback) {
    return parseJson(storageGet(key), fallback);
  }

  function writeStoreJson(key, value) {
    return storageSet(key, JSON.stringify(value));
  }

  function userKey(prefix, uid) {
    return prefix + (uid || activeId() || "guest");
  }

  function getIndex(uid) {
    const value = readStoreJson(userKey(INDEX_PREFIX, uid), {});
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  }

  function saveIndex(index, uid) {
    writeStoreJson(userKey(INDEX_PREFIX, uid), index || {});
  }

  function getOutbox(uid) {
    const value = readStoreJson(userKey(OUTBOX_PREFIX, uid), {});
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  }

  function saveOutbox(outbox, uid) {
    writeStoreJson(userKey(OUTBOX_PREFIX, uid), outbox || {});
  }

  function outboxKey(collection, id) {
    return collection + "\u001f" + id;
  }

  function hashValue(value) {
    let text;
    try {
      text = JSON.stringify(value);
    } catch (_) {
      text = String(value);
    }
    if (text === undefined) text = "undefined";
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i += 1) {
      hash ^= text.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
    return text.length + ":" + (hash >>> 0).toString(36);
  }

  function timestampOf(value, fallback) {
    let time = 0;
    if (typeof value === "number" && Number.isFinite(value)) time = value;
    else if (value) {
      const parsed = Date.parse(value);
      if (Number.isFinite(parsed)) time = parsed;
    }
    if (time > 0 && time < 1e12) time *= 1000;
    if (time > 0) return time;
    return fallback || 0;
  }

  function itemTime(item) {
    if (!item) return 0;
    const direct = timestampOf(item.updatedAt);
    if (direct) return direct;
    const value = item.value;
    if (value && typeof value === "object") {
      const nested = timestampOf(value.updatedAt) || timestampOf(value.updated_at) || timestampOf(value.created_at);
      if (nested) return nested;
    }
    return 0;
  }

  function safeCall(fn, fallback) {
    try {
      return typeof fn === "function" ? fn() : fallback;
    } catch (_) {
      return fallback;
    }
  }

  function adapterList(name) {
    const adapter = adapters[name];
    if (!adapter || typeof adapter.list !== "function") return [];
    const list = safeCall(() => adapter.list(), []);
    if (!Array.isArray(list)) return [];
    return list
      .filter((entry) => entry && entry.id !== undefined && entry.id !== null && String(entry.id))
      .map((entry) => ({
        id: String(entry.id),
        value: entry.value,
        updatedAt: Number(entry.updatedAt) || 0,
      }));
  }

  function absorbCollection(name, uid) {
    const index = getIndex(uid || activeId());
    const map = {};
    adapterList(name).forEach((entry) => {
      map[entry.id] = hashValue(entry.value);
    });
    index[name] = map;
    saveIndex(index, uid || activeId());
  }

  function enqueue(entries, uid) {
    if (!entries || !entries.length) return false;
    const id = uid || activeId();
    if (!id) return false;
    const outbox = getOutbox(id);
    entries.forEach((entry) => {
      const key = outboxKey(entry.collection, entry.id);
      const existing = outbox[key];
      const now = Date.now();
      outbox[key] = {
        collection: entry.collection,
        id: String(entry.id),
        value: entry.deleted ? null : entry.value,
        updatedAt: entry.updatedAt || now,
        deleted: !!entry.deleted,
        queuedAt: now,
        stamp: existing && existing.stamp ? existing.stamp : now + "-" + (++stampSeq) + "-" + Math.random().toString(36).slice(2, 7),
      };
      // If the value/change is a new operation, give it a fresh stamp so an
      // in-flight flush cannot delete a newer edit when it finishes.
      if (!existing || existing.deleted !== outbox[key].deleted
        || existing.updatedAt !== outbox[key].updatedAt
        || hashValue(existing.value) !== hashValue(outbox[key].value)) {
        outbox[key].stamp = now + "-" + (++stampSeq) + "-" + Math.random().toString(36).slice(2, 7);
      }
    });
    saveOutbox(outbox, id);
    return true;
  }

  function updateChip() {
    if (typeof updateSyncChip === "function") {
      try { updateSyncChip(); } catch (_) {}
    }
  }

  function networkOnline() {
    return typeof navigator === "undefined" || navigator.onLine !== false;
  }

  function unrefTimer(timer) {
    if (timer && typeof timer.unref === "function") {
      try { timer.unref(); } catch (_) {}
    }
  }

  function scheduleFlush(delay) {
    if (typeof setTimeout !== "function") return;
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flush().catch(() => {});
    }, typeof delay === "number" ? delay : FLUSH_DEBOUNCE_MS);
    unrefTimer(flushTimer);
  }

  function clearRetry() {
    if (retryTimer && typeof clearTimeout === "function") clearTimeout(retryTimer);
    retryTimer = null;
  }

  function scheduleRetry() {
    if (typeof setTimeout !== "function" || retryTimer) return;
    retryAttempt = Math.min(retryAttempt + 1, 5);
    const delay = Math.min(RETRY_MIN_MS * Math.pow(2, retryAttempt - 1), RETRY_MAX_MS);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (!activeId()) return;
      if (pendingCount() > 0) flush().catch(() => {});
      syncNow().catch(() => {});
    }, delay);
    unrefTimer(retryTimer);
  }

  function errorRecordKey(uid) {
    return userKey(ERROR_PREFIX, uid);
  }

  function cloudTableMissing(error) {
    if (!error) return false;
    const code = String(error.code || "");
    const message = String(error.message || error || "");
    return code === "42P01"
      || code === "PGRST205"
      || /cloud_items/i.test(message) && /does not exist|could not find|not find|schema cache/i.test(message)
      || /relation\s+"?.*cloud_items.*"?\s+does not exist/i.test(message);
  }

  function recordError(error, operation) {
    const uid = activeId();
    if (!uid) return;
    const missing = cloudTableMissing(error);
    const record = {
      at: Date.now(),
      op: operation || "sync",
      message: String((error && error.message) || error || "Cloud sync failed").slice(0, 300),
      code: error && error.code ? String(error.code) : "",
      missingTable: missing,
    };
    writeStoreJson(errorRecordKey(uid), record);
    const now = Date.now();
    const message = missing
      ? "Cloud sync for documents and settings needs " + TABLE_MIGRATION + " run in the Supabase SQL editor"
      : (/auth|jwt|session|token/i.test(record.code + " " + record.message)
        ? "Session expired — sign in again to sync documents and settings"
        : "Cloud sync for documents and settings failed — changes are saved on this device");
    if (typeof showSyncToast === "function" && (message !== lastToastMessage || now - lastToastAt > 60000)) {
      lastToastMessage = message;
      lastToastAt = now;
      try {
        const authIssue = typeof isAuthError === "function" && isAuthError(error);
        showSyncToast(message, authIssue ? "error" : "warning");
      } catch (_) {}
    }
  }

  function clearError(uid) {
    const id = uid || activeId();
    if (id) storageRemove(errorRecordKey(id));
  }

  function lastError() {
    const uid = activeId();
    if (!uid) return null;
    const record = readStoreJson(errorRecordKey(uid), null);
    return record && typeof record === "object" ? record : null;
  }

  function missingTable() {
    const record = lastError();
    return !!(record && record.missingTable);
  }

  function runCloudQuery(query, ms) {
    if (typeof runQuery === "function") return runQuery(query, ms || 12000);
    return Promise.resolve(query);
  }

  async function withAuthRetry(operation) {
    let result;
    try {
      result = await operation();
    } catch (error) {
      result = { error };
    }
    if (result && result.error && typeof isAuthError === "function" && isAuthError(result.error)
      && typeof refreshAuthSession === "function") {
      const refreshed = await refreshAuthSession();
      if (refreshed) {
        try {
          const retry = await operation();
          if (retry) result = retry;
        } catch (error) {
          result = { error };
        }
      }
    }
    return result || { data: null, error: new Error("Cloud sync request failed") };
  }

  async function fetchRemoteRows(uid) {
    if (typeof sb === "undefined" || !sb || typeof sb.from !== "function") {
      return { data: null, error: new Error("Supabase is not ready") };
    }
    const operation = () => runCloudQuery(
      sb.from("cloud_items")
        .select("collection,item_id,payload,updated_at,deleted")
        .eq("user_id", uid),
      15000
    );
    return withAuthRetry(operation);
  }

  async function upsertRows(rows) {
    if (typeof sb === "undefined" || !sb || typeof sb.from !== "function") {
      return { data: null, error: new Error("Supabase is not ready") };
    }
    const operation = () => runCloudQuery(
      sb.from("cloud_items").upsert(rows, { onConflict: "user_id,collection,item_id" }),
      20000
    );
    return withAuthRetry(operation);
  }

  function queueLocalItem(collection, item, uid) {
    return enqueue([{
      collection,
      id: item.id,
      value: item.value,
      updatedAt: item.updatedAt || itemTime(item) || Date.now(),
      deleted: false,
    }], uid);
  }

  async function refreshInternal() {
    const uid = activeId();
    if (!uid) return { ok: false, skipped: true };
    const result = await fetchRemoteRows(uid);
    if (result.error) throw result.error;
    const rows = Array.isArray(result.data) ? result.data : [];
    const byCollection = Object.create(null);
    rows.forEach((row) => {
      if (!row || !row.collection) return;
      const name = String(row.collection);
      if (!byCollection[name]) byCollection[name] = [];
      byCollection[name].push(row);
    });

    const names = Object.keys(adapters);
    let queuedAny = false;
    for (const name of names) {
      const adapter = adapters[name];
      if (!adapter || typeof adapter.list !== "function" || typeof adapter.apply !== "function") continue;
      const localList = adapterList(name);
      const localMap = new Map(localList.map((item) => [item.id, item]));
      const remoteRows = byCollection[name] || [];
      const remoteMap = new Map(remoteRows.map((row) => [String(row.item_id), row]));
      const outbox = getOutbox(uid);
      const pendingIds = new Set();
      Object.keys(outbox).forEach((key) => {
        const entry = outbox[key];
        if (entry && entry.collection === name) pendingIds.add(String(entry.id));
      });
      const changes = [];
      const localPushes = [];

      remoteRows.forEach((row) => {
        const id = String(row.item_id);
        if (pendingIds.has(id)) return;
        const local = localMap.get(id);
        const remoteTime = timestampOf(row.updated_at);
        if (row.deleted) {
          if (!local) return;
          const localTime = itemTime(local);
          if (localTime && localTime > remoteTime + 2000) localPushes.push(local);
          else changes.push({ id, deleted: true, value: null, updatedAt: remoteTime });
          return;
        }
        if (!local) {
          changes.push({ id, deleted: false, value: row.payload, updatedAt: remoteTime });
          return;
        }
        const remoteValue = row.payload === undefined ? null : row.payload;
        if (hashValue(local.value) === hashValue(remoteValue)) return;
        const localTime = itemTime(local);
        if (localTime && localTime > remoteTime + 2000) localPushes.push(local);
        else changes.push({ id, deleted: false, value: remoteValue, updatedAt: remoteTime });
      });

      if (changes.length) {
        suppressDepth += 1;
        try {
          adapter.apply(changes);
        } finally {
          suppressDepth -= 1;
        }
      }

      const afterList = adapterList(name);
      const afterMap = new Map(afterList.map((item) => [item.id, item]));
      localPushes.forEach((item) => {
        if (afterMap.has(item.id)) queueLocalItem(name, item, uid);
      });
      afterList.forEach((item) => {
        if (pendingIds.has(item.id)) return;
        if (!remoteMap.has(item.id)) queueLocalItem(name, item, uid);
      });

      absorbCollection(name, uid);
      if (changes.length || localPushes.length) queuedAny = true;
    }

    // If a local item was uploaded straight from a collection that does not
    // have remote rows yet, mark its local fingerprint too (absorb did).
    if (queuedAny) updateChip();
    return { ok: true };
  }

  function chunkRows(uid, entries) {
    const chunks = [];
    let current = [];
    let bytes = 0;
    entries.forEach((entry) => {
      const row = {
        user_id: uid,
        collection: entry.collection,
        item_id: String(entry.id),
        payload: entry.deleted ? null : entry.value,
        updated_at: new Date(entry.updatedAt || entry.queuedAt || Date.now()).toISOString(),
        deleted: !!entry.deleted,
      };
      let size = 120;
      try { size += JSON.stringify(row.payload || "").length; } catch (_) { size += 1000; }
      if (current.length && (current.length >= BATCH_MAX_ROWS || bytes + size > BATCH_MAX_BYTES)) {
        chunks.push(current);
        current = [];
        bytes = 0;
      }
      current.push({ key: outboxKey(entry.collection, entry.id), stamp: entry.stamp, row });
      bytes += size;
    });
    if (current.length) chunks.push(current);
    return chunks;
  }

  async function flushInternal() {
    const uid = activeId();
    if (!uid) return { ok: false, skipped: true };
    if (!networkOnline()) {
      updateChip();
      return { ok: false, offline: true };
    }
    if (flushPromise) return flushPromise;
    flushPromise = (async () => {
      const outbox = getOutbox(uid);
      const entries = Object.keys(outbox).map((key) => outbox[key]).filter(Boolean);
      if (!entries.length) {
        updateChip();
        return { ok: true, count: 0 };
      }
      const chunks = chunkRows(uid, entries);
      let count = 0;
      for (const chunk of chunks) {
        const result = await upsertRows(chunk.map((entry) => entry.row));
        if (result.error) {
          recordError(result.error, "save");
          scheduleRetry();
          updateChip();
          return { ok: false, error: result.error };
        }
        const latest = getOutbox(uid);
        chunk.forEach((entry) => {
          const current = latest[entry.key];
          if (!current) return;
          if (entry.stamp && current.stamp && current.stamp !== entry.stamp) return;
          delete latest[entry.key];
          count += 1;
        });
        saveOutbox(latest, uid);
      }
      retryAttempt = 0;
      clearRetry();
      if (pendingCount() === 0) clearError(uid);
      updateChip();
      return { ok: true, count };
    })().catch((error) => {
      recordError(error, "save");
      scheduleRetry();
      updateChip();
      return { ok: false, error };
    }).finally(() => {
      flushPromise = null;
    });
    return flushPromise;
  }

  function syncNow() {
    const uid = activeId();
    if (!uid) return Promise.resolve({ ok: false, skipped: true });
    if (!networkOnline()) {
      updateChip();
      return Promise.resolve({ ok: false, offline: true });
    }
    if (syncPromise) return syncPromise;
    syncPromise = (async () => {
      let refreshed = false;
      try {
        await refreshInternal();
        refreshed = true;
        clearError(uid);
      } catch (error) {
        recordError(error, "load");
      }
      const flushed = await flushInternal();
      lastRefreshAt = Date.now();
      if (refreshed && (!flushed || flushed.ok !== false)) clearError(uid);
      updateChip();
      return { ok: refreshed && (!flushed || flushed.ok !== false), refreshed, flushed };
    })().finally(() => {
      syncPromise = null;
    });
    return syncPromise;
  }

  function maybeAutoRefresh() {
    if (!activeId() || !networkOnline()) return;
    if (typeof document !== "undefined" && document.visibilityState && document.visibilityState !== "visible") return;
    if (syncPromise || flushPromise) return;
    if (Date.now() - lastRefreshAt < AUTO_REFRESH_GAP_MS) return;
    syncNow().catch(() => {});
  }

  function bindLifecycle() {
    if (lifecycleBound) return;
    lifecycleBound = true;
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener("online", () => {
        retryAttempt = 0;
        clearRetry();
        if (activeId()) syncNow().catch(() => {});
      });
      window.addEventListener("focus", maybeAutoRefresh);
    }
    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") maybeAutoRefresh();
      });
    }
    if (typeof setInterval === "function") {
      const timer = setInterval(() => {
        if (typeof document === "undefined" || !document.visibilityState || document.visibilityState === "visible") {
          maybeAutoRefresh();
        }
      }, 60000);
      unrefTimer(timer);
    }
  }

  function register(collection, adapter) {
    if (!collection || !adapter) return;
    adapters[String(collection)] = adapter;
  }

  function start(uid) {
    const id = String(uid || currentUserId() || "");
    if (!id) return Promise.resolve({ ok: false, skipped: true });
    bindLifecycle();
    if (activeUser === id) {
      if (pendingCount() > 0) return flush();
      if (Date.now() - lastRefreshAt > 30000) return syncNow();
      return Promise.resolve({ ok: true, skipped: true });
    }
    activeUser = id;
    retryAttempt = 0;
    lastRefreshAt = 0;
    clearRetry();
    if (flushTimer && typeof clearTimeout === "function") clearTimeout(flushTimer);
    flushTimer = null;
    updateChip();
    return syncNow();
  }

  function stop() {
    activeUser = "";
    if (flushTimer && typeof clearTimeout === "function") clearTimeout(flushTimer);
    if (retryTimer && typeof clearTimeout === "function") clearTimeout(retryTimer);
    flushTimer = null;
    retryTimer = null;
    retryAttempt = 0;
  }

  function put(collection, id, value, updatedAt) {
    if (!currentUserId() || suppressDepth > 0) return false;
    const itemId = String(id === undefined || id === null ? "default" : id);
    const uid = activeId();
    if (!uid) return false;
    const index = getIndex(uid);
    if (!index[collection] || typeof index[collection] !== "object") index[collection] = {};
    index[collection][itemId] = hashValue(value);
    saveIndex(index, uid);
    const valueTime = value && typeof value === "object"
      ? (timestampOf(value.updatedAt) || timestampOf(value.updated_at) || timestampOf(value.created_at))
      : 0;
    enqueue([{
      collection,
      id: itemId,
      value,
      updatedAt: updatedAt || valueTime || Date.now(),
      deleted: false,
    }], uid);
    updateChip();
    scheduleFlush();
    return true;
  }

  function remove(collection, id) {
    if (!currentUserId() || suppressDepth > 0) return false;
    const itemId = String(id === undefined || id === null ? "default" : id);
    const uid = activeId();
    if (!uid) return false;
    const index = getIndex(uid);
    if (index[collection] && typeof index[collection] === "object") {
      delete index[collection][itemId];
      saveIndex(index, uid);
    }
    enqueue([{
      collection,
      id: itemId,
      value: null,
      updatedAt: Date.now(),
      deleted: true,
    }], uid);
    updateChip();
    scheduleFlush();
    return true;
  }

  /**
   * Diff an array/tuple list against the last known local fingerprints and
   * queue only what changed. Callers pass raw values and optional accessors.
   */
  function syncCollection(collection, items, options) {
    if (!currentUserId() || suppressDepth > 0) return 0;
    const uid = activeId();
    if (!uid) return 0;
    const opts = options || {};
    const list = Array.isArray(items) ? items : [];
    const idOf = typeof opts.id === "function"
      ? opts.id
      : (item) => (item && item.id !== undefined && item.id !== null ? item.id : "");
    const valueOf = typeof opts.value === "function" ? opts.value : (item) => item;
    const updatedAtOf = typeof opts.updatedAt === "function" ? opts.updatedAt : null;
    const index = getIndex(uid);
    const previous = index[collection] && typeof index[collection] === "object" ? index[collection] : null;
    const next = {};
    const changes = [];
    let changed = 0;

    list.forEach((item) => {
      const rawId = idOf(item);
      if (rawId === undefined || rawId === null || rawId === "") return;
      const id = String(rawId);
      const value = valueOf(item);
      const hash = hashValue(value);
      if (next[id] !== undefined) return;
      next[id] = hash;
      if (previous && previous[id] === hash) return;
      let updatedAt = updatedAtOf ? updatedAtOf(item) : (item && (item.updatedAt || item.updated_at));
      updatedAt = timestampOf(updatedAt);
      if (!updatedAt) updatedAt = Date.now();
      changes.push({
        collection,
        id,
        value,
        updatedAt,
        deleted: false,
      });
    });

    if (previous) {
      Object.keys(previous).forEach((id) => {
        if (next[id] === undefined) {
          changes.push({
            collection,
            id,
            value: null,
            updatedAt: Date.now(),
            deleted: true,
          });
        }
      });
    }

    index[collection] = next;
    saveIndex(index, uid);
    if (changes.length) {
      changed = changes.length;
      enqueue(changes, uid);
      updateChip();
      scheduleFlush();
    }
    return changed;
  }

  function flush() {
    if (!activeId()) return Promise.resolve({ ok: false, skipped: true });
    if (!networkOnline()) {
      updateChip();
      return Promise.resolve({ ok: false, offline: true });
    }
    if (syncPromise) return syncPromise;
    return flushInternal();
  }

  function refresh() {
    return syncNow();
  }

  function pendingCount() {
    const uid = activeId();
    if (!uid) return 0;
    return Object.keys(getOutbox(uid)).length;
  }

  function pendingChanges() {
    const uid = activeId();
    if (!uid) return [];
    const outbox = getOutbox(uid);
    return Object.keys(outbox).map((key) => outbox[key]).filter(Boolean);
  }

  function exportLocal() {
    const snapshot = {};
    Object.keys(adapters).forEach((name) => {
      const list = adapterList(name);
      if (!list.length) return;
      snapshot[name] = {};
      list.forEach((entry) => {
        snapshot[name][entry.id] = entry.value;
      });
    });
    return snapshot;
  }

  function refreshUi() {
    if (typeof updateSyncChip === "function") {
      try { updateSyncChip(); } catch (_) {}
    }
  }

  window.CloudSync = {
    register,
    start,
    stop,
    put,
    remove,
    syncCollection,
    flush,
    refresh,
    syncNow,
    pendingCount,
    pendingChanges,
    lastError,
    missingTable,
    exportLocal,
    refreshUi,
    _adapters: adapters,
  };

  // ==========================================================
  // Built-in adapters
  // ==========================================================

  function readWordDocsRaw() {
    const value = readStoreJson("tasks_word_docs", []);
    return Array.isArray(value) ? value.filter((doc) => doc && typeof doc === "object" && doc.id) : [];
  }

  function renderWordIfOpen() {
    if (typeof wordState === "undefined" || !wordState || !wordState.open) return;
    if (typeof wordRenderDocList === "function") {
      try { wordRenderDocList(); } catch (_) {}
    }
    if (typeof wordUpdateDocChrome === "function") {
      try { wordUpdateDocChrome(); } catch (_) {}
    }
  }

  register("word_docs", {
    list() {
      return readWordDocsRaw().map((doc) => ({
        id: String(doc.id),
        value: doc,
        updatedAt: Number(doc.updatedAt) || timestampOf(doc.created_at) || 0,
      }));
    },
    apply(changes) {
      const docs = readWordDocsRaw();
      const map = new Map(docs.map((doc) => [String(doc.id), doc]));
      changes.forEach((change) => {
        const id = String(change.id);
        if (change.deleted) {
          map.delete(id);
        } else if (change.value && typeof change.value === "object" && change.value.id) {
          map.set(id, change.value);
        }
      });
      let next = [...map.values()];
      if (!next.length && typeof wordBlankDoc === "function") {
        next = [wordBlankDoc()];
      }
      writeStoreJson("tasks_word_docs", next);
      if (typeof wordState !== "undefined" && wordState) {
        const activeId = wordState.doc ? String(wordState.doc.id) : "";
        const activeNext = activeId ? next.find((doc) => String(doc.id) === activeId) : null;
        wordState.docs = next;
        if (!wordState.open) {
          if (wordState.doc) wordState.doc = activeNext || next[0] || null;
          return;
        }
        if (activeNext) {
          const changedActive = hashValue(wordState.doc.html || "") !== hashValue(activeNext.html || "")
            || wordState.doc.title !== activeNext.title;
          wordState.doc = activeNext;
          if (changedActive && typeof wordOpenDoc === "function") {
            try { wordOpenDoc(activeNext.id); } catch (_) {}
          }
        } else if (next.length && typeof wordOpenDoc === "function") {
          wordState.doc = null;
          try { wordOpenDoc(next[0].id); } catch (_) {}
        } else {
          wordState.doc = null;
        }
        renderWordIfOpen();
      }
    },
  });

  register("word_prefs", {
    list() {
      const raw = storageGet("tasks_word_prefs");
      if (raw === null) return [];
      const value = parseJson(raw, null);
      if (!value || typeof value !== "object") return [];
      return [{ id: "default", value, updatedAt: 0 }];
    },
    apply(changes) {
      const change = changes[0];
      if (!change) return;
      if (change.deleted) storageRemove("tasks_word_prefs");
      else if (change.value && typeof change.value === "object") {
        writeStoreJson("tasks_word_prefs", change.value);
        if (typeof wordState !== "undefined" && wordState) {
          wordState.prefs = change.value;
          if (wordState.open && typeof wordApplyPrefs === "function") {
            try { wordApplyPrefs(); } catch (_) {}
          }
        }
      }
    },
  });

  function calendarScopeKey(prefix, uid) {
    return prefix + "_" + (uid || currentUserId() || "guest");
  }

  function readCalendarEventsRaw() {
    const scoped = storageGet(calendarScopeKey("tasks_calendar_custom_events_v1"));
    const raw = scoped !== null ? scoped : storageGet("tasks_calendar_custom_events_v1");
    const value = parseJson(raw, []);
    return Array.isArray(value) ? value.filter((ev) => ev && ev.id) : [];
  }

  function readCalendarNotesRaw() {
    const value = readStoreJson(calendarScopeKey("tasks_calendar_event_notes_v1"), {});
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  }

  function readCalendarBirthdaysRaw() {
    const value = readStoreJson("tasks_birthdays_v1", []);
    return Array.isArray(value) ? value.filter((entry) => entry && entry.id) : [];
  }

  function refreshCalendarUi() {
    if (typeof currentView !== "undefined" && currentView === "calendar"
      && typeof renderCalendarView === "function") {
      try { renderCalendarView(); } catch (_) {}
    }
  }

  register("calendar_events", {
    list() {
      return readCalendarEventsRaw().map((ev) => ({
        id: String(ev.id),
        value: ev,
        updatedAt: timestampOf(ev.updatedAt) || timestampOf(ev.updated_at) || timestampOf(ev.created_at) || 0,
      }));
    },
    apply(changes) {
      const map = new Map(readCalendarEventsRaw().map((ev) => [String(ev.id), ev]));
      changes.forEach((change) => {
        const id = String(change.id);
        if (change.deleted) map.delete(id);
        else if (change.value && typeof change.value === "object" && change.value.id) map.set(id, change.value);
      });
      const next = [...map.values()];
      writeStoreJson(calendarScopeKey("tasks_calendar_custom_events_v1"), next);
      if (typeof calendarCustomEvents !== "undefined") {
        try { calendarCustomEvents = next; } catch (_) {}
      }
      refreshCalendarUi();
    },
  });

  register("calendar_event_notes", {
    list() {
      const all = readCalendarNotesRaw();
      return Object.keys(all).map((id) => ({
        id: String(id),
        value: all[id],
        updatedAt: 0,
      }));
    },
    apply(changes) {
      const all = readCalendarNotesRaw();
      changes.forEach((change) => {
        const id = String(change.id);
        if (change.deleted) delete all[id];
        else if (change.value && typeof change.value === "object") all[id] = change.value;
      });
      writeStoreJson(calendarScopeKey("tasks_calendar_event_notes_v1"), all);
      refreshCalendarUi();
    },
  });

  register("calendar_birthdays", {
    list() {
      return readCalendarBirthdaysRaw().map((entry) => ({
        id: String(entry.id),
        value: entry,
        updatedAt: 0,
      }));
    },
    apply(changes) {
      const map = new Map(readCalendarBirthdaysRaw().map((entry) => [String(entry.id), entry]));
      changes.forEach((change) => {
        const id = String(change.id);
        if (change.deleted) map.delete(id);
        else if (change.value && typeof change.value === "object") map.set(id, change.value);
      });
      const next = [...map.values()];
      writeStoreJson("tasks_birthdays_v1", next);
      if (typeof calendarBirthdays !== "undefined") {
        try { calendarBirthdays = next; } catch (_) {}
      }
      refreshCalendarUi();
    },
  });

  function registerJsonPref(collection, key, applyExtra) {
    register(collection, {
      list() {
        const raw = storageGet(key);
        if (raw === null) return [];
        const value = parseJson(raw, null);
        if (value === null) return [];
        return [{ id: "default", value, updatedAt: 0 }];
      },
      apply(changes) {
        const change = changes[0];
        if (!change) return;
        if (change.deleted) storageRemove(key);
        else writeStoreJson(key, change.value);
        if (applyExtra) {
          try { applyExtra(change.deleted ? null : change.value); } catch (_) {}
        }
      },
    });
  }

  function registerStringPref(collection, key, applyExtra) {
    register(collection, {
      list() {
        const raw = storageGet(key);
        if (raw === null) return [];
        return [{ id: "default", value: raw, updatedAt: 0 }];
      },
      apply(changes) {
        const change = changes[0];
        if (!change) return;
        if (change.deleted) storageRemove(key);
        else storageSet(key, String(change.value === null || change.value === undefined ? "" : change.value));
        if (applyExtra) {
          try { applyExtra(change.deleted ? null : String(change.value === null || change.value === undefined ? "" : change.value)); } catch (_) {}
        }
      },
    });
  }

  registerJsonPref("calendar_layers", "tasks_calendar_layers_v1", (value) => {
    if (value && typeof value === "object" && typeof calendarLayers !== "undefined") {
      try { calendarLayers = value; } catch (_) {}
    }
    refreshCalendarUi();
  });

  registerStringPref("calendar_mode", "tasks_calendar_mode_v1", (value) => {
    if (value && typeof calendarMode !== "undefined") {
      try { calendarMode = value; } catch (_) {}
    }
    refreshCalendarUi();
  });

  registerJsonPref("calendar_feeds", "tasks_calendar_feeds", () => {
    if (typeof render === "function") {
      try { render(); } catch (_) {}
    }
    refreshCalendarUi();
  });

  registerJsonPref("calendar_outlook_config", "tasks_outlook_config", () => {
    if (typeof CalendarManager !== "undefined" && CalendarManager && typeof CalendarManager.updateOutlookUI === "function") {
      try { CalendarManager.updateOutlookUI(); } catch (_) {}
    }
    if (typeof render === "function") {
      try { render(); } catch (_) {}
    }
  });

  registerStringPref("calendar_timetable", "tasks_timetable_enabled", () => {
    if (typeof render === "function") {
      try { render(); } catch (_) {}
    }
    refreshCalendarUi();
  });

  registerJsonPref("projects", "tasks_custom_projects", (value) => {
    if (typeof customProjects !== "undefined") {
      try { customProjects = Array.isArray(value) ? value : []; } catch (_) {}
    }
    if (typeof render === "function") {
      try { render(); } catch (_) {}
    }
  });

  registerJsonPref("labels", "tasks_custom_labels", (value) => {
    if (typeof customLabels !== "undefined") {
      try { customLabels = Array.isArray(value) ? value : []; } catch (_) {}
    }
    if (typeof render === "function") {
      try { render(); } catch (_) {}
    }
  });

  function isSeedMailId(id) {
    return /^seed-/.test(String(id || ""));
  }

  function readMailStoreRaw(uid, includeSeeds) {
    const value = readStoreJson("tasks_mail_v1_" + (uid || currentUserId() || "local"), null);
    if (!value || !Array.isArray(value.messages)) return [];
    return value.messages.filter((message) => message && message.id
      && (includeSeeds || !isSeedMailId(message.id)));
  }

  register("mail_messages", {
    list() {
      // The built-in sample messages are generated per browser, not user data.
      return readMailStoreRaw(null, false).map((message) => ({
        id: String(message.id),
        value: message,
        updatedAt: timestampOf(message.updatedAt) || 0,
      }));
    },
    apply(changes) {
      const uid = currentUserId();
      const key = "tasks_mail_v1_" + (uid || "local");
      const map = new Map(readMailStoreRaw(uid, true).map((message) => [String(message.id), message]));
      changes.forEach((change) => {
        const id = String(change.id);
        if (change.deleted) map.delete(id);
        else if (change.value && typeof change.value === "object") map.set(id, change.value);
      });
      const next = [...map.values()];
      writeStoreJson(key, { version: 1, messages: next });
      if (typeof mailState !== "undefined" && mailState && mailState.key === key) {
        try {
          mailState.messages = next;
          mailState.loaded = true;
        } catch (_) {}
      }
      if (typeof mailIsOpen === "function" && mailIsOpen() && typeof mailRenderAll === "function") {
        try { mailRenderAll(); } catch (_) {}
      }
      if (typeof mailUpdateRailBadge === "function") {
        try { mailUpdateRailBadge(); } catch (_) {}
      }
    },
  });

  registerStringPref("mail_sort", "tasks_mail_sort_v1_" + (currentUserId() || "local"), () => {
    if (typeof mailRenderToolbar === "function") {
      try { mailRenderToolbar(); } catch (_) {}
    } else if (typeof mailIsOpen === "function" && mailIsOpen() && typeof mailRenderAll === "function") {
      try { mailRenderAll(); } catch (_) {}
    }
  });

  registerStringPref("mail_sidebar_width", "tasks_mail_sidebar_width", (value) => {
    const width = Number(value);
    if (width && typeof mailApplySidebarWidth === "function") {
      try { mailApplySidebarWidth(width); } catch (_) {}
    }
  });

  registerStringPref("notifications_enabled", "tasks_notifications_enabled", (value) => {
    if (typeof setNotificationsEnabled === "function") {
      try { setNotificationsEnabled(value !== "false"); } catch (_) {}
    }
  });

  registerStringPref("default_reminder", "tasks_default_reminder", () => {});

  registerJsonPref("theme", "tasks_theme_prefs", (value) => {
    if (typeof ThemeManager !== "undefined" && ThemeManager && typeof ThemeManager.apply === "function") {
      try { ThemeManager.apply(value || ThemeManager.getPrefs()); } catch (_) {}
    }
  });

  registerStringPref("daily_goal", "tasks_daily_goal", () => {
    if (typeof render === "function") {
      try { render(); } catch (_) {}
    }
  });

  registerStringPref("show_calendar", "tasks_show_calendar", (value) => {
    if (typeof showCalendarEvents !== "undefined") {
      try { showCalendarEvents = value !== "false"; } catch (_) {}
    }
    if (typeof $ === "function") {
      const checkbox = $("displayShowCalendar");
      if (checkbox) checkbox.checked = value !== "false";
    }
    if (typeof render === "function") {
      try { render(); } catch (_) {}
    }
  });

  registerStringPref("show_completed", "tasks_show_completed", (value) => {
    if (typeof showCompletedTasks !== "undefined") {
      try { showCompletedTasks = value === "true"; } catch (_) {}
    }
    if (typeof $ === "function") {
      const checkbox = $("displayShowCompleted");
      if (checkbox) checkbox.checked = value === "true";
    }
    if (typeof render === "function") {
      try { render(); } catch (_) {}
    }
  });

  registerJsonPref("nav_order", "tasks_nav_order", () => {
    if (typeof navApplyOrder === "function") {
      try { navApplyOrder(); } catch (_) {}
    }
  });

  registerJsonPref("rail_order", "mizusuite.railOrder", () => {
    if (typeof window !== "undefined" && window.RailDrag && typeof window.RailDrag.applyOrder === "function") {
      try { window.RailDrag.applyOrder(); } catch (_) {}
    }
  });

  registerStringPref("holiday_region", "calendar_holiday_region", (value) => {
    if (value && typeof window !== "undefined" && window.CalendarHolidays
      && typeof window.CalendarHolidays.setRegion === "function") {
      try { window.CalendarHolidays.setRegion(value); } catch (_) {}
    }
    refreshCalendarUi();
  });

  // The mail sort key includes the signed-in user id. Re-derive it after auth
  // changes so the adapter reads/writes the right account's preference.
  const mailSortAdapter = adapters.mail_sort;
  const mailSortList = mailSortAdapter.list;
  const mailSortApply = mailSortAdapter.apply;
  mailSortAdapter.list = function () {
    const key = "tasks_mail_sort_v1_" + (currentUserId() || "local");
    const raw = storageGet(key);
    if (raw === null) return [];
    return [{ id: "default", value: raw, updatedAt: 0 }];
  };
  mailSortAdapter.apply = function (changes) {
    const key = "tasks_mail_sort_v1_" + (currentUserId() || "local");
    const change = changes[0];
    if (!change) return;
    if (change.deleted) storageRemove(key);
    else storageSet(key, String(change.value === null || change.value === undefined ? "" : change.value));
    if (typeof mailRenderToolbar === "function") {
      try { mailRenderToolbar(); } catch (_) {}
    } else if (typeof mailIsOpen === "function" && mailIsOpen() && typeof mailRenderAll === "function") {
      try { mailRenderAll(); } catch (_) {}
    }
  };
  void mailSortList;
  void mailSortApply;

  return window.CloudSync;
})();
