// ============================================================
// SHARE / DEFAULT-CALENDAR ACTIONS
// ============================================================
// Android shares text or images here (ACTION_SEND) and external "add event"
// intents arrive as calendar payloads. The same code serves the PWA share
// target's ?share_title=&share_text= URL.
(function () {
  "use strict";

  function firstLine(text) {
    return String(text || "").split(/\r?\n/).map(function (line) { return line.trim(); }).filter(Boolean)[0] || "";
  }

  function openTaskView() {
    if (typeof window.closeWordEditor === "function" && window.WordEditor && window.WordEditor.isOpen()) {
      window.closeWordEditor();
    }
    if (typeof window.mailIsOpen === "function" && window.mailIsOpen() && typeof window.mailClose === "function") {
      window.mailClose({ silent: true });
    }
    if (typeof window.switchToView === "function") {
      window.switchToView("inbox", { label: "Tasks" });
    }
  }

  function handleShare(payload) {
    if (!payload) return false;
    var text = String(payload.text || payload.subject || "").trim();
    var subject = String(payload.title || "").trim();
    var url = String(payload.url || "").trim();
    var title = subject || firstLine(text) || "Shared task";
    var notesParts = [];
    if (text && text !== title) notesParts.push(text);
    if (url && url !== text) notesParts.push(url);
    var notes = notesParts.join("\n").trim();

    openTaskView();
    if (typeof window.openQuickAdd === "function") window.openQuickAdd();
    var input = document.getElementById("quickAddInput");
    if (input) {
      input.value = title;
      try { input.dispatchEvent(new Event("input", { bubbles: true })); } catch (_) {}
      input.focus();
    }
    var notesInput = document.getElementById("quickAddNotes");
    if (notesInput) notesInput.value = notes;

    var images = [];
    (Array.isArray(payload.images) ? payload.images : []).forEach(function (image) {
      var dataUrl = typeof image === "string" ? image : (image && image.dataUrl);
      if (!dataUrl || !/^data:image\//i.test(dataUrl)) return;
      images.push({
        id: "img" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
        name: (image && image.name) || "shared-image.jpg",
        type: "image/jpeg",
        dataUrl: dataUrl,
      });
    });
    if (images.length && typeof window.setQuickAddAttachments === "function") {
      window.setQuickAddAttachments(images);
    }
    return true;
  }

  function handleCalendar(payload) {
    if (typeof window.mizusuiteAddCalendarEventFromIntent === "function") {
      return window.mizusuiteAddCalendarEventFromIntent(payload);
    }
    return false;
  }

  window.mizusuiteHandleShare = handleShare;

  window.mizusuiteHandlePendingAction = function (action) {
    if (!action) return false;
    if (typeof action === "string") {
      try { action = JSON.parse(action); } catch (_) { return false; }
    }
    if (!action || typeof action !== "object") return false;
    if (action.type === "calendar" || action.type === "event") return handleCalendar(action);
    if (action.type === "share" || action.text || action.title || action.url) return handleShare(action);
    return false;
  };

  /** Reads a PWA share-target URL (?share_title=... etc.) and clears it. */
  window.mizusuiteHandleUrlAction = function () {
    try {
      var params = new URLSearchParams(window.location.search);
      var title = params.get("share_title") || params.get("shareTitle") || params.get("shareTitle");
      var text = params.get("share_text") || params.get("shareText") || params.get("shareText");
      var url = params.get("share_url") || params.get("shareUrl") || params.get("shareUrl");
      if (!title && !text && !url) return false;
      params.delete("share_title");
      params.delete("shareTitle");
      params.delete("share_text");
      params.delete("shareText");
      params.delete("share_url");
      params.delete("shareUrl");
      var query = params.toString();
      var next = window.location.pathname + (query ? "?" + query : "") + (window.location.hash || "");
      try { history.replaceState(null, "", next); } catch (_) {}
      return handleShare({ title: title || "", text: text || "", url: url || "" });
    } catch (_) {
      return false;
    }
  };
})();
