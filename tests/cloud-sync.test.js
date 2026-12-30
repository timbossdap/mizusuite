// Exercises web/js/cloud-sync.js against an in-memory cloud_items table:
// first-sync seeding, remote merge, conflict timestamps, tombstones, offline
// outbox, and a missing migration error.
const fs = require("fs");
const vm = require("vm");
const path = require("path");

let failures = 0;
function check(name, cond, extra) {
  if (cond) console.log("  ok   " + name);
  else {
    failures += 1;
    console.log("  FAIL " + name + (extra !== undefined ? "  -> " + JSON.stringify(extra) : ""));
  }
}

function rowKey(row) {
  return row.user_id + "|" + row.collection + "|" + row.item_id;
}

function makeServer(initialRows = []) {
  const rows = new Map();
  const calls = { selects: 0, upserts: 0, error: null, lastUpsertOpts: null };
  (initialRows || []).forEach((row) => rows.set(rowKey(row), { ...row }));

  function from(table) {
    if (table !== "cloud_items") throw new Error("unexpected table " + table);
    const state = { op: "", uid: "", payload: null };
    const q = {
      select() {
        state.op = "select";
        calls.selects += 1;
        return q;
      },
      eq(column, value) {
        if (column === "user_id") state.uid = value;
        return q;
      },
      upsert(payload, opts) {
        state.op = "upsert";
        state.payload = payload;
        calls.upserts += 1;
        calls.lastUpsertOpts = opts;
        return q;
      },
      then(resolve, reject) {
        try {
          if (calls.error) {
            return Promise.resolve({ data: null, error: calls.error }).then(resolve, reject);
          }
          if (state.op === "select") {
            const data = [];
            rows.forEach((row) => {
              if (!state.uid || row.user_id === state.uid) data.push({ ...row });
            });
            return Promise.resolve({ data, error: null }).then(resolve, reject);
          }
          if (state.op === "upsert") {
            const payload = Array.isArray(state.payload) ? state.payload : [state.payload];
            payload.forEach((row) => rows.set(rowKey(row), { ...row }));
            return Promise.resolve({ data: payload, error: null }).then(resolve, reject);
          }
          return Promise.resolve({ data: null, error: null }).then(resolve, reject);
        } catch (error) {
          return Promise.reject(error).then(resolve, reject);
        }
      },
    };
    return q;
  }

  return { rows, calls, sb: { from } };
}

function toStored(value) {
  return typeof value === "string" ? value : JSON.stringify(value);
}

function makeEnv(opts = {}) {
  const store = new Map();
  (opts.stored || []).forEach(([key, value]) => store.set(key, toStored(value)));
  const server = opts.server || makeServer(opts.rows || []);
  const toasts = [];
  const env = {
    console,
    Date,
    Math,
    JSON,
    Promise,
    Map,
    Set,
    Array,
    Object,
    setTimeout: () => ({ unref() {} }),
    clearTimeout: () => {},
    setInterval: () => ({ unref() {} }),
    navigator: { onLine: opts.online !== false },
    localStorage: {
      get length() { return store.size; },
      key: (i) => [...store.keys()][i] ?? null,
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    },
    document: {
      visibilityState: "visible",
      addEventListener() {},
    },
    currentUser: { id: opts.userId || "user-1" },
    sb: server.sb,
    showSyncToast: (message, tone) => toasts.push([message, tone]),
    updateSyncChip: () => {},
  };
  env.window = env;
  env.addEventListener = () => {};
  env.globalThis = env;
  const src = fs.readFileSync(path.join(__dirname, "..", "web/js/cloud-sync.js"), "utf8");
  const ctx = vm.createContext(env);
  vm.runInContext(src, ctx, { filename: "cloud-sync.js" });
  return { env, ctx, store, server, toasts };
}

function serverRow(server, collection, id, userId = "user-1") {
  return server.rows.get(userId + "|" + collection + "|" + id) || null;
}

function remoteRow(collection, id, payload, updatedAt, opts = {}) {
  return {
    user_id: opts.userId || "user-1",
    collection,
    item_id: String(id),
    payload,
    updated_at: updatedAt || new Date().toISOString(),
    deleted: !!opts.deleted,
  };
}

(async () => {
  // ---- 1. First sync uploads existing local-only data -------------------
  {
    const now = Date.now();
    const doc = {
      id: "doc-a",
      title: "Local doc",
      html: "<p>Hello</p>",
      createdAt: now - 5000,
      updatedAt: now - 5000,
    };
    const event = {
      id: "ev-a",
      title: "Local event",
      date: "2026-06-01",
      time: "09:00",
      location: "",
      notes: "",
      attachments: [],
      created_at: "2026-05-01T00:00:00.000Z",
      updatedAt: now - 3000,
    };
    const mail = {
      id: "mail-a",
      folder: "inbox",
      fromName: "Ada",
      fromEmail: "ada@example.com",
      to: "me@example.com",
      subject: "Hi",
      body: "<p>Body</p>",
      date: "2026-05-01T00:00:00.000Z",
      read: false,
      starred: false,
      attachments: [],
    };
    const { env, store, server, toasts } = makeEnv({
      stored: [
        ["tasks_word_docs", [doc]],
        ["tasks_word_prefs", { paper: "snow", width: "wide" }],
        ["tasks_calendar_custom_events_v1_user-1", [event]],
        ["tasks_calendar_event_notes_v1_user-1", { "ev-a": { notes: "note", attachments: [] } }],
        ["tasks_birthdays_v1", [{ id: "b-a", name: "Birthday", date: "03-04", priority: 4, tags: "" }]],
        ["tasks_custom_projects", ["School"]],
        ["tasks_custom_labels", ["lab"]],
        ["tasks_mail_v1_user-1", {
          version: 1,
          messages: [
            { ...mail, id: "seed-inbox", subject: "Sample should stay local" },
            mail,
          ],
        }],
        ["tasks_mail_sort_v1_user-1", "oldest"],
        ["tasks_theme_prefs", { mode: "light", scheme: "green" }],
      ],
    });
    const result = await env.CloudSync.start("user-1");
    check("first sync reports success", result && result.ok !== false, result);
    check("word document uploaded", (serverRow(server, "word_docs", "doc-a") || {}).payload?.title === "Local doc");
    check("word prefs uploaded", (serverRow(server, "word_prefs", "default") || {}).payload?.paper === "snow");
    check("calendar event uploaded", (serverRow(server, "calendar_events", "ev-a") || {}).payload?.title === "Local event");
    check("calendar event note uploaded", (serverRow(server, "calendar_event_notes", "ev-a") || {}).payload?.notes === "note");
    check("birthday uploaded", (serverRow(server, "calendar_birthdays", "b-a") || {}).payload?.name === "Birthday");
    check("custom project uploaded", JSON.stringify((serverRow(server, "projects", "default") || {}).payload) === JSON.stringify(["School"]));
    check("custom label uploaded", JSON.stringify((serverRow(server, "labels", "default") || {}).payload) === JSON.stringify(["lab"]));
    check("real local mail uploaded", (serverRow(server, "mail_messages", "mail-a") || {}).payload?.subject === "Hi");
    check("sample mail stays out of the cloud", !serverRow(server, "mail_messages", "seed-inbox"));
    check("mail sort uploaded", (serverRow(server, "mail_sort", "default") || {}).payload === "oldest");
    check("theme uploaded", (serverRow(server, "theme", "default") || {}).payload?.scheme === "green");
    check("outbox is empty after flush", env.CloudSync.pendingCount() === 0, env.CloudSync.pendingChanges());
    check("upsert uses the composite key", server.calls.lastUpsertOpts?.onConflict === "user_id,collection,item_id");
    check("no error recorded", env.CloudSync.lastError() === null, env.CloudSync.lastError());
    check("no failure toast", toasts.length === 0, toasts);
    check("stored word docs remain available", JSON.parse(store.get("tasks_word_docs"))[0].id === "doc-a");
  }

  // ---- 2. Remote rows merge with local rows and are applied ------------
  {
    const now = Date.now();
    const localDoc = { id: "doc-local", title: "Local", html: "", createdAt: now, updatedAt: now - 1000 };
    const remoteDoc = { id: "doc-remote", title: "Remote", html: "<p>R</p>", createdAt: now, updatedAt: now - 2000 };
    const remoteEvent = {
      id: "ev-remote", title: "Remote event", date: "2026-07-04", time: "",
      location: "", notes: "", attachments: [], created_at: "2026-06-01T00:00:00.000Z", updatedAt: now - 3000,
    };
    const { env, store, server } = makeEnv({
      stored: [["tasks_word_docs", [localDoc]]],
      rows: [
        remoteRow("word_docs", "doc-remote", remoteDoc, new Date(now - 2000).toISOString()),
        remoteRow("word_prefs", "default", { paper: "cream" }, new Date(now - 2000).toISOString()),
        remoteRow("calendar_events", "ev-remote", remoteEvent, new Date(now - 3000).toISOString()),
        remoteRow("calendar_event_notes", "ev-remote", { notes: "remote note", attachments: [] }, new Date(now - 3000).toISOString()),
        remoteRow("theme", "default", { mode: "light", scheme: "blue" }, new Date(now - 3000).toISOString()),
        remoteRow("projects", "default", ["Remote project"], new Date(now - 3000).toISOString()),
        remoteRow("mail_sort", "default", "newest", new Date(now - 3000).toISOString()),
        remoteRow("holiday_region", "default", "GB", new Date(now - 3000).toISOString()),
      ],
    });
    await env.CloudSync.start("user-1");
    const docs = JSON.parse(store.get("tasks_word_docs"));
    check("remote Word doc pulled", docs.some((d) => d.id === "doc-remote"));
    check("local Word doc kept and seeded", docs.some((d) => d.id === "doc-local") && !!serverRow(server, "word_docs", "doc-local"));
    check("remote Word prefs applied", JSON.parse(store.get("tasks_word_prefs")).paper === "cream");
    const events = JSON.parse(store.get("tasks_calendar_custom_events_v1_user-1"));
    check("remote calendar event applied", events.length === 1 && events[0].id === "ev-remote");
    const notes = JSON.parse(store.get("tasks_calendar_event_notes_v1_user-1"));
    check("remote event note applied", notes["ev-remote"].notes === "remote note");
    check("remote theme applied", JSON.parse(store.get("tasks_theme_prefs")).scheme === "blue");
    check("remote projects applied", JSON.stringify(JSON.parse(store.get("tasks_custom_projects"))) === JSON.stringify(["Remote project"]));
    check("remote mail sort applied", store.get("tasks_mail_sort_v1_user-1") === "newest");
    check("remote holiday region applied", store.get("calendar_holiday_region") === "GB");
  }

  // ---- 3. Conflicts use timestamps: newer local wins, newer remote wins -
  {
    const now = Date.now();
    const localNew = { id: "doc-new", title: "Local fresh", html: "", createdAt: now, updatedAt: now };
    const remoteOld = { id: "doc-new", title: "Remote old", html: "<p>old</p>", createdAt: now - 5000, updatedAt: now - 10000 };
    const localOld = { id: "doc-old", title: "Local stale", html: "", createdAt: now - 5000, updatedAt: now - 20000 };
    const remoteNew = { id: "doc-old", title: "Remote fresh", html: "<p>new</p>", createdAt: now, updatedAt: now - 1000 };
    const { env, store, server } = makeEnv({
      stored: [["tasks_word_docs", [localNew, localOld]]],
      rows: [
        remoteRow("word_docs", "doc-new", remoteOld, new Date(now - 10000).toISOString()),
        remoteRow("word_docs", "doc-old", remoteNew, new Date(now - 1000).toISOString()),
      ],
    });
    await env.CloudSync.start("user-1");
    const docs = JSON.parse(store.get("tasks_word_docs"));
    const kept = docs.find((d) => d.id === "doc-new");
    const replaced = docs.find((d) => d.id === "doc-old");
    check("newer local edit not overwritten by older remote", kept && kept.title === "Local fresh", kept);
    check("newer local edit uploaded", serverRow(server, "word_docs", "doc-new")?.payload?.title === "Local fresh");
    check("newer remote edit replaces stale local", replaced && replaced.title === "Remote fresh", replaced);
    check("outbox empty after conflict resolution", env.CloudSync.pendingCount() === 0);
  }

  // ---- 4. Delete sends a tombstone that removes the item elsewhere ------
  {
    const now = Date.now();
    const doc = { id: "doc-del", title: "Delete me", html: "", createdAt: now, updatedAt: now };
    const { env, store, server } = makeEnv({ stored: [["tasks_word_docs", [doc]]] });
    await env.CloudSync.start("user-1");
    check("doc exists in cloud before delete", !!serverRow(server, "word_docs", "doc-del"));
    env.CloudSync.remove("word_docs", "doc-del");
    // The editor saves the remaining list locally before the tombstone flushes.
    store.set("tasks_word_docs", "[]");
    const flushResult = await env.CloudSync.flush();
    check("delete flushes", flushResult && flushResult.ok !== false, flushResult);
    const tomb = serverRow(server, "word_docs", "doc-del");
    check("delete written as a tombstone", tomb && tomb.deleted === true && tomb.payload === null, tomb);
    check("local storage no longer has the deleted doc", JSON.parse(store.get("tasks_word_docs")).every((d) => d.id !== "doc-del"));

    const second = makeEnv({ server });
    await second.env.CloudSync.start("user-1");
    const secondDocs = JSON.parse(second.store.get("tasks_word_docs") || "[]");
    check("tombstone does not resurrect on a second device", secondDocs.every((d) => d.id !== "doc-del"), secondDocs);
    check("second device has nothing pending", second.env.CloudSync.pendingCount() === 0);
  }

  // ---- 5. Offline edits queue locally and flush when online -------------
  {
    const { env, store, server } = makeEnv({ online: false });
    const startResult = await env.CloudSync.start("user-1");
    check("offline start skips network", startResult && startResult.offline === true, startResult);
    env.localStorage.setItem("tasks_word_prefs", JSON.stringify({ paper: "rose", width: "narrow" }));
    env.CloudSync.put("word_prefs", "default", { paper: "rose", width: "narrow" });
    check("offline edit is queued", env.CloudSync.pendingCount() === 1, env.CloudSync.pendingChanges());
    check("outbox survives in localStorage", store.has("cloud_sync_outbox_v1:user-1"));
    check("nothing reached the server while offline", !serverRow(server, "word_prefs", "default"));
    env.navigator.onLine = true;
    await env.CloudSync.flush();
    check("queued edit uploaded on reconnect", serverRow(server, "word_prefs", "default")?.payload?.paper === "rose");
    check("outbox cleared after reconnect flush", env.CloudSync.pendingCount() === 0);
    check("exportLocal includes synced local data", env.CloudSync.exportLocal().word_prefs?.default?.paper === "rose");
  }

  // ---- 6. Missing migration is surfaced instead of silently losing data -
  {
    const { env, server, toasts } = makeEnv({
      stored: [["tasks_word_prefs", { paper: "snow" }]],
    });
    server.calls.error = { code: "42P01", message: 'relation "public.cloud_items" does not exist' };
    await env.CloudSync.start("user-1");
    const error = env.CloudSync.lastError();
    check("missing table is recorded", error && error.missingTable === true, error);
    check("a visible toast identifies the migration", toasts.some(([msg]) => /migration_v8_cloud_items\.sql/.test(msg)), toasts);
    env.localStorage.setItem("tasks_word_prefs", JSON.stringify({ paper: "wide" }));
    env.CloudSync.put("word_prefs", "default", { paper: "wide" });
    check("an edit made while the table is missing stays queued", env.CloudSync.pendingCount() >= 1, env.CloudSync.pendingChanges());
  }

  // ---- 7. Expected adapters are registered -------------------------------
  {
    const { env } = makeEnv();
    const names = Object.keys(env.CloudSync._adapters).sort();
    const expected = [
      "calendar_birthdays", "calendar_event_notes", "calendar_events",
      "calendar_feeds", "calendar_layers", "calendar_mode",
      "calendar_outlook_config", "calendar_timetable", "daily_goal",
      "default_reminder", "holiday_region", "labels", "mail_messages",
      "mail_sidebar_width", "mail_sort", "nav_order", "notifications_enabled",
      "projects", "rail_order", "show_calendar", "show_completed", "theme",
      "word_docs", "word_prefs",
    ];
    check("all local-only collections have adapters", expected.every((name) => names.includes(name)), names);
    check("device-only Gmail data is not a synced collection", !names.some((n) => /gmail/i.test(n)), names);
  }

  console.log(failures ? "\n" + failures + " FAILED" : "\nall checks passed");
  process.exit(failures ? 1 : 0);
})();
