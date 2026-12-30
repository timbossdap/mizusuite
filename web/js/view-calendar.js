// ============================================================
// CALENDAR APP — day / week / month, mini calendar, calendar sources
// ============================================================
// The rail app next to Tasks, Mail and Word. Three views over the same data:
//   month  month grid + agenda for the selected day
//   week   seven time-grid columns
//   day    one time grid column + the day's detail panel
// Everything is merged from four sources, each switched on or off in the
// left-hand "My calendars" list:
//   tasks      Mizusuite tasks with a due date
//   canvas     tasks Mizukanvas pulled in (public.assessments, or a `canvas` tag)
//   birthdays  the local birthday list below, plus birthday-ish events in feeds
//   holidays   holiday-named feeds and holiday-ish events in feeds
// plus one row per subscribed Outlook / iCal / Webcal feed.

const CAL_LAYERS_KEY = "tasks_calendar_layers_v1";
const CAL_MODE_KEY = "tasks_calendar_mode_v1";
const CAL_BIRTHDAYS_KEY = "tasks_birthdays_v1";
const CAL_EVENT_NOTES_KEY = "tasks_calendar_event_notes_v1";
const CAL_CUSTOM_EVENTS_KEY = "tasks_calendar_custom_events_v1";
const CAL_ASSESSMENT_TTL_MS = 60 * 1000;
const CAL_ASSESSMENT_TIMEOUT_MS = 20000;
const CAL_HOUR_PX = 52;

const CAL_BIRTHDAY_RE = /\b(birthday|bday|born|anniversary)\b/i;
const CAL_HOLIDAY_RE =
  /\b(holiday|christmas|xmas|new year|easter|thanksgiving|halloween|diwali|eid|hanukkah|chanukah|lunar new year|boxing day|bank holiday|public holiday)\b/i;

let calendarMonth = startOfCalendarMonth(new Date());
let calendarSelected = startOfCalendarDay(new Date());
let calendarSelectedHour = 9;
let calendarMode = readCalendarMode();
let calendarDraft = "";
let calendarBackWrapped = false;
// Survives a re-render so the phone drawer does not snap shut under a tap.
let calendarDrawerOpen = false;
let calendarLayers = readCalendarLayers();
let calendarBirthdays = readCalendarBirthdays();
let calendarBirthdayFormOpen = false;
let calendarEventFormOpen = false;
let calendarCustomEvents = readCalendarCustomEvents();
let calendarActiveEvent = null;
let calendarEventAttachments = [];
let calendarEventDirty = false;
let calendarEventScope = null;
let calendarAssessments = [];
let calendarAssessmentIndex = new Map();
let calendarAssessmentsLoading = false;
let calendarAssessmentsAt = 0;
let calendarAssessmentsError = null;
let calendarTableMissing = false;

function startOfCalendarDay(value) {
  const d = new Date(value);
  d.setHours(0, 0, 0, 0);
  return d;
}

function startOfCalendarMonth(value) {
  const d = new Date(value);
  return new Date(d.getFullYear(), d.getMonth(), 1);
}

function addCalendarDays(value, days) {
  const d = new Date(value);
  d.setDate(d.getDate() + days);
  return d;
}

/** Monday on or before the given day — every grid starts Monday. */
function startOfCalendarWeek(value) {
  const d = startOfCalendarDay(value);
  const shift = (d.getDay() + 6) % 7;
  return addCalendarDays(d, -shift);
}

function padCalendarNumber(n) {
  return String(n).padStart(2, "0");
}

// ---------- Persisted settings ----------

function readCalendarMode() {
  try {
    const stored = localStorage.getItem(CAL_MODE_KEY);
    return stored === "day" || stored === "week" ? stored : "month";
  } catch (_) {
    return "month";
  }
}

function saveCalendarMode() {
  try {
    localStorage.setItem(CAL_MODE_KEY, calendarMode);
  } catch (_) {}
  if (window.CloudSync && typeof window.CloudSync.put === "function") {
    window.CloudSync.put("calendar_mode", "default", calendarMode);
  }
}

function readCalendarLayers() {
  const fallback = { tasks: true, canvas: true, feeds: true, birthdays: true, holidays: true };
  const off = [];
  try {
    const stored = JSON.parse(localStorage.getItem(CAL_LAYERS_KEY) || "null");
    if (!stored || typeof stored !== "object") return fallback;
    return {
      tasks: stored.tasks !== false,
      canvas: stored.canvas !== false,
      feeds: stored.feeds !== false,
      birthdays: stored.birthdays !== false,
      holidays: stored.holidays !== false,
    };
  } catch (_) {
    return fallback;
  }
}

function saveCalendarLayers() {
  try {
    // Individual feeds keep their own on/off flag inside the same object.
    localStorage.setItem(CAL_LAYERS_KEY, JSON.stringify(calendarLayers));
  } catch (_) {}
  if (window.CloudSync && typeof window.CloudSync.put === "function") {
    window.CloudSync.put("calendar_layers", "default", calendarLayers);
  }
}

function readCalendarBirthdays() {
  try {
    const stored = JSON.parse(localStorage.getItem(CAL_BIRTHDAYS_KEY) || "[]");
    if (!Array.isArray(stored)) return [];
    return stored
      .filter((b) => b && b.name && /^\d{1,2}-\d{1,2}$/.test(String(b.date || "")))
      .map((b) => ({
        id: b.id || String(Date.now()),
        name: String(b.name),
        date: String(b.date),
        priority: Number(b.priority) || 4,
        tags: typeof b.tags === "string" ? b.tags : "",
      }));
  } catch (_) {
    return [];
  }
}

function saveCalendarBirthdays() {
  try {
    localStorage.setItem(CAL_BIRTHDAYS_KEY, JSON.stringify(calendarBirthdays));
  } catch (_) {}
  if (window.CloudSync && typeof window.CloudSync.syncCollection === "function") {
    window.CloudSync.syncCollection("calendar_birthdays", calendarBirthdays);
  }
}

// Event notes and user-created events are local to the signed-in account, so
// one person's calendar notes do not show up under another account.
function calendarLocalScope(prefix) {
  const uid = typeof currentUser !== "undefined" && currentUser && currentUser.id ? currentUser.id : "guest";
  return prefix + "_" + uid;
}

function readCalendarCustomEvents() {
  try {
    const raw = localStorage.getItem(calendarLocalScope(CAL_CUSTOM_EVENTS_KEY));
    if (raw === null) {
      // Keep events that predate per-user scoping.
      const legacy = localStorage.getItem(CAL_CUSTOM_EVENTS_KEY);
      if (!legacy) return [];
    }
    const stored = JSON.parse(raw || localStorage.getItem(CAL_CUSTOM_EVENTS_KEY) || "[]");
    if (!Array.isArray(stored)) return [];
    return stored
      .filter((ev) => ev && ev.id && ev.title && /^\d{4}-\d{2}-\d{2}$/.test(String(ev.date || "")))
      .map((ev) => ({
        id: String(ev.id),
        title: String(ev.title),
        date: String(ev.date),
        time: /^\d{2}:\d{2}$/.test(String(ev.time || "")) ? String(ev.time) : "",
        location: typeof ev.location === "string" ? ev.location : "",
        notes: typeof ev.notes === "string" ? ev.notes : "",
        attachments: typeof window.Attachments !== "undefined"
          ? window.Attachments.list(ev.attachments)
          : (Array.isArray(ev.attachments) ? ev.attachments : []),
        created_at: ev.created_at || "",
        updatedAt: Number(ev.updatedAt) || Date.parse(ev.updated_at || ev.created_at || "") || 0,
      }));
  } catch (_) {
    return [];
  }
}

function saveCalendarCustomEvents() {
  try {
    localStorage.setItem(calendarLocalScope(CAL_CUSTOM_EVENTS_KEY), JSON.stringify(calendarCustomEvents));
  } catch (_) {}
  if (window.CloudSync && typeof window.CloudSync.syncCollection === "function") {
    window.CloudSync.syncCollection("calendar_events", calendarCustomEvents, {
      updatedAt: (ev) => (ev && (ev.updatedAt || Date.parse(ev.created_at || ""))) || 0,
    });
  }
}

function readCalendarEventNotes() {
  try {
    const stored = JSON.parse(localStorage.getItem(calendarLocalScope(CAL_EVENT_NOTES_KEY)) || "{}");
    return stored && typeof stored === "object" && !Array.isArray(stored) ? stored : {};
  } catch (_) {
    return {};
  }
}

function calendarLocalEventNote(id) {
  const all = readCalendarEventNotes();
  const entry = all[id];
  if (!entry || typeof entry !== "object") return { notes: "", attachments: [] };
  return {
    notes: typeof entry.notes === "string" ? entry.notes : "",
    attachments: typeof window.Attachments !== "undefined"
      ? window.Attachments.list(entry.attachments)
      : (Array.isArray(entry.attachments) ? entry.attachments : []),
  };
}

function saveCalendarLocalEventNote(id, data) {
  const all = readCalendarEventNotes();
  const notes = String(data && data.notes != null ? data.notes : "");
  const attachments = Array.isArray(data && data.attachments) ? data.attachments : [];
  if (!notes.trim() && !attachments.length) {
    if (id in all) {
      delete all[id];
      if (window.CloudSync && typeof window.CloudSync.remove === "function") {
        window.CloudSync.remove("calendar_event_notes", id);
      }
    }
  } else {
    all[id] = { notes, attachments };
  }
  try {
    localStorage.setItem(calendarLocalScope(CAL_EVENT_NOTES_KEY), JSON.stringify(all));
  } catch (_) {}
  if (window.CloudSync && typeof window.CloudSync.syncCollection === "function") {
    window.CloudSync.syncCollection(
      "calendar_event_notes",
      Object.keys(all).map((key) => ({ id: key, value: all[key] })),
      { updatedAt: () => Date.now() }
    );
  }
}

/** Re-reads the per-account local events when the signed-in account changes. */
function calendarSyncEventScope() {
  const scope = calendarLocalScope("");
  if (calendarEventScope === scope) return;
  calendarEventScope = scope;
  calendarCustomEvents = readCalendarCustomEvents();
}

function calendarFormatEventTime(time) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(time || ""));
  if (!m) return "";
  const d = new Date(2000, 0, 1, Number(m[1]), Number(m[2]));
  return d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

function calendarCustomEventItemsForDate(date) {
  calendarSyncEventScope();
  const key = toLocalDateKey(date);
  return calendarCustomEvents
    .filter((ev) => ev.date === key)
    .map((ev) => {
      let minutes = null;
      const m = /^(\d{1,2}):(\d{2})$/.exec(ev.time || "");
      if (m) minutes = Number(m[1]) * 60 + Number(m[2]);
      return {
        id: `event:${ev.id}`,
        kind: "event",
        timed: minutes != null,
        minutes,
        sort: minutes != null ? minutes : 24 * 60 + 2,
        time: minutes != null ? calendarFormatEventTime(ev.time) : "",
        title: ev.title || "Untitled event",
        project: ev.location || "",
        priority: 4,
        task: null,
        meta: null,
        location: ev.location || "",
        customEvent: ev,
      };
    });
}

// ---------- Canvas data ----------
// Mizukanvas writes through the upsert_assessment RPC, so `assessments` is the
// durable record of what a Canvas pull actually is (course, type, weighting,
// marks). It is read-only here: the calendar never edits it.

function calendarAssessmentFor(task) {
  return (task && calendarAssessmentIndex.get(task.id)) || null;
}

function calendarIsCanvasTask(task) {
  if (calendarAssessmentFor(task)) return true;
  return (task.tags || []).some((tag) => String(tag).toLowerCase() === "canvas");
}

function calendarCanvasStatus() {
  if (calendarTableMissing) return "Canvas not set up";
  if (calendarAssessmentsLoading) return "Syncing Canvas…";
  if (calendarAssessmentsError) return "Canvas unavailable";
  if (!calendarAssessmentsAt) return "Canvas not synced yet";
  const minutes = Math.max(0, Math.round((Date.now() - calendarAssessmentsAt) / 60000));
  if (minutes < 1) return "Synced just now";
  if (minutes < 60) return `Synced ${minutes}m ago`;
  return `Synced ${Math.round(minutes / 60)}h ago`;
}

function calendarCanvasLastSync() {
  let newest = 0;
  calendarAssessments.forEach((row) => {
    const at = row.last_synced_at ? new Date(row.last_synced_at).getTime() : 0;
    if (at > newest) newest = at;
  });
  if (!newest) return "";
  const minutes = Math.max(0, Math.round((Date.now() - newest) / 60000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  return `${Math.round(minutes / 60)}h ago`;
}

function calendarLooksLikeMissingTable(error) {
  if (!error) return false;
  const code = String(error.code || "");
  const message = String(error.message || "");
  return (
    code === "42P01" ||
    code === "PGRST205" ||
    /could not find the table|relation .*assessments.* does not exist|schema cache/i.test(message)
  );
}

async function loadCalendarAssessments({ force = false } = {}) {
  if (!currentUser || calendarAssessmentsLoading) return;
  if (!force && Date.now() - calendarAssessmentsAt < CAL_ASSESSMENT_TTL_MS && !calendarAssessmentsError) {
    return;
  }
  calendarAssessmentsLoading = true;
  calendarAssessmentsError = null;
  calendarRefreshSidebarStatus();
  try {
    const request = sb
      .from("assessments")
      .select(
        "id,task_id,canvas_url,course_name,assessment_type,max_marks,weighting_percent,earned_marks,last_synced_at"
      );
    const timeout = new Promise((_, reject) =>
      setTimeout(() => reject(new Error("Canvas data timed out")), CAL_ASSESSMENT_TIMEOUT_MS)
    );
    const { data, error } = await Promise.race([request, timeout]);
    if (error) throw error;
    calendarAssessments = Array.isArray(data) ? data : [];
    calendarAssessmentIndex = new Map(
      calendarAssessments.filter((row) => row && row.task_id).map((row) => [row.task_id, row])
    );
    calendarAssessmentsAt = Date.now();
    calendarTableMissing = false;
  } catch (error) {
    calendarAssessmentsError = String((error && error.message) || "Canvas sync failed");
    calendarTableMissing = calendarLooksLikeMissingTable(error);
  } finally {
    calendarAssessmentsLoading = false;
    calendarRefreshSidebarStatus();
    if (currentView === "calendar") renderCalendarView();
  }
}

// ---------- Feeds ----------

function calendarManager() {
  return typeof CalendarManager !== "undefined" ? CalendarManager : null;
}

function calendarFeedState() {
  const manager = calendarManager();
  try {
    return (manager && manager.getFeeds ? manager.getFeeds() : []) || [];
  } catch (_) {
    return [];
  }
}

/** Feeds and Outlook are switched per calendar; the flag lives in the layer map. */
function calendarFeedKey(feed) {
  return feed && feed.id ? `feed:${feed.id}` : "";
}

function calendarFeedEnabled(feed) {
  const key = calendarFeedKey(feed);
  if (!key) return calendarLayers.feeds !== false;
  return calendarLayers[key] !== false && calendarLayers.feeds !== false;
}

function calendarKindForFeedEvent(event) {
  const feedName = String(event.feedName || "");
  const title = String(event.title || "");
  if (CAL_BIRTHDAY_RE.test(title) || CAL_BIRTHDAY_RE.test(feedName)) return "birthday";
  if (CAL_HOLIDAY_RE.test(title) || CAL_HOLIDAY_RE.test(feedName)) return "holiday";
  return "feed";
}

// ---------- Items for one day ----------

function calendarTaskItem(task, kind, meta) {
  const due = new Date(task.due_at);
  const timed = !!task.has_time;
  return {
    id: `task:${task.id}`,
    kind,
    timed,
    minutes: timed ? due.getHours() * 60 + due.getMinutes() : null,
    sort: timed ? due.getHours() * 60 + due.getMinutes() : 24 * 60 + (kind === "canvas" ? 0 : 1),
    time: timed ? due.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }) : "",
    title: task.title || "Untitled task",
    project: task.project || "Inbox",
    priority: Number(task.priority) || 4,
    task,
    meta,
    location: "",
  };
}

function calendarBirthdayItemsForDate(date) {
  const suffix = `${padCalendarNumber(date.getMonth() + 1)}-${padCalendarNumber(date.getDate())}`;
  return calendarBirthdays
    .filter((b) => b.date === suffix)
    .map((b) => ({
      id: `bday:${b.id}`,
      kind: "birthday",
      timed: false,
      minutes: null,
      sort: 24 * 60 + 10,
      time: "",
      title: `${b.name}'s birthday`,
      project: b.tags || "",
      priority: b.priority || 4,
      task: null,
      meta: null,
      location: "",
    }));
}

/** Built-in public holidays for the browser's region (see js/holidays.js). */
function calendarHolidayItemsForDate(date) {
  const api = window.CalendarHolidays;
  if (!api) return [];
  const today = date;
  let list = [];
  try {
    list = api.forYear(today.getFullYear()) || [];
  } catch (err) {
    return [];
  }
  const k = toLocalDateKey(today);
  return list
    .filter((holiday) => holiday.key === k)
    .map((holiday) => ({
      id: `holiday:${holiday.key}:${holiday.name}`,
      kind: "holiday",
      timed: false,
      minutes: null,
      sort: 24 * 60 + 5,
      time: "",
      title: holiday.name,
      project: "",
      priority: 4,
      estimated: !!holiday.estimated,
      task: null,
      meta: null,
      location: "",
    }));
}

function calendarItemsForDate(date) {
  const items = [];

  if (calendarLayers.tasks || calendarLayers.canvas) {
    tasks.forEach((task) => {
      if (task.completed || !task.due_at || !isSameDay(task.due_at, date)) return;
      const canvas = calendarIsCanvasTask(task);
      if (canvas && !calendarLayers.canvas) return;
      if (!canvas && !calendarLayers.tasks) return;
      items.push(
        calendarTaskItem(task, canvas ? "canvas" : "task", canvas ? calendarAssessmentFor(task) : null)
      );
    });
  }

  if (calendarLayers.birthdays) items.push(...calendarBirthdayItemsForDate(date));
  if (calendarLayers.holidays) items.push(...calendarHolidayItemsForDate(date));
  items.push(...calendarCustomEventItemsForDate(date));

  const manager = calendarManager();
  const events = manager && manager.getEventsForDate ? manager.getEventsForDate(date) || [] : [];
  events.forEach((event) => {
    if (event.isPastGroup) return;
    const kind = calendarKindForFeedEvent(event);
    if (kind === "birthday" && !calendarLayers.birthdays) return;
    if (kind === "holiday" && !calendarLayers.holidays) return;
    if (kind === "feed" && !calendarLayers.feeds) return;
    if (event.feedId && !calendarFeedEnabled({ id: event.feedId })) return;
    items.push({
      id: `feed:${event.feedId || "outlook"}:${event.sortKey}:${event.title}`,
      kind,
      timed: !!(event.time && /\d/.test(event.time)),
      minutes: typeof event.sortKey === "number" ? event.sortKey : null,
      sort: typeof event.sortKey === "number" ? event.sortKey : 24 * 60 + 12,
      time: event.time || "",
      title: event.title || "Event",
      project: "",
      priority: 4,
      task: null,
      meta: null,
      location: event.location || "",
      isOutlook: !!event.isOutlook,
      feedId: event.feedId || "",
    });
  });

  return items.sort((a, b) => a.sort - b.sort || a.title.localeCompare(b.title));
}

function calendarDayHasItems(date) {
  return calendarItemsForDate(date).length > 0;
}

// ---------- Sidebar: mini calendar + sources ----------

function calendarMiniHtml() {
  const first = calendarMonth;
  const start = startOfCalendarWeek(first);
  const cells = [];
  for (let i = 0; i < 42; i += 1) {
    const day = addCalendarDays(start, i);
    const classes = ["mini-day"];
    if (day.getMonth() !== first.getMonth()) classes.push("is-other");
    if (isSameDay(day, new Date())) classes.push("is-today");
    if (isSameDay(day, calendarSelected)) classes.push("is-selected");
    const has = calendarDayHasItems(day);
    cells.push(
      `<button type="button" class="${classes.join(" ")}" data-cal-date="${toLocalDateKey(day)}"
        aria-label="${escapeHtml(day.toDateString())}" aria-pressed="${isSameDay(day, calendarSelected)}">
        <span class="mini-daynum">${day.getDate()}</span>
        ${has ? `<span class="mini-dot"></span>` : ""}
      </button>`
    );
  }
  const label = first.toLocaleString(undefined, { month: "long", year: "numeric" });
  return `<div class="cal-mini">
    <div class="cal-mini-head">
      <button type="button" class="cal-mini-nav" id="calMiniPrev" aria-label="Previous month">‹</button>
      <span class="cal-mini-label">${escapeHtml(label)}</span>
      <button type="button" class="cal-mini-nav" id="calMiniNext" aria-label="Next month">›</button>
    </div>
    <div class="cal-mini-weekdays">${["M", "T", "W", "T", "F", "S", "S"]
      .map((d) => `<span>${d}</span>`)
      .join("")}</div>
    <div class="cal-mini-grid">${cells.join("")}</div>
  </div>`;
}

/** "Holidays · United Kingdom" so it is clear which public holidays show. */
function calendarHolidayLabel() {
  const api = window.CalendarHolidays;
  if (!api) return "Holidays";
  try {
    const where = api.regionName(api.region());
    return where && where !== "International" ? `Holidays · ${where}` : "Holidays";
  } catch (err) {
    return "Holidays";
  }
}

function calendarSourceRowHtml({ key, label, tone, on }) {
  return `<button type="button" class="cal-src${on ? "" : " is-off"}" data-cal-src="${escapeHtml(key)}"
      aria-pressed="${on ? "true" : "false"}">
    <span class="cal-src-check" aria-hidden="true">${on ? "✓" : ""}</span>
    <span class="cal-src-dot cal-dot-${tone}"></span>
    <span class="cal-src-label">${escapeHtml(label)}</span>
  </button>`;
}

/** Country picker under the Holidays row: which public holidays show. */
function calendarHolidayRegionHtml() {
  const api = window.CalendarHolidays;
  if (!api || typeof api.regionOptions !== "function") return "";
  const saved = typeof api.savedRegion === "function" ? api.savedRegion() : "AUTO";
  const detected = typeof api.region === "function" ? api.region() : "";
  const detectedName = detected && api.regionName ? api.regionName(detected) : "Device";
  const options = [
    `<option value="AUTO"${saved === "AUTO" ? " selected" : ""}>Automatic · ${escapeHtml(
      detectedName || "device"
    )}</option>`,
    ...api.regionOptions().map(
      (option) =>
        `<option value="${escapeHtml(option.code)}"${saved === option.code ? " selected" : ""}>${escapeHtml(
          option.name
        )}</option>`
    ),
  ].join("");
  return `<label class="cal-region">
    <span class="cal-region-label">Holiday location</span>
    <span class="cal-region-field">
      <select class="cal-region-select" id="calHolidayRegion" aria-label="Holiday location">${options}</select>
      <svg class="cal-region-caret" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" aria-hidden="true"><polyline points="6 9 12 15 18 9"></polyline></svg>
    </span>
  </label>`;
}

function calendarSourceRowsHtml() {
  const rows = [
    calendarSourceRowHtml({ key: "tasks", label: "Tasks", tone: "tasks", on: calendarLayers.tasks }),
    calendarSourceRowHtml({ key: "canvas", label: "Canvas", tone: "canvas", on: calendarLayers.canvas }),
    calendarSourceRowHtml({ key: "birthdays", label: "Birthdays", tone: "birthdays", on: calendarLayers.birthdays }),
    calendarSourceRowHtml({
      key: "holidays",
      label: calendarHolidayLabel(),
      tone: "holidays",
      on: calendarLayers.holidays,
    }),
    calendarHolidayRegionHtml(),
  ];

  const manager = calendarManager();
  const outlook = manager && manager.getOutlookConfig ? manager.getOutlookConfig() : null;
  if (outlook && outlook.connected) {
    rows.push(
      calendarSourceRowHtml({
        key: "feeds",
        label: outlook.name || "Outlook",
        tone: "feeds",
        on: calendarLayers.feeds !== false,
      })
    );
  }

  calendarFeedState().forEach((feed, index) => {
    const key = calendarFeedKey(feed);
    rows.push(
      calendarSourceRowHtml({
        key,
        label: feed.name || `Feed ${index + 1}`,
        tone: index % 2 === 0 ? "feeds" : "canvas",
        on: calendarFeedEnabled(feed),
      })
    );
  });

  if (!outlook || !outlook.connected) {
    if (!calendarFeedState().length) {
      rows.push(`<p class="cal-src-empty">Subscribed calendars appear here once you add one in Settings → Calendar.</p>`);
    }
  }
  return rows.join("");
}

const CAL_MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

/**
 * Birthday sheet: the same top-of-view shape as the task quick add, trimmed to
 * what a birthday needs. It opens on the day the calendar has selected, so a
 * name alone is enough to save - there is no month to walk through first.
 */
function calendarBirthdaySheetHtml() {
  const day = calendarSelected.getDate();
  const month = calendarSelected.getMonth();
  const daysInMonth = new Date(calendarSelected.getFullYear(), month + 1, 0).getDate();
  const days = [];
  for (let d = 1; d <= daysInMonth; d += 1) {
    days.push(`<option value="${d}"${d === day ? " selected" : ""}>${d}</option>`);
  }
  const months = CAL_MONTH_NAMES.map(
    (name, index) => `<option value="${index + 1}"${index === month ? " selected" : ""}>${name}</option>`
  ).join("");
  return `<form class="cal-sheet${calendarBirthdayFormOpen ? "" : " hidden"}" id="calBirthdayForm" aria-label="New birthday">
    <input id="calBdayName" class="cal-sheet-input" type="text" placeholder="Whose birthday?" autocomplete="off" aria-label="Birthday name" />
    <div class="cal-sheet-row">
      <select id="calBdayDay" aria-label="Day">${days.join("")}</select>
      <select id="calBdayMonth" aria-label="Month">${months}</select>
      <select id="calBdayPriority" aria-label="Priority">
        <option value="4">No priority</option>
        <option value="3">Priority 3</option>
        <option value="2">Priority 2</option>
        <option value="1">Priority 1</option>
      </select>
      <input id="calBdayTags" type="text" placeholder="tags, comma separated" aria-label="Tags" />
    </div>
    <div class="cal-sheet-actions">
      <button type="button" class="btn-secondary" id="calBdayCancel">Cancel</button>
      <button type="submit" class="btn-primary">Save birthday</button>
    </div>
  </form>`;
}

function calendarEventSheetHtml() {
  return `<form class="cal-sheet${calendarEventFormOpen ? "" : " hidden"}" id="calEventForm" aria-label="New event">
    <input id="calEventTitleInput" class="cal-sheet-input" type="text" placeholder="Event title" autocomplete="off" aria-label="Event title" />
    <div class="cal-sheet-row">
      <input id="calEventDateInput" type="date" value="${toLocalDateKey(calendarSelected)}" aria-label="Event date" />
      <input id="calEventTimeInput" type="time" aria-label="Event time" />
      <input id="calEventLocationInput" type="text" placeholder="Location (optional)" aria-label="Event location" />
    </div>
    <div class="cal-sheet-actions">
      <button type="button" class="btn-secondary" id="calEventCancel">Cancel</button>
      <button type="submit" class="btn-primary">Save event</button>
    </div>
  </form>`;
}

function calendarSidebarHtml() {
  return `<aside class="cal-side" id="calSide" aria-label="Calendars and navigation">
    <div class="cal-side-head">
      <span class="cal-side-title">Calendar</span>
      <button type="button" class="cal-side-addbtn" id="calAgendaAddBtn" title="Jump to the quick add">+</button>
    </div>
    ${calendarMiniHtml()}
    <div class="cal-sources">
      <div class="cal-sources-head">My calendars</div>
      ${calendarSourceRowsHtml()}
      <button type="button" class="cal-bday-add" id="calBirthdayAddBtn">+ Add birthday</button>
    </div>
    <div class="cal-side-foot">
      <span class="cal-side-status" id="calendarSideStatus">${escapeHtml(calendarCanvasStatus())}</span>
    </div>
  </aside>`;
}

function calendarRefreshSidebarStatus() {
  const el = $("calendarSideStatus");
  if (el) el.textContent = calendarCanvasStatus();
}

// ---------- Toolbar ----------

function calendarToolbarLabel() {
  if (calendarMode === "month") {
    return calendarMonth.toLocaleString(undefined, { month: "long", year: "numeric" });
  }
  if (calendarMode === "week") {
    const start = startOfCalendarWeek(calendarSelected);
    const end = addCalendarDays(start, 6);
    const sameMonth = start.getMonth() === end.getMonth();
    const left = start.toLocaleDateString(undefined, { month: "short", day: "numeric" });
    const right = end.toLocaleDateString(
      undefined,
      sameMonth ? { day: "numeric", year: "numeric" } : { month: "short", day: "numeric", year: "numeric" }
    );
    return `${left} – ${right}`;
  }
  return calendarSelected.toLocaleDateString(undefined, {
    weekday: "long",
    month: "long",
    day: "numeric",
    year: "numeric",
  });
}

function calendarToolbarHtml() {
  const modes = [
    ["day", "Day"],
    ["week", "Week"],
    ["month", "Month"],
  ];
  return `<header class="cal-toolbar">
    <div class="cal-toolbar-left">
      <button type="button" class="cal-drawer-btn" id="calDrawerBtn" aria-label="Calendars and sources"
        aria-expanded="false" aria-controls="calSide">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="3" y1="6" x2="21" y2="6"></line><line x1="3" y1="12" x2="21" y2="12"></line><line x1="3" y1="18" x2="21" y2="18"></line></svg>
      </button>
      <div class="cal-month-controls">
        <button type="button" class="cal-nav-btn" id="calPrevBtn" title="Previous" aria-label="Previous">‹</button>
        <span class="cal-month-label" id="calMonthLabel">${escapeHtml(calendarToolbarLabel())}</span>
        <button type="button" class="cal-nav-btn" id="calNextBtn" title="Next" aria-label="Next">›</button>
        <button type="button" class="cal-today-btn" id="calTodayBtn">Today</button>
      </div>
    </div>
    <div class="cal-toolbar-right">
      <div class="cal-modes" role="group" aria-label="Calendar view">
        ${modes
          .map(
            ([value, label]) => `<button type="button" class="cal-mode${calendarMode === value ? " is-on" : ""}"
              data-cal-mode="${value}" aria-pressed="${calendarMode === value ? "true" : "false"}">${label}</button>`
          )
          .join("")}
      </div>
    </div>
  </header>`;
}

// ---------- Month grid ----------

function calendarCellHtml(day, today) {
  const key = toLocalDateKey(day);
  const items = calendarItemsForDate(day);
  const outside = day.getMonth() !== calendarMonth.getMonth();
  const isToday = isSameDay(day, today);
  const selected = isSameDay(day, calendarSelected);
  const shown = items.slice(0, 3);
  const more = items.length - shown.length;
  const classes = ["cal-cell"];
  if (outside) classes.push("is-outside");
  if (isToday) classes.push("is-today");
  if (selected) classes.push("is-selected");
  if (day.getDay() === 0 || day.getDay() === 6) classes.push("is-weekend");
  return `<button type="button" class="${classes.join(" ")}" data-cal-date="${key}"
      aria-label="${escapeHtml(day.toDateString())}${items.length ? `, ${items.length} items` : ""}"
      aria-pressed="${selected ? "true" : "false"}">
    <span class="cal-cell-head">
      <span class="cal-daynum">${day.getDate()}</span>
      ${isToday ? `<span class="cal-today-tag">Today</span>` : ""}
    </span>
    <span class="cal-cell-items">
      ${shown.map(calendarPillHtml).join("")}
      ${more > 0 ? `<span class="cal-more">+${more} more</span>` : ""}
    </span>
  </button>`;
}

function calendarPillHtml(item) {
  const label = item.kind === "canvas" ? (item.meta && item.meta.course_name) || item.project : item.project;
  const title = item.time ? `${item.time} · ${item.title}` : item.title;
  const priorityClass = item.kind === "task" ? ` p${item.priority}` : "";
  return `<span class="cal-pill cal-pill-${item.kind}${priorityClass}" title="${escapeHtml(label ? `${title} · ${label}` : title)}">
    ${item.time ? `<span class="cal-pill-time">${escapeHtml(item.time)}</span>` : ""}
    <span class="cal-pill-text">${escapeHtml(item.title)}</span>
  </span>`;
}

function calendarMonthGridHtml() {
  const today = new Date();
  const start = startOfCalendarWeek(calendarMonth);
  const cells = [];
  for (let i = 0; i < 42; i += 1) cells.push(calendarCellHtml(addCalendarDays(start, i), today));
  return `<section class="cal-grid-panel" aria-label="Month grid">
    <div class="cal-weekdays">
      ${["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]
        .map((name) => `<span class="cal-weekday${name === "Sat" || name === "Sun" ? " is-weekend" : ""}">${name}</span>`)
        .join("")}
    </div>
    <div class="cal-grid">${cells.join("")}</div>
  </section>`;
}

// ---------- Time grid (day + week) ----------

function calendarBlockClasses(item) {
  const classes = ["cal-block", `cal-block-${item.kind}`];
  if (item.kind === "task") classes.push(`p${item.priority}`);
  if (item.isOutlook) classes.push("is-outlook");
  return classes.join(" ");
}

/** Assigns overlapping blocks to side-by-side lanes so nothing hides. */
function calendarLayoutBlocks(items) {
  const laneEnds = [];
  return items.map((item) => {
    let lane = 0;
    while (lane < laneEnds.length && laneEnds[lane] > item.minutes - 5) lane += 1;
    laneEnds[lane] = item.minutes + 45;
    return { item, lane };
  });
}

function calendarTimeBlockHtml(item, lane) {
  const top = Math.round((item.minutes / 60) * CAL_HOUR_PX);
  const height = Math.max(24, Math.round(CAL_HOUR_PX * 0.72));
  const meta = item.meta || {};
  const url = typeof meta.canvas_url === "string" && /^https?:\/\//i.test(meta.canvas_url) ? meta.canvas_url : "";
  let attrs = "";
  if (item.task) attrs = `data-cal-block-task="${escapeHtml(item.task.id)}"`;
  else if (url) attrs = `data-cal-block-url="${escapeHtml(url)}"`;
  const tone = item.kind === "canvas" ? meta.course_name || item.project : item.kind === "task" ? item.project : "";
  return `<button type="button" class="${calendarBlockClasses(item)}"
      style="top:${top}px;height:${height}px;--lane:${lane};z-index:${lane + 1}" ${attrs}
      title="${escapeHtml(`${item.time} ${item.title}${tone ? ` · ${tone}` : ""}`)}">
    <span class="cal-block-time">${escapeHtml(item.time)}</span>
    <span class="cal-block-title">${escapeHtml(item.title)}</span>
  </button>`;
}

function calendarAllDayChipHtml(item) {
  const meta = item.meta || {};
  const url = typeof meta.canvas_url === "string" && /^https?:\/\//i.test(meta.canvas_url) ? meta.canvas_url : "";
  let attrs = "";
  if (item.task) attrs = `data-cal-block-task="${escapeHtml(item.task.id)}"`;
  else if (url) attrs = `data-cal-block-url="${escapeHtml(url)}"`;
  return `<button type="button" class="cal-allday-chip cal-block-${item.kind}" ${attrs}
      title="${escapeHtml(item.title)}">${escapeHtml(item.title)}</button>`;
}

function calendarTimeGridHtml(days) {
  const todayKey = toLocalDateKey(new Date());
  const now = new Date();
  const nowMinutes = now.getHours() * 60 + now.getMinutes();

  const heads = days
    .map((day) => {
      const key = toLocalDateKey(day);
      const classes = ["cal-tg-dayhead"];
      if (key === todayKey) classes.push("is-today");
      if (isSameDay(day, calendarSelected)) classes.push("is-selected");
      return `<button type="button" class="${classes.join(" ")}" data-cal-date="${key}">
        <span class="cal-tg-dayname">${escapeHtml(day.toLocaleDateString(undefined, { weekday: "short" }))}</span>
        <span class="cal-tg-daynum">${day.getDate()}</span>
      </button>`;
    })
    .join("");

  const allDayCells = days
    .map((day) => {
      const items = calendarItemsForDate(day).filter((item) => !item.timed);
      const shown = items.slice(0, 3);
      return `<div class="cal-tg-allday-cell">
        ${shown.map(calendarAllDayChipHtml).join("")}
        ${items.length > shown.length ? `<span class="cal-more">+${items.length - shown.length}</span>` : ""}
      </div>`;
    })
    .join("");

  const columns = days
    .map((day) => {
      const key = toLocalDateKey(day);
      const timed = calendarItemsForDate(day).filter((item) => item.timed && typeof item.minutes === "number");
      const blocks = calendarLayoutBlocks(timed).map(({ item, lane }) => calendarTimeBlockHtml(item, lane)).join("");
      const isToday = key === todayKey;
      return `<div class="cal-tg-col" data-cal-col="${key}" style="height:${24 * CAL_HOUR_PX}px">
        ${isToday ? `<span class="cal-tg-now" style="top:${Math.round((nowMinutes / 60) * CAL_HOUR_PX)}px"></span>` : ""}
        ${blocks}
      </div>`;
    })
    .join("");

  const hours = [];
  for (let h = 0; h < 24; h += 1) {
    const label = h === 0 ? "" : new Date(2000, 0, 1, h).toLocaleTimeString(undefined, { hour: "numeric" });
    hours.push(`<span class="cal-hour-label">${escapeHtml(label)}</span>`);
  }

  return `<div class="cal-tg">
    <div class="cal-tg-head" style="grid-template-columns:var(--cal-gutter) repeat(${days.length}, minmax(0, 1fr))">
      <div class="cal-tg-corner"></div>
      ${heads}
    </div>
    <div class="cal-tg-allday" style="grid-template-columns:var(--cal-gutter) repeat(${days.length}, minmax(0, 1fr))">
      <div class="cal-tg-allday-label">all-day</div>
      ${allDayCells}
    </div>
    <div class="cal-tg-scroll">
      <div class="cal-tg-hours">${hours.join("")}</div>
      <div class="cal-tg-cols">${columns}</div>
    </div>
  </div>`;
}

// ---------- Day agenda ----------

function calendarRelativeLabel(day) {
  const today = startOfCalendarDay(new Date());
  const diff = Math.round((startOfCalendarDay(day) - today) / 86400000);
  if (diff === 0) return "Today";
  if (diff === 1) return "Tomorrow";
  if (diff === -1) return "Yesterday";
  if (diff > 1 && diff < 7) return `In ${diff} days`;
  if (diff < -1 && diff > -7) return `${Math.abs(diff)} days ago`;
  return "";
}

function calendarSectionHtml(title, tone, count, bodyHtml) {
  return `<section class="cal-agenda-section cal-tone-${tone}">
    <header class="cal-agenda-section-head">
      <span class="cal-section-dot cal-dot-${tone}"></span>
      <span class="cal-section-title">${escapeHtml(title)}</span>
      <span class="cal-section-count">${count}</span>
    </header>
    <div class="cal-agenda-section-body">${bodyHtml}</div>
  </section>`;
}

function calendarCanvasRowHtml(item) {
  const meta = item.meta || {};
  const bits = [];
  if (meta.assessment_type && meta.assessment_type !== "assignment") {
    bits.push(String(meta.assessment_type).replace(/_/g, " "));
  }
  if (meta.weighting_percent) bits.push(`${Number(meta.weighting_percent)}%`);
  if (meta.earned_marks != null && meta.max_marks) {
    bits.push(`${Number(meta.earned_marks)}/${Number(meta.max_marks)}`);
  } else if (meta.max_marks) {
    bits.push(`${Number(meta.max_marks)} marks`);
  }
  const url = typeof meta.canvas_url === "string" && /^https?:\/\//i.test(meta.canvas_url) ? meta.canvas_url : "";
  const course = meta.course_name || item.project || "Canvas";
  const inner = `
    <span class="cal-canvas-badge">${escapeHtml(course)}</span>
    <span class="cal-canvas-main">
      <span class="cal-canvas-title">${escapeHtml(item.title)}</span>
      <span class="cal-canvas-meta">${escapeHtml(bits.join(" · "))}</span>
    </span>
    ${item.time ? `<span class="cal-row-time">${escapeHtml(item.time)}</span>` : ""}
    ${url ? `<span class="cal-canvas-open" aria-hidden="true">↗</span>` : ""}`;
  if (url) {
    return `<button type="button" class="cal-canvas-row" data-canvas-url="${escapeHtml(url)}"
      title="Open in Canvas">${inner}</button>`;
  }
  return `<div class="cal-canvas-row">${inner}</div>`;
}

function calendarFeedRowHtml(item) {
  const tone = item.kind === "birthday" ? "birthdays"
    : item.kind === "holiday" ? "holidays"
    : item.kind === "event" ? "event"
    : "feeds";
  const title = item.location ? `${item.title} · ${item.location}` : item.title;
  return `<div class="cal-feed-row" title="${escapeHtml(title)}">
    <span class="cal-feed-stripe cal-dot-${tone}"></span>
    <span class="cal-feed-title">${escapeHtml(item.title)}</span>
    ${item.isOutlook ? `<span class="cal-feed-tag">Outlook</span>` : ""}
    ${item.estimated ? `<span class="cal-feed-tag" title="Computed from the lunar cycle; the official date can differ by a day">est.</span>` : ""}
    ${item.time ? `<span class="cal-row-time">${escapeHtml(item.time)}</span>` : ""}
  </div>`;
}

function calendarAgendaHtml({ includeTasks = true } = {}) {
  const day = calendarSelected;
  const items = calendarItemsForDate(day);
  const canvas = items.filter((item) => item.kind === "canvas");
  const taskItems = includeTasks ? items.filter((item) => item.kind === "task") : [];
  const feeds = items.filter((item) => ["feed", "birthday", "holiday", "event"].includes(item.kind));

  const showOverdue = isSameDay(day, new Date());
  const overdue = showOverdue
    ? tasks.filter((task) => !task.completed && task.due_at && isOverdue(task.due_at))
    : [];

  const sections = [];
  if (overdue.length) {
    sections.push(
      calendarSectionHtml(
        "Overdue",
        "overdue",
        overdue.length,
        `<ul class="task-list cal-task-list">${overdue
          .slice()
          .sort((a, b) => String(a.due_at).localeCompare(String(b.due_at)))
          .map((task) => taskRow(task))
          .join("")}</ul>`
      )
    );
  }
  if (canvas.length) {
    sections.push(calendarSectionHtml("Canvas", "canvas", canvas.length, canvas.map(calendarCanvasRowHtml).join("")));
  }
  if (taskItems.length) {
    sections.push(
      calendarSectionHtml(
        "Tasks",
        "tasks",
        taskItems.length,
        `<ul class="task-list cal-task-list">${taskItems.map((item) => taskRow(item.task)).join("")}</ul>`
      )
    );
  }
  if (feeds.length) {
    sections.push(calendarSectionHtml("Calendars", "feeds", feeds.length, feeds.map(calendarFeedRowHtml).join("")));
  }
  if (!sections.length) {
    sections.push(`<div class="cal-empty">
      <p class="cal-empty-title">Nothing planned.</p>
      <p class="cal-empty-sub">Use quick add in the left panel — dates and tags are parsed as you type.</p>
    </div>`);
  }

  const weekday = day.toLocaleDateString(undefined, { weekday: "long" });
  const monthName = day.toLocaleDateString(undefined, { month: "long" });
  const relative = calendarRelativeLabel(day);

  return `<aside class="cal-agenda" aria-label="Agenda for ${escapeHtml(day.toDateString())}">
    <header class="cal-agenda-head">
      <div class="cal-agenda-date">
        <span class="cal-agenda-weekday">${escapeHtml(weekday)}</span>
        <span class="cal-agenda-daynum">${day.getDate()}</span>
        <span class="cal-agenda-month">${escapeHtml(monthName)}</span>
      </div>
      ${relative ? `<span class="cal-agenda-rel">${escapeHtml(relative)}</span>` : ""}
    </header>
    <div class="cal-agenda-scroll" id="calAgendaScroll">${sections.join("")}</div>
    <form class="cal-quick-add" id="calQuickAdd">
      <input type="text" class="cal-quick-input" id="calQuickInput" autocomplete="off"
        placeholder="Add task for ${escapeHtml(day.toLocaleDateString(undefined, { month: "short", day: "numeric" }))}…"
        value="${escapeHtml(calendarDraft)}" aria-label="New task for the selected day" />
      <button type="submit" class="btn-primary cal-quick-save" aria-label="Add task">+</button>
    </form>
  </aside>`;
}

// ---------- Render ----------

function calendarVisibleDays() {
  if (calendarMode === "day") return [calendarSelected];
  if (calendarMode === "week") {
    const start = startOfCalendarWeek(calendarSelected);
    return Array.from({ length: 7 }, (_, i) => addCalendarDays(start, i));
  }
  const start = startOfCalendarWeek(calendarMonth);
  return Array.from({ length: 42 }, (_, i) => addCalendarDays(start, i));
}

function calendarIsPhoneLayout() {
  return typeof window !== "undefined" && window.innerWidth <= 780;
}

/** What the event popup shows under the title. */
function calendarItemDescription(item) {
  if (!item) return "";
  if (item.task && item.task.notes) return String(item.task.notes).replace(/\s+/g, " ").trim();
  if (item.kind === "event") {
    const ev = item.customEvent || {};
    const note = String(ev.notes || "").replace(/\s+/g, " ").trim();
    if (note) return note;
    const saved = calendarLocalEventNote(item.id);
    const savedNote = String(saved.notes || "").replace(/\s+/g, " ").trim();
    if (savedNote) return savedNote;
    return ev.location || "Event";
  }
  if (item.kind === "canvas") {
    const meta = item.meta || {};
    return [meta.course_name, meta.type, meta.weight != null ? `${meta.weight}%` : ""].filter(Boolean).join(" · ");
  }
  if (item.kind === "holiday") return item.estimated ? "Public holiday (estimated date)" : "Public holiday";
  if (item.kind === "birthday") return "Birthday";
  if (item.kind === "feed") return item.location || "Calendar event";
  if (item.project && item.project !== "Inbox") return item.project;
  return "";
}

const CAL_STREAM_MAX_DAYS = 150;
const CAL_STREAM_MAX_EVENTS = 60;
let calendarStreamIndex = new Map();

/** One row in the day list: time, title, a line of detail, and a tone dot. */
function calendarStreamEventHtml(item, ref) {
  const time = item.time || (item.timed ? "" : "All day");
  const desc = calendarItemDescription(item);
  const tone =
    item.kind === "birthday" ? "birthdays" : item.kind === "holiday" ? "holidays" : item.kind;
  return `<button type="button" class="cal-event" data-cal-event="${escapeHtml(ref)}">
    <span class="cal-event-time">${escapeHtml(time)}</span>
    <span class="cal-event-main">
      <span class="cal-event-title">${escapeHtml(item.title)}</span>
      ${desc ? `<span class="cal-event-desc">${escapeHtml(desc)}</span>` : ""}
    </span>
    <span class="cal-event-dot cal-dot-${tone}" aria-hidden="true"></span>
  </button>`;
}

/**
 * The agenda under the compact month grid: every day from the selected one
 * that has something on it, in order. Each new day is introduced by a rule
 * with the date in the middle, so scrolling through a day's events runs into
 * the date of the next one.
 */
function calendarDayStreamHtml() {
  const start = calendarSelected;
  calendarStreamIndex = new Map();
  const groups = [];
  let seen = 0;
  for (let i = 0; i < CAL_STREAM_MAX_DAYS && seen < CAL_STREAM_MAX_EVENTS; i += 1) {
    const day = addCalendarDays(start, i);
    const items = calendarItemsForDate(day);
    if (!items.length) continue;
    seen += items.length;
    groups.push({ day, items });
  }

  if (!groups.length) {
    return `<section class="cal-stream" aria-label="Events">
      <p class="cal-stream-empty">Nothing planned. Pick another day, or use the + button to add something.</p>
    </section>`;
  }

  const thisYear = new Date().getFullYear();
  const blocks = groups.map((group, index) => {
    const key = toLocalDateKey(group.day);
    const label = group.day.toLocaleDateString(undefined, {
      weekday: "short",
      day: "numeric",
      month: "short",
      year: group.day.getFullYear() === thisYear ? undefined : "numeric",
    });
    const events = group.items
      .map((item) => {
        const ref = `${key}:${item.id}`;
        calendarStreamIndex.set(ref, { item, day: group.day });
        return calendarStreamEventHtml(item, ref);
      })
      .join("");
    if (index === 0) {
      return `<div class="cal-stream-day" id="calStreamDay-${key}">
        <p class="cal-stream-daylabel">${escapeHtml(label)}</p>
        ${events}
      </div>`;
    }
    return `<div class="cal-stream-sep" role="separator" aria-label="${escapeHtml(label)}"><span>${escapeHtml(label)}</span></div>
      <div class="cal-stream-day" id="calStreamDay-${key}">${events}</div>`;
  });

  return `<section class="cal-stream" aria-label="Events">${blocks.join("")}</section>`;
}

function calendarBodyHtml() {
  if (calendarIsPhoneLayout() && calendarMode === "month") {
    // Phone month view: a compact grid, then the agenda for the selected day and
    // whatever comes next, instead of a full-height grid nothing fits under.
    return `<div class="cal-body cal-body-phone">${calendarMonthGridHtml()}${calendarDayStreamHtml()}</div>`;
  }
  if (calendarMode === "week") {
    return `<div class="cal-body">${calendarTimeGridHtml(calendarVisibleDays())}${calendarAgendaHtml({
      includeTasks: false,
    })}</div>`;
  }
  if (calendarMode === "day") {
    return `<div class="cal-body">${calendarTimeGridHtml([calendarSelected])}${calendarAgendaHtml({
      includeTasks: false,
    })}</div>`;
  }
  return `<div class="cal-body">${calendarMonthGridHtml()}${calendarAgendaHtml({ includeTasks: true })}</div>`;
}

function renderCalendarView() {
  const root = $("calendarView");
  if (!root) return;

  // Keep typing alive across re-renders caused by a task edit or a sync tick.
  const active = document.activeElement;
  const activeId = active && active.id ? active.id : "";
  const caret = activeId === "calQuickInput" || activeId === "calBdayName" ? active.selectionStart : null;
  const focusedCell = active && active.dataset ? active.dataset.calDate : null;

  calendarSyncEventScope();

  root.innerHTML = `<div class="cal-app${calendarDrawerOpen ? " side-open" : ""}">
    <div class="cal-drawer-backdrop" id="calDrawerBackdrop" aria-hidden="true"></div>
    ${calendarSidebarHtml()}
    <div class="cal-main">
      ${calendarToolbarHtml()}
      ${calendarBirthdaySheetHtml()}
      ${calendarEventSheetHtml()}
      ${calendarBodyHtml()}
    </div>
    <div class="cal-create-scrim" id="calCreateScrim" aria-hidden="true"></div>
    <div class="cal-create-menu" id="calCreateMenu" role="menu" aria-label="Create">
      <button type="button" class="cal-create-pill" data-cal-create="task" role="menuitem">
        <span class="cal-create-icon">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="9 11 12 14 22 4"></polyline><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"></path></svg>
        </span>
        Task
      </button>
      <button type="button" class="cal-create-pill" data-cal-create="birthday" role="menuitem">
        <span class="cal-create-icon">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 21v-8a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8"></path><path d="M4 16h16"></path><path d="M12 11V7"></path><path d="M12 3.5c1 1.2 1.5 2 1.5 2.6a1.5 1.5 0 0 1-3 0c0-.6.5-1.4 1.5-2.6z"></path></svg>
        </span>
        Birthday
      </button>
      <button type="button" class="cal-create-pill" data-cal-create="event" role="menuitem">
        <span class="cal-create-icon">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="4" width="18" height="18" rx="2" ry="2"></rect><line x1="16" y1="2" x2="16" y2="6"></line><line x1="8" y1="2" x2="8" y2="6"></line><line x1="3" y1="10" x2="21" y2="10"></line></svg>
        </span>
        Event
      </button>
      <button type="button" class="cal-create-pill" data-cal-create="note" role="menuitem">
        <span class="cal-create-icon">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline><line x1="8" y1="13" x2="16" y2="13"></line><line x1="8" y1="17" x2="13" y2="17"></line></svg>
        </span>
        Note
      </button>
    </div>
    <button type="button" class="cal-fab" id="calFabBtn" aria-label="Create" aria-haspopup="menu" aria-expanded="false">
      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line></svg>
    </button>
    <div class="cal-event-modal hidden" id="calEventModal" aria-hidden="true">
      <div class="cal-event-card" role="dialog" aria-modal="true" aria-labelledby="calEventTitle">
        <div class="cal-event-card-head">
          <span class="cal-event-card-kind" id="calEventKind"></span>
          <button type="button" class="cal-event-close" id="calEventClose" aria-label="Close">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
          </button>
        </div>
        <h2 class="cal-event-card-title" id="calEventTitle"></h2>
        <p class="cal-event-card-meta" id="calEventMeta"></p>
        <div class="cal-event-card-body" id="calEventBody">
          <label class="cal-event-notes-label" for="calEventNotes">Notes</label>
          <textarea id="calEventNotes" class="cal-event-notes" rows="4" placeholder="Write notes, links, details…"></textarea>
          <div class="cal-event-attachments-label">Images</div>
          <div id="calEventAttachments" class="cal-event-attachments"></div>
        </div>
        <div class="cal-event-card-foot">
          <button type="button" class="btn-secondary hidden" id="calEventOpenTask">Open task</button>
          <button type="button" class="btn-primary" id="calEventSave">Save</button>
        </div>
      </div>
    </div>
  </div>`;

  calendarWire(root);

  // Ask for the official holiday list for the visible year. It is cached for a
  // month, and the computed lunar dates stand in until (or unless) it arrives.
  if (calendarLayers.holidays && window.CalendarHolidays && typeof window.CalendarHolidays.refresh === "function") {
    window.CalendarHolidays.refresh(calendarMonth.getFullYear())
      .then((changed) => {
        if (changed && currentView === "calendar") renderCalendarView();
      })
      .catch(() => {});
  }

  if (caret != null) {
    const input = $(activeId);
    if (input) {
      input.focus({ preventScroll: true });
      try {
        input.setSelectionRange(caret, caret);
      } catch (_) {}
    }
  } else if (focusedCell) {
    const cell = root.querySelector(`[data-cal-date="${focusedCell}"]`);
    if (cell) cell.focus({ preventScroll: true });
  }

  loadCalendarAssessments();
}

/* ---------- Event notes page (popup) ---------- */

function calendarSetEventModal(open) {
  const modal = $("calEventModal");
  if (!modal) return;
  modal.classList.toggle("hidden", !open);
  modal.setAttribute("aria-hidden", open ? "false" : "true");
  document.body.classList.toggle("cal-event-open", !!open);
}

function calendarCreateCustomEvent(data) {
  calendarSyncEventScope();
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String((data && data.date) || ""))
    ? String(data.date)
    : toLocalDateKey(calendarSelected);
  const time = /^\d{2}:\d{2}$/.test(String((data && data.time) || "")) ? String(data.time) : "";
  const ev = {
    id: "e" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    title: String((data && data.title) || "").trim() || "New event",
    date,
    time,
    location: String((data && data.location) || "").trim(),
    notes: String((data && data.notes) || ""),
    attachments: Array.isArray(data && data.attachments) ? data.attachments : [],
    created_at: new Date().toISOString(),
    updatedAt: Date.now(),
  };
  calendarCustomEvents.push(ev);
  saveCalendarCustomEvents();
  return ev;
}

function calendarEventNotesFor(item) {
  if (!item) return { notes: "", attachments: [] };
  if (item.task) {
    return {
      notes: item.task.notes || "",
      attachments: typeof window.Attachments !== "undefined"
        ? window.Attachments.list(item.task.attachments)
        : (Array.isArray(item.task.attachments) ? item.task.attachments : []),
    };
  }
  if (item.kind === "event" && item.customEvent) {
    return {
      notes: item.customEvent.notes || "",
      attachments: typeof window.Attachments !== "undefined"
        ? window.Attachments.list(item.customEvent.attachments)
        : (Array.isArray(item.customEvent.attachments) ? item.customEvent.attachments : []),
    };
  }
  return calendarLocalEventNote(item.id);
}

function calendarOpenEvent(item, day) {
  const modal = $("calEventModal");
  if (!item || !modal) return;
  calendarActiveEvent = { item, day: day || calendarSelected };
  calendarEventDirty = false;
  const kindLabel =
    item.kind === "task" ? (item.task && item.task.project) || "Task"
    : item.kind === "canvas" ? "Canvas"
    : item.kind === "holiday" ? "Public holiday"
    : item.kind === "birthday" ? "Birthday"
    : item.kind === "event" ? "Event"
    : item.kind === "feed" ? "Calendar"
    : "Event";
  const when = [
    day || calendarSelected
      ? (day || calendarSelected).toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long" })
      : "",
    item.timed ? item.time : "All day",
  ].filter(Boolean).join(" · ");
  $("calEventKind").textContent = kindLabel;
  $("calEventTitle").textContent = item.title || "Untitled";
  $("calEventMeta").textContent = when;
  const source = calendarEventNotesFor(item);
  calendarEventAttachments = source.attachments.slice();
  const notesEl = $("calEventNotes");
  if (notesEl) {
    notesEl.value = source.notes || "";
    notesEl.oninput = () => { calendarEventDirty = true; };
  }
  const attachBox = $("calEventAttachments");
  if (attachBox && window.Attachments) {
    window.Attachments.renderEditor(
      attachBox,
      calendarEventAttachments,
      (list) => {
        calendarEventAttachments = list;
        calendarEventDirty = true;
      },
      { label: "Add image" }
    );
  }
  const openTask = $("calEventOpenTask");
  if (openTask) {
    const taskId = item.task && item.task.id ? item.task.id : "";
    openTask.classList.toggle("hidden", !taskId);
    openTask.dataset.taskId = taskId;
  }
  calendarSetEventModal(true);
}

function calendarPersistActiveEvent() {
  if (!calendarActiveEvent) return false;
  const item = calendarActiveEvent.item;
  const notesEl = $("calEventNotes");
  const notes = notesEl ? notesEl.value : "";
  const attachments = calendarEventAttachments.slice();
  if (item.task) {
    const task = tasks.find((t) => t.id === item.task.id) || item.task;
    task.notes = notes;
    task.attachments = attachments;
    if (typeof queueTaskUpdate === "function") queueTaskUpdate(task, { notes, attachments });
    if (typeof persistTasks === "function") persistTasks();
    if (currentUser && typeof syncPendingTasks === "function") {
      syncPendingTasks().catch((error) => console.warn("Failed to sync event notes:", error));
    }
  } else if (item.kind === "event" && item.customEvent) {
    const ev = calendarCustomEvents.find((entry) => entry.id === item.customEvent.id);
    if (ev) {
      ev.notes = notes;
      ev.attachments = attachments;
      ev.updatedAt = Date.now();
      saveCalendarCustomEvents();
    }
    item.customEvent.notes = notes;
    item.customEvent.attachments = attachments;
  } else {
    saveCalendarLocalEventNote(item.id, { notes, attachments });
  }
  return true;
}

function calendarCloseEventModal(save) {
  if (save !== false && calendarEventDirty) calendarPersistActiveEvent();
  calendarEventDirty = false;
  calendarActiveEvent = null;
  calendarSetEventModal(false);
  if (currentView === "calendar") renderCalendarView();
}

function calendarSaveEventAndClose() {
  calendarPersistActiveEvent();
  calendarEventDirty = false;
  calendarActiveEvent = null;
  calendarSetEventModal(false);
  if (currentView === "calendar") renderCalendarView();
}

/** Android "add event" intents and shared calendar invites land here. */
window.mizusuiteAddCalendarEventFromIntent = function (payload) {
  if (!payload) return false;
  let date = toLocalDateKey(new Date());
  let time = "";
  let allDay = !!payload.allDay;
  if (payload.start != null && payload.start !== "") {
    const start = new Date(Number(payload.start) || payload.start);
    if (!Number.isNaN(start.getTime())) {
      date = toLocalDateKey(start);
      if (!allDay) time = padCalendarNumber(start.getHours()) + ":" + padCalendarNumber(start.getMinutes());
    }
  }
  if (payload.date && /^\d{4}-\d{2}-\d{2}$/.test(String(payload.date))) date = String(payload.date);
  if (payload.time && /^\d{1,2}:\d{2}$/.test(String(payload.time))) {
    const bits = String(payload.time).split(":");
    time = padCalendarNumber(Number(bits[0])) + ":" + String(bits[1]).padStart(2, "0");
  }
  const ev = calendarCreateCustomEvent({
    title: payload.title || payload.summary || "New event",
    date,
    time,
    location: payload.location || "",
    notes: payload.description || payload.notes || "",
  });
  const day = startOfCalendarDay(new Date(date + "T00:00:00"));
  calendarSelected = day;
  calendarMonth = startOfCalendarMonth(day);
  if (typeof calendarOpen === "function") calendarOpen();
  else if (typeof switchToView === "function") switchToView("calendar", { label: "Calendar" });
  setTimeout(() => {
    const item = calendarCustomEventItemsForDate(calendarSelected).find((entry) => entry.id === "event:" + ev.id);
    if (item) calendarOpenEvent(item, calendarSelected);
  }, 0);
  return true;
};

function calendarSelectDay(day, { showMonth = true } = {}) {
  calendarSelected = startOfCalendarDay(day);
  if (showMonth && calendarMode === "month") {
    calendarMonth = startOfCalendarMonth(calendarSelected);
  }
  renderCalendarView();
}

function calendarSetMode(mode) {
  if (!["day", "week", "month"].includes(mode) || mode === calendarMode) return;
  calendarMode = mode;
  saveCalendarMode();
  if (mode === "month") calendarMonth = startOfCalendarMonth(calendarSelected);
  renderCalendarView();
}

function calendarStep(direction) {
  if (calendarMode === "month") {
    calendarMonth = new Date(calendarMonth.getFullYear(), calendarMonth.getMonth() + direction, 1);
    renderCalendarView();
    return;
  }
  const days = direction * (calendarMode === "week" ? 7 : 1);
  calendarSelected = startOfCalendarDay(addCalendarDays(calendarSelected, days));
  if (calendarMode === "month") calendarMonth = startOfCalendarMonth(calendarSelected);
  renderCalendarView();
}

function calendarGoToday() {
  const now = new Date();
  calendarSelected = startOfCalendarDay(now);
  calendarSelectedHour = now.getHours();
  calendarMonth = startOfCalendarMonth(now);
  renderCalendarView();
}

function calendarToggleSource(key) {
  if (!key) return;
  if (key.startsWith("feed:") || key === "feeds") {
    calendarLayers[key] = calendarLayers[key] === false;
    // Turning one feed back on must also re-enable the shared feeds switch.
    if (calendarLayers[key] && key !== "feeds") calendarLayers.feeds = true;
  } else {
    calendarLayers[key] = !calendarLayers[key];
  }
  saveCalendarLayers();
  renderCalendarView();
}

function calendarQuickSubmit(raw) {
  const text = String(raw || "").trim();
  if (!text) return;
  const parsed = parseSmartInput(text);
  const fallback = new Date(calendarSelected);
  fallback.setHours(Number.isFinite(calendarSelectedHour) ? calendarSelectedHour : 9, 0, 0, 0);
  const when = parsed.dueDate || fallback;
  addTask({
    title: parsed.cleanTitle || text,
    project: parsed.project || "Inbox",
    due_at: when.toISOString(),
    has_time: parsed.hasTime,
    priority: parsed.priority || 4,
    recurrence_rule: parsed.recurrence || null,
    tags: parsed.tags || [],
  });
  calendarDraft = "";
}

function calendarWire(root) {
  root.querySelectorAll("[data-cal-mode]").forEach((button) => {
    button.addEventListener("click", () => calendarSetMode(button.dataset.calMode));
  });

  const prev = $("calPrevBtn");
  if (prev) prev.addEventListener("click", () => calendarStep(-1));
  const next = $("calNextBtn");
  if (next) next.addEventListener("click", () => calendarStep(1));
  const todayBtn = $("calTodayBtn");
  if (todayBtn) todayBtn.addEventListener("click", calendarGoToday);

  const miniPrev = $("calMiniPrev");
  if (miniPrev) {
    miniPrev.addEventListener("click", () => {
      calendarMonth = new Date(calendarMonth.getFullYear(), calendarMonth.getMonth() - 1, 1);
      renderCalendarView();
    });
  }
  const miniNext = $("calMiniNext");
  if (miniNext) {
    miniNext.addEventListener("click", () => {
      calendarMonth = new Date(calendarMonth.getFullYear(), calendarMonth.getMonth() + 1, 1);
      renderCalendarView();
    });
  }

  root.querySelectorAll("[data-cal-date]").forEach((el) => {
    el.addEventListener("click", () => {
      const parts = String(el.dataset.calDate || "").split("-").map(Number);
      if (parts.length !== 3 || parts.some((n) => Number.isNaN(n))) return;
      calendarSelectDay(new Date(parts[0], parts[1] - 1, parts[2]));
      // The agenda restarts at the day just picked, so the list goes back to
      // the top while the month grid stays where it is.
      if (calendarIsPhoneLayout() && calendarMode === "month") {
        requestAnimationFrame(() => {
          const stream = document.querySelector(".cal-stream");
          if (stream) stream.scrollTop = 0;
        });
      }
    });
  });

  // Event tapped in the agenda: open it over the calendar.
  root.querySelectorAll("[data-cal-event]").forEach((button) => {
    button.addEventListener("click", () => {
      const entry = calendarStreamIndex.get(button.dataset.calEvent);
      if (entry) calendarOpenEvent(entry.item, entry.day);
    });
  });

  root.querySelectorAll("[data-cal-src]").forEach((row) => {
    row.addEventListener("click", () => calendarToggleSource(row.dataset.calSrc));
  });

  const bdayBtn = $("calBirthdayAddBtn");
  if (bdayBtn) {
    bdayBtn.addEventListener("click", () => {
      // Adding a birthday never needs the drawer: the sheet opens at the top
      // of the calendar with the selected day already filled in.
      calendarBirthdayFormOpen = true;
      calendarDrawerOpen = false;
      renderCalendarView();
      const nameInput = $("calBdayName");
      if (nameInput) {
        nameInput.focus();
        nameInput.select();
      }
    });
  }

  const bdayCancel = $("calBdayCancel");
  if (bdayCancel) {
    bdayCancel.addEventListener("click", () => {
      calendarBirthdayFormOpen = false;
      renderCalendarView();
    });
  }

  // Keep the day list honest when the month changes (no 31 February).
  const bdayMonth = $("calBdayMonth");
  const bdayDay = $("calBdayDay");
  if (bdayMonth && bdayDay) {
    bdayMonth.addEventListener("change", () => {
      const daysInMonth = new Date(calendarSelected.getFullYear(), Number(bdayMonth.value), 0).getDate();
      const keep = Math.min(Number(bdayDay.value) || 1, daysInMonth);
      const options = [];
      for (let d = 1; d <= daysInMonth; d += 1) {
        options.push(`<option value="${d}"${d === keep ? " selected" : ""}>${d}</option>`);
      }
      bdayDay.innerHTML = options.join("");
    });
  }

  const bdayForm = $("calBirthdayForm");
  if (bdayForm) {
    bdayForm.addEventListener("submit", (event) => {
      event.preventDefault();
      const nameInput = $("calBdayName");
      const name = (nameInput && nameInput.value.trim()) || "";
      const day = (bdayDay && bdayDay.value) || String(calendarSelected.getDate());
      const month = (bdayMonth && bdayMonth.value) || String(calendarSelected.getMonth() + 1);
      if (!name) {
        if (nameInput) nameInput.focus();
        return;
      }
      const prioritySelect = $("calBdayPriority");
      const tagsInput = $("calBdayTags");
      const tags = (tagsInput && tagsInput.value.trim()) || "";
      calendarBirthdays.push({
        id: `b${Date.now()}`,
        name,
        date: `${padCalendarNumber(Number(month))}-${padCalendarNumber(Number(day))}`,
        priority: prioritySelect ? Number(prioritySelect.value) || 4 : 4,
        tags,
      });
      saveCalendarBirthdays();
      calendarBirthdayFormOpen = false;
      calendarLayers.birthdays = true;
      saveCalendarLayers();
      renderCalendarView();
    });
  }

  root.querySelectorAll("[data-canvas-url]").forEach((row) => {
    row.addEventListener("click", () => {
      const url = row.dataset.canvasUrl;
      if (url) window.open(url, "_blank", "noopener,noreferrer");
    });
  });

  root.querySelectorAll("[data-cal-block-task]").forEach((block) => {
    block.addEventListener("click", (event) => {
      event.stopPropagation();
      const id = block.dataset.calBlockTask;
      if (id && typeof openTaskEdit === "function") openTaskEdit(id);
    });
  });

  root.querySelectorAll("[data-cal-block-url]").forEach((block) => {
    block.addEventListener("click", (event) => {
      event.stopPropagation();
      const url = block.dataset.calBlockUrl;
      if (url) window.open(url, "_blank", "noopener,noreferrer");
    });
  });

  // Empty space in a time column means "add something at that hour".
  root.querySelectorAll("[data-cal-col]").forEach((col) => {
    col.addEventListener("click", (event) => {
      if (event.target.closest(".cal-block")) return;
      const parts = String(col.dataset.calCol || "").split("-").map(Number);
      if (parts.length !== 3 || parts.some((n) => Number.isNaN(n))) return;
      const rect = col.getBoundingClientRect();
      const offset = Math.max(0, Math.min(rect.height - 1, event.clientY - rect.top));
      calendarSelected = new Date(parts[0], parts[1] - 1, parts[2]);
      calendarSelectedHour = Math.max(0, Math.min(23, Math.floor(offset / CAL_HOUR_PX)));
      const input = $("calQuickInput");
      if (input) {
        input.focus();
        input.select();
      }
    });
  });

  // Phone drawer: the calendars/sources panel slides in over the grid.
  const calApp = root.querySelector(".cal-app");
  const drawerBtn = $("calDrawerBtn");
  const backdrop = $("calDrawerBackdrop");
  const setDrawer = (open) => {
    calendarDrawerOpen = !!open;
    if (!calApp) return;
    calApp.classList.toggle("side-open", calendarDrawerOpen);
    if (drawerBtn) drawerBtn.setAttribute("aria-expanded", open ? "true" : "false");
  };
  if (drawerBtn) drawerBtn.addEventListener("click", () => setDrawer(!calApp.classList.contains("side-open")));
  if (backdrop) backdrop.addEventListener("click", () => setDrawer(false));

  // FAB: a short stack of create actions above the button, like a phone
  // calendar's "new" menu, instead of throwing the whole drawer at the user.
  const fab = $("calFabBtn");
  const scrim = $("calCreateScrim");
  const setCreateMenu = (open) => {
    if (!calApp) return;
    calApp.classList.toggle("create-open", !!open);
    if (fab) fab.setAttribute("aria-expanded", open ? "true" : "false");
  };
  if (fab) fab.addEventListener("click", () => setCreateMenu(!calApp.classList.contains("create-open")));
  if (scrim) scrim.addEventListener("click", () => setCreateMenu(false));

  const regionSelect = $("calHolidayRegion");
  if (regionSelect) {
    regionSelect.addEventListener("change", () => {
      const api = window.CalendarHolidays;
      if (api && typeof api.setRegion === "function") api.setRegion(regionSelect.value);
      // The holiday list is per country, so drop what we know and reload.
      renderCalendarView();
    });
  }

  const eventModal = $("calEventModal");
  if ($("calEventClose")) $("calEventClose").addEventListener("click", () => calendarCloseEventModal(true));
  if ($("calEventSave")) $("calEventSave").addEventListener("click", calendarSaveEventAndClose);
  if (eventModal) {
    eventModal.addEventListener("click", (event) => {
      if (event.target === eventModal) calendarCloseEventModal(true);
    });
  }
  if ($("calEventOpenTask")) {
    $("calEventOpenTask").addEventListener("click", (event) => {
      const id = event.currentTarget.dataset.taskId;
      calendarCloseEventModal(true);
      if (id && typeof openTaskEdit === "function") openTaskEdit(id);
    });
  }

  // New event sheet (FAB -> Event, or the default-calendar insert flow).
  const eventForm = $("calEventForm");
  if (eventForm) {
    eventForm.addEventListener("submit", (event) => {
      event.preventDefault();
      const titleInput = $("calEventTitleInput");
      const title = (titleInput && titleInput.value.trim()) || "";
      if (!title) {
        if (titleInput) titleInput.focus();
        return;
      }
      const dateInput = $("calEventDateInput");
      const timeInput = $("calEventTimeInput");
      const locInput = $("calEventLocationInput");
      const date = (dateInput && dateInput.value) || toLocalDateKey(calendarSelected);
      const ev = calendarCreateCustomEvent({
        title,
        date,
        time: (timeInput && timeInput.value) || "",
        location: (locInput && locInput.value.trim()) || "",
      });
      const parts = date.split("-").map(Number);
      if (parts.length === 3 && !parts.some((n) => Number.isNaN(n))) {
        calendarSelected = new Date(parts[0], parts[1] - 1, parts[2]);
        calendarMonth = startOfCalendarMonth(calendarSelected);
      }
      calendarEventFormOpen = false;
      calendarDrawerOpen = false;
      renderCalendarView();
      setTimeout(() => {
        const item = calendarCustomEventItemsForDate(calendarSelected).find((entry) => entry.id === "event:" + ev.id);
        if (item) calendarOpenEvent(item, calendarSelected);
      }, 0);
    });
  }
  const eventCancel = $("calEventCancel");
  if (eventCancel) {
    eventCancel.addEventListener("click", () => {
      calendarEventFormOpen = false;
      renderCalendarView();
    });
  }

  const startTaskForSelectedDay = () => {
    // Prefill the shared quick add with the day the calendar has selected.
    if (typeof DatePicker !== "undefined" && DatePicker.setValue && typeof DatePicker.formatPickerValue === "function") {
      try {
        DatePicker.setValue("quickAddDate", DatePicker.formatPickerValue(calendarSelected, false));
      } catch (_) {}
    } else {
      const input = $("quickAddDate");
      if (input && typeof toLocalDatetimeString === "function") {
        input.value = toLocalDatetimeString(calendarSelected, false);
      }
    }
    if (typeof window.openQuickAdd === "function") window.openQuickAdd();
  };

  root.querySelectorAll("[data-cal-create]").forEach((button) => {
    button.addEventListener("click", () => {
      const kind = button.dataset.calCreate;
      setCreateMenu(false);
      if (kind === "task") startTaskForSelectedDay();
      else if (kind === "event") {
        calendarEventFormOpen = true;
        calendarBirthdayFormOpen = false;
        calendarDrawerOpen = false;
        renderCalendarView();
        setTimeout(() => {
          const title = $("calEventTitleInput");
          if (title) title.focus();
        }, 60);
      } else if (kind === "birthday") {
        // The birthday form lives in the drawer and toggling it re-renders the
        // view, so keep the drawer open across that render and focus the name.
        calendarBirthdayFormOpen = true;
        calendarEventFormOpen = false;
        calendarDrawerOpen = false;
        renderCalendarView();
        setTimeout(() => {
          const name = $("calBdayName");
          if (name) name.focus();
          if (name) name.select();
        }, 80);
      } else if (kind === "note") {
        if (typeof window.openWordEditor === "function") window.openWordEditor();
      }
    });
  });

  // Android back closes the notes page, sheets, menu and drawer before leaving.
  if (!calendarBackWrapped && typeof window.handleAndroidBack === "function") {
    const previousBack = window.handleAndroidBack;
    window.handleAndroidBack = function () {
      const shell = document.querySelector(".cal-app");
      const modal = document.getElementById("calEventModal");
      if (modal && !modal.classList.contains("hidden")) {
        calendarCloseEventModal(true);
        return true;
      }
      if (calendarBirthdayFormOpen || calendarEventFormOpen) {
        calendarBirthdayFormOpen = false;
        calendarEventFormOpen = false;
        calendarDismissPanels();
        return true;
      }
      const quick = document.getElementById("quickAdd");
      if (currentView === "calendar" && quick && !quick.classList.contains("hidden")) {
        calendarDismissPanels();
        return true;
      }
      if (shell && shell.classList.contains("create-open")) {
        shell.classList.remove("create-open");
        return true;
      }
      if (shell && shell.classList.contains("side-open")) {
        shell.classList.remove("side-open");
        return true;
      }
      return previousBack.apply(this, arguments);
    };
    calendarBackWrapped = true;
  }

  const addBtn = $("calAgendaAddBtn");
  const input = $("calQuickInput");
  if (addBtn && input) addBtn.addEventListener("click", () => input.focus());
  if (input) {
    input.addEventListener("input", () => {
      calendarDraft = input.value;
    });
  }
  const form = $("calQuickAdd");
  if (form) {
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const value = (input && input.value.trim()) || "";
      if (!value) return;
      calendarQuickSubmit(value);
      if (input) input.value = "";
    });
  }
}

/**
 * A task or birthday sheet on a phone should disappear when the keyboard does
 * (or when the person backs out of it), instead of hanging around after.
 */
function calendarDismissPanels() {
  let changed = false;
  if (calendarBirthdayFormOpen) {
    calendarBirthdayFormOpen = false;
    changed = true;
  }
  if (calendarEventFormOpen) {
    calendarEventFormOpen = false;
    changed = true;
  }
  if (typeof document !== "undefined") {
    const quick = document.getElementById("quickAdd");
    if (currentView === "calendar" && quick && !quick.classList.contains("hidden")) {
      quick.classList.add("hidden");
      const input = document.getElementById("quickAddInput");
      if (input) input.blur();
      changed = true;
    }
    const active = document.activeElement;
    if (active && active.blur && ["INPUT", "TEXTAREA"].includes(active.tagName)) {
      active.blur();
    }
  }
  if (changed && currentView === "calendar") renderCalendarView();
}

if (typeof window !== "undefined") {
  let calendarViewportBase = Math.max(window.innerHeight || 0, window.visualViewport ? window.visualViewport.height : 0);
  let calendarKeyboardOpen = false;
  const onCalendarViewport = () => {
    const height = window.visualViewport ? window.visualViewport.height : (window.innerHeight || 0);
    if (!height) return;
    if (!calendarIsPhoneLayout() || currentView !== "calendar") {
      calendarViewportBase = height;
      calendarKeyboardOpen = false;
      return;
    }
    if (!calendarKeyboardOpen) {
      if (calendarViewportBase && height < calendarViewportBase - 120) {
        calendarKeyboardOpen = true;
      } else {
        calendarViewportBase = height;
      }
      return;
    }
    if (height >= calendarViewportBase - 100) {
      calendarKeyboardOpen = false;
      calendarViewportBase = height;
      calendarDismissPanels();
    }
  };
  if (window.visualViewport && window.visualViewport.addEventListener) {
    window.visualViewport.addEventListener("resize", onCalendarViewport);
  }
  window.addEventListener("resize", onCalendarViewport);
}

// ---------- Rail integration ----------

/** Open the calendar from the app rail, leaving Mail or Word first. */
function calendarOpen() {
  if (typeof mailIsOpen === "function" && mailIsOpen() && typeof mailClose === "function") {
    mailClose({ silent: true });
  }
  if (typeof window.closeWordEditor === "function" && window.WordEditor && window.WordEditor.isOpen()) {
    window.closeWordEditor();
  }
  calendarSyncEventScope();
  calendarSelected = startOfCalendarDay(calendarSelected);
  switchToView("calendar", { label: "Calendar" });
  loadCalendarAssessments({ force: true });
}

function calendarActivateRail() {
  // The Word editor sits on top and owns the rail while it is open.
  const app = document.getElementById("app");
  if (app && app.classList.contains("word-open")) return;
  if (typeof window.mizusuiteSetRailActive === "function") {
    window.mizusuiteSetRailActive("calendar");
    return;
  }
  document
    .querySelectorAll("#appRail .rail-app[data-rail-app], #wordRail .rail-app[data-rail-app]")
    .forEach((button) => {
      button.classList.toggle("active", button.dataset.railApp === "calendar");
    });
}

function calendarDeactivateRail() {
  // Leaving the calendar drops its sheets so they do not come back later.
  calendarBirthdayFormOpen = false;
  calendarEventFormOpen = false;
  calendarEventDirty = false;
  calendarActiveEvent = null;
  // Mail owns the rail while it is open; only hand the icon back to Tasks on a
  // surface where the Tasks sidebar is actually visible.
  const app = document.getElementById("app");
  if (app && app.classList.contains("mail-open")) return;
  const active = app && app.classList.contains("word-open") ? "word" : "tasks";
  if (typeof window.mizusuiteSetRailActive === "function") {
    window.mizusuiteSetRailActive(active);
    return;
  }
  document
    .querySelectorAll("#appRail .rail-app[data-rail-app], #wordRail .rail-app[data-rail-app]")
    .forEach((button) => {
      button.classList.toggle("active", button.dataset.railApp === active);
    });
}

(function calendarWireRail() {
  const start = () => {
    const railBtn = $("railCalendarBtn");
    if (railBtn) railBtn.addEventListener("click", () => calendarOpen());
    const wordRailBtn = $("wordRailCalendarBtn");
    if (wordRailBtn) wordRailBtn.addEventListener("click", () => calendarOpen());
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();

  // Arrow keys walk the calendar; D/W/M switch views. Typing keeps its own keys.
  document.addEventListener("keydown", (event) => {
    if (currentView !== "calendar") return;
    const active = document.activeElement;
    const tag = active ? active.tagName : "";
    if (["INPUT", "TEXTAREA", "SELECT"].includes(tag) || (active && active.isContentEditable)) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;

    if (event.key === "d" || event.key === "D") {
      event.preventDefault();
      calendarSetMode("day");
      return;
    }
    if (event.key === "w" || event.key === "W") {
      event.preventDefault();
      calendarSetMode("week");
      return;
    }
    if (event.key === "m" || event.key === "M") {
      event.preventDefault();
      calendarSetMode("month");
      return;
    }

    let shift = 0;
    if (event.key === "ArrowLeft") shift = -1;
    else if (event.key === "ArrowRight") shift = 1;
    else if (event.key === "ArrowUp") shift = -7;
    else if (event.key === "ArrowDown") shift = 7;
    else return;
    event.preventDefault();
    calendarSelected = startOfCalendarDay(addCalendarDays(calendarSelected, shift));
    if (calendarMode === "month") calendarMonth = startOfCalendarMonth(calendarSelected);
    renderCalendarView();
    const cell = document.querySelector(`[data-cal-date="${toLocalDateKey(calendarSelected)}"]`);
    if (cell) cell.focus({ preventScroll: true });
  });

  // Keep Canvas pulls fresh while the calendar is visible: on focus and every
  // few minutes. Both paths throttle themselves.
  window.addEventListener("focus", () => {
    if (currentView === "calendar") loadCalendarAssessments();
  });
  setInterval(() => {
    if (currentView === "calendar") loadCalendarAssessments();
  }, 4 * 60 * 1000);
})();
