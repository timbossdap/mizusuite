/* rail-drag.js — reorder the app rail icons by dragging them.
 *
 * The rail (Tasks / Calendar / Mail / Word) is a vertical strip of buttons.
 * Press and move one of those four icons and it lifts off the rail, the gap
 * follows the pointer, and the drop order is saved to localStorage so both
 * rails (#appRail on the task page, #wordRail inside the editor) open in the
 * same order next time.
 *
 * Pointer events carry mouse, touch and pen, so this works with a finger in
 * the Android WebView as well as with a mouse on the desktop. A plain tap
 * still switches views: the click that follows a drag is swallowed.
 */
(function () {
  "use strict";

  var ORDER_KEY = "mizusuite.railOrder";
  var APPS = ["tasks", "calendar", "mail", "word"];
  var DRAG_THRESHOLD = 4; // px the pointer must travel before a mouse press becomes a drag
  var HOLD_MS = 1500; // touch bottom bar: hold this long before dragging
  var HOLD_CANCEL_MOVE = 12; // px of drift allowed while holding
  var SETTLE_MS = 200;

  var drag = null;
  var swallowClick = false;

  /* ---------- app identity ---------- */

  function appIdOf(el) {
    if (!el) return "";
    var explicit = el.getAttribute("data-rail-app");
    if (explicit && APPS.indexOf(explicit) !== -1) return explicit;
    var id = el.id || "";
    // #railTasksBtn, #wordRailCalendarBtn, ... (mail before word: the word rail
    // ids of other apps also contain "word").
    if (/tasks/i.test(id)) return "tasks";
    if (/calendar/i.test(id)) return "calendar";
    if (/mail/i.test(id)) return "mail";
    if (/word/i.test(id)) return "word";
    return "";
  }

  function isAppButton(el) {
    return !!el && el.classList && el.classList.contains("rail-app") && !!appIdOf(el);
  }

  function appButtons(rail) {
    return Array.prototype.filter.call(rail.children || [], isAppButton);
  }

  function rails() {
    return Array.prototype.slice.call(document.querySelectorAll(".app-rail"));
  }

  /** The mobile bottom bar lays the rail out as a row; the desktop rail is a column. */
  function isHorizontalRail(rail) {
    if (!rail) return false;
    try {
      var style = window.getComputedStyle(rail);
      return /^(row|row-reverse)/.test(style.flexDirection || "");
    } catch (err) {
      return false;
    }
  }

  /** Highlight the active app (or clear all app highlights when null). */
  function setRailActive(active) {
    rails().forEach(function (rail) {
      appButtons(rail).forEach(function (button) {
        button.classList.toggle("active", !!active && appIdOf(button) === active);
      });
    });
  }

  window.mizusuiteSetRailActive = setRailActive;

  /* ---------- persistence ---------- */

  function readOrder() {
    try {
      var saved = JSON.parse(localStorage.getItem(ORDER_KEY) || "[]");
      if (!Array.isArray(saved)) return [];
      return saved.filter(function (id) {
        return APPS.indexOf(id) !== -1;
      });
    } catch (err) {
      return [];
    }
  }

  function saveOrder(order) {
    try {
      localStorage.setItem(ORDER_KEY, JSON.stringify(order));
    } catch (err) {
      /* private mode: the order simply does not survive a reload */
    }
    if (window.CloudSync && typeof window.CloudSync.put === "function") {
      window.CloudSync.put("rail_order", "default", order);
    }
  }

  function applyOrder() {
    var saved = readOrder();
    if (!saved.length) return;
    rails().forEach(function (rail) {
      var items = appButtons(rail);
      if (items.length < 2) return;

      var byApp = {};
      items.forEach(function (el) {
        var id = appIdOf(el);
        if (id && !byApp[id]) byApp[id] = el;
      });

      var ordered = [];
      saved.forEach(function (id) {
        if (byApp[id]) {
          ordered.push(byApp[id]);
          delete byApp[id];
        }
      });
      // Anything the saved order does not know about keeps its DOM position at
      // the end, so a new app added later is never dropped.
      items.forEach(function (el) {
        if (ordered.indexOf(el) === -1) ordered.push(el);
      });

      var spacer = rail.querySelector(".rail-spacer");
      ordered.forEach(function (el) {
        if (spacer) rail.insertBefore(el, spacer);
        else rail.appendChild(el);
      });
    });
  }

  function orderOf(rail) {
    return appButtons(rail).map(appIdOf);
  }

  /* ---------- drag ---------- */

  function onPointerDown(event) {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.altKey) return;
    var el = event.currentTarget;
    var rail = el.closest ? el.closest(".app-rail") : null;
    if (!rail || appButtons(rail).length < 2) return;

    drag = {
      id: event.pointerId,
      el: el,
      rail: rail,
      startX: event.clientX,
      startY: event.clientY,
      lastX: event.clientX,
      lastY: event.clientY,
      horizontal: isHorizontalRail(rail),
      requiresHold: isHorizontalRail(rail),
      holdTimer: null,
      started: false,
      placeholder: null,
      rect: null,
      grabX: 0,
      grabY: 0
    };

    // On the phone bottom bar a tap switches apps, so dragging has to be
    // armed by holding the button for 1.5 seconds first.
    if (drag.requiresHold) {
      el.classList.add("rail-hold-pending");
      drag.holdTimer = setTimeout(function () {
        if (!drag || drag.el !== el || drag.started) return;
        drag.holdTimer = null;
        el.classList.remove("rail-hold-pending");
        beginDrag({ clientX: drag.lastX, clientY: drag.lastY });
        if (navigator.vibrate) {
          try {
            navigator.vibrate(16);
          } catch (err) {
            /* no haptics on this surface */
          }
        }
      }, HOLD_MS);
    }
    window.addEventListener("pointermove", onPointerMove, { passive: false });
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerCancel);
  }

  function clearHold(d) {
    if (!d) return;
    if (d.holdTimer) {
      clearTimeout(d.holdTimer);
      d.holdTimer = null;
    }
    if (d.el) d.el.classList.remove("rail-hold-pending");
  }

  function beginDrag(event) {
    var el = drag.el;
    var rect = el.getBoundingClientRect();
    drag.rect = rect;
    drag.grabX = event.clientX - rect.left;
    drag.grabY = event.clientY - rect.top;
    drag.started = true;

    var placeholder = document.createElement("div");
    placeholder.className = "rail-app rail-placeholder";
    placeholder.setAttribute("aria-hidden", "true");
    placeholder.style.width = rect.width + "px";
    placeholder.style.height = rect.height + "px";
    // The rail is a column on desktop but a row in the phone bottom bar; the
    // placeholder's flex basis must follow that axis or the gap has zero width.
    placeholder.style.flex = drag.horizontal
      ? "0 0 " + rect.width + "px"
      : "0 0 " + rect.height + "px";
    drag.rail.insertBefore(placeholder, el);
    drag.placeholder = placeholder;

    el.classList.add("rail-dragging");
    el.style.position = "fixed";
    el.style.left = rect.left + "px";
    el.style.top = rect.top + "px";
    el.style.width = rect.width + "px";
    el.style.height = rect.height + "px";
    el.style.margin = "0";
    el.style.zIndex = "120";
    el.style.pointerEvents = "none";
    el.style.transition = "none";
    el.style.transform = "translate(0px, 0px)";

    document.body.classList.add("rail-dragging");
    window.addEventListener("contextmenu", onContextMenu);
    if (!drag.requiresHold && navigator.vibrate) {
      try {
        navigator.vibrate(8);
      } catch (err) {
        /* no haptics on this surface */
      }
    }
  }

  // A long press on Android opens the context menu; a drag must not trigger it.
  function onContextMenu(event) {
    if (!drag || !drag.started) return;
    event.preventDefault();
    event.stopPropagation();
  }

  function onPointerMove(event) {
    if (!drag) return;
    drag.lastX = event.clientX;
    drag.lastY = event.clientY;

    if (!drag.started) {
      var moved = Math.abs(event.clientX - drag.startX) + Math.abs(event.clientY - drag.startY);
      if (drag.requiresHold) {
        // Moving before the hold finishes cancels the drag; it must not turn
        // an ordinary swipe into a reorder.
        if (moved > HOLD_CANCEL_MOVE) endDrag(false);
        return;
      }
      if (moved < DRAG_THRESHOLD) return;
      beginDrag(event);
    }

    event.preventDefault();
    var el = drag.el;
    el.style.transform =
      "translate(" + (event.clientX - drag.grabX - drag.rect.left) + "px, " +
      (event.clientY - drag.grabY - drag.rect.top) + "px)";

    movePlaceholder(event.clientX, event.clientY);
    autoScroll(event.clientX, event.clientY);
  }

  /* Put the gap where the pointer is, by comparing it to the middle of the
     other app buttons along the rail's axis (vertical on desktop, horizontal
     in the phone bottom bar). */
  function movePlaceholder(pointerX, pointerY) {
    var rail = drag.rail;
    var placeholder = drag.placeholder;
    var horizontal = drag.horizontal;
    var after = null;

    var others = appButtons(rail).filter(function (el) {
      return el !== drag.el;
    });

    for (var i = 0; i < others.length; i += 1) {
      var box = others[i].getBoundingClientRect();
      var before = horizontal
        ? pointerX < box.left + box.width / 2
        : pointerY < box.top + box.height / 2;
      if (before) {
        after = others[i];
        break;
      }
    }

    if (after) {
      if (placeholder.nextElementSibling !== after) rail.insertBefore(placeholder, after);
      return;
    }
    var last = others[others.length - 1];
    if (last && placeholder.previousElementSibling !== last) {
      rail.insertBefore(placeholder, last.nextSibling);
    }
  }

  function autoScroll(pointerX, pointerY) {
    var rail = drag.rail;
    if (drag.horizontal) {
      if (rail.scrollWidth <= rail.clientWidth) return;
      var hbox = rail.getBoundingClientRect();
      var hedge = 36;
      if (pointerX < hbox.left + hedge) rail.scrollLeft -= 10;
      else if (pointerX > hbox.right - hedge) rail.scrollLeft += 10;
      return;
    }
    if (rail.scrollHeight <= rail.clientHeight) return;
    var box = rail.getBoundingClientRect();
    var edge = 30;
    if (pointerY < box.top + edge) rail.scrollTop -= 9;
    else if (pointerY > box.bottom - edge) rail.scrollTop += 9;
  }

  function endDrag(commit) {
    if (!drag) return;
    var current = drag;
    drag = null;
    clearHold(current);
    window.removeEventListener("pointermove", onPointerMove);
    window.removeEventListener("pointerup", onPointerUp);
    window.removeEventListener("pointercancel", onPointerCancel);
    window.removeEventListener("contextmenu", onContextMenu);
    document.body.classList.remove("rail-dragging");

    if (!current.started) return; // a tap: let the click through

    var el = current.el;
    var first = el.getBoundingClientRect();
    var changedRail = commit && current.placeholder && current.placeholder.parentNode === current.rail;

    if (changedRail) current.rail.insertBefore(el, current.placeholder);
    else if (current.placeholder && current.placeholder.parentNode) {
      current.placeholder.parentNode.insertBefore(el, current.placeholder);
    }
    if (current.placeholder && current.placeholder.parentNode) current.placeholder.remove();

    el.classList.remove("rail-dragging");
    el.style.position = "";
    el.style.left = "";
    el.style.top = "";
    el.style.width = "";
    el.style.height = "";
    el.style.margin = "";
    el.style.zIndex = "";
    el.style.pointerEvents = "";
    el.style.transition = "";
    el.style.transform = "";

    // Settle: fly from where the finger let go into the slot it now owns.
    var last = el.getBoundingClientRect();
    var dx = first.left - last.left;
    var dy = first.top - last.top;
    if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) {
      el.style.transition = "none";
      el.style.transform = "translate(" + dx + "px, " + dy + "px)";
      requestAnimationFrame(function () {
        el.style.transition = "transform " + SETTLE_MS + "ms cubic-bezier(.2,.7,.3,1)";
        el.style.transform = "translate(0px, 0px)";
        setTimeout(function () {
          el.style.transition = "";
          el.style.transform = "";
        }, SETTLE_MS + 30);
      });
    }

    if (commit) {
      saveOrder(orderOf(current.rail));
      // Keep the other rail in step right away (Word has its own copy).
      rails().forEach(function (rail) {
        if (rail !== current.rail) {
          var order = readOrder();
          var spacer = rail.querySelector(".rail-spacer");
          order.forEach(function (id) {
            var match = appButtons(rail).filter(function (button) {
              return appIdOf(button) === id;
            })[0];
            if (match) {
              if (spacer) rail.insertBefore(match, spacer);
              else rail.appendChild(match);
            }
          });
        }
      });
    }

    // The click that ends a drag must not switch views.
    swallowClick = true;
    setTimeout(function () {
      swallowClick = false;
    }, 400);
  }

  function onPointerUp() {
    endDrag(true);
  }

  function onPointerCancel() {
    endDrag(false);
  }

  /* ---------- keyboard ---------- */

  function onKeyDown(event) {
    if (!event.altKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
    var el = event.currentTarget;
    var rail = el.closest ? el.closest(".app-rail") : null;
    if (!rail) return;

    var items = appButtons(rail);
    var index = items.indexOf(el);
    if (index === -1) return;
    var target = event.key === "ArrowUp" ? index - 1 : index + 1;
    if (target < 0 || target >= items.length) return;

    event.preventDefault();
    if (event.key === "ArrowUp") rail.insertBefore(el, items[target]);
    else rail.insertBefore(items[target], el);
    el.focus();
    saveOrder(orderOf(rail));
  }

  /* ---------- wiring ---------- */

  function wire(rail) {
    appButtons(rail).forEach(function (el) {
      el.setAttribute("draggable", "false");
      el.addEventListener("pointerdown", onPointerDown);
      el.addEventListener("keydown", onKeyDown);
      el.addEventListener("dragstart", function (event) {
        event.preventDefault();
      });
      el.addEventListener("contextmenu", function (event) {
        event.preventDefault();
      });
    });
  }

  document.addEventListener(
    "click",
    function (event) {
      if (!swallowClick) return;
      var button = event.target && event.target.closest ? event.target.closest(".rail-app") : null;
      if (!button) return;
      event.preventDefault();
      event.stopPropagation();
    },
    true
  );

  function init() {
    applyOrder();
    rails().forEach(wire);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }

  // Re-apply when the tab comes back: another tab or the Word page may have
  // reordered the rail in the meantime.
  window.addEventListener("focus", function () {
    if (!drag) applyOrder();
  });

  // If the pointer is lost (window blurred mid-drag), put the icon back.
  window.addEventListener("blur", function () {
    if (drag) endDrag(false);
  });

  window.RailDrag = { applyOrder: applyOrder, setActive: setRailActive, order: function () {
    var rail = document.getElementById("appRail");
    return rail ? orderOf(rail) : readOrder();
  } };
})();
