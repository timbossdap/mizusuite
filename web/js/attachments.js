// ============================================================
// IMAGE ATTACHMENTS — shared by tasks, quick add and calendar notes
// ============================================================
// Images are stored as compressed data URLs in the item's `attachments`
// array (`{ id, name, type, dataUrl, width, height }`). Compressing keeps
// localStorage and Supabase payloads small enough to sync.
(function () {
  "use strict";

  var MAX_IMAGES = 6;
  var TARGET_CHARS = 170000;
  var MAX_DIMENSION = 1100;

  function attachmentList(value) {
    if (!Array.isArray(value)) return [];
    return value.filter(function (item) {
      return item && typeof item === "object" && typeof item.dataUrl === "string" && item.dataUrl;
    });
  }

  function newId() {
    if (globalThis.crypto && typeof globalThis.crypto.randomUUID === "function") {
      return globalThis.crypto.randomUUID();
    }
    return "img" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }

  function fileToDataUrl(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () { resolve(String(reader.result || "")); };
      reader.onerror = function () { reject(new Error("Could not read " + (file && file.name ? file.name : "image"))); };
      reader.readAsDataURL(file);
    });
  }

  function dataUrlToImage(dataUrl) {
    return new Promise(function (resolve, reject) {
      var img = new Image();
      img.onload = function () { resolve(img); };
      img.onerror = function () { reject(new Error("Could not load image")); };
      img.src = dataUrl;
    });
  }

  function drawCompressed(img, width, height, quality) {
    var canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(width));
    canvas.height = Math.max(1, Math.round(height));
    var ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas unavailable");
    // JPEG has no alpha; paint white so transparent PNGs do not turn black.
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/jpeg", quality);
  }

  /**
   * Converts a picked image into a small data-URL attachment. Falls back to the
   * original file data URL when canvas/image decoding is unavailable.
   */
  function readImage(file) {
    if (!file) return Promise.reject(new Error("No image selected"));
    var rawName = file.name || "image";
    return fileToDataUrl(file).then(function (raw) {
      if (typeof document === "undefined" || typeof Image !== "function") {
        return { id: newId(), name: rawName, type: file.type || "image/jpeg", dataUrl: raw };
      }
      return dataUrlToImage(raw).then(function (img) {
        var scale = Math.min(1, MAX_DIMENSION / Math.max(img.naturalWidth || img.width, img.naturalHeight || img.height, 1));
        var width = Math.max(1, Math.round((img.naturalWidth || img.width) * scale));
        var height = Math.max(1, Math.round((img.naturalHeight || img.height) * scale));
        var quality = 0.78;
        var dataUrl = "";
        try {
          dataUrl = drawCompressed(img, width, height, quality);
          var attempts = 0;
          while (dataUrl.length > TARGET_CHARS && attempts < 5) {
            attempts += 1;
            if (width > 560 || height > 560) {
              width = Math.max(1, Math.round(width * 0.78));
              height = Math.max(1, Math.round(height * 0.78));
            } else {
              quality = Math.max(0.42, quality - 0.1);
            }
            dataUrl = drawCompressed(img, width, height, quality);
          }
        } catch (_) {
          dataUrl = raw;
        }
        return {
          id: newId(),
          name: rawName,
          type: "image/jpeg",
          dataUrl: dataUrl,
          width: width,
          height: height,
        };
      }).catch(function () {
        return { id: newId(), name: rawName, type: file.type || "image/jpeg", dataUrl: raw };
      });
    });
  }

  /* ---------- Lightbox ---------- */

  function openViewer(attachment) {
    if (!attachment || !attachment.dataUrl || typeof document === "undefined") return;
    var old = document.getElementById("attachmentViewer");
    if (old) old.remove();
    var overlay = document.createElement("div");
    overlay.id = "attachmentViewer";
    overlay.className = "attachment-viewer";
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("aria-modal", "true");
    overlay.innerHTML =
      '<button type="button" class="attachment-viewer-close" aria-label="Close">✕</button>' +
      '<img alt="" />';
    var img = overlay.querySelector("img");
    img.src = attachment.dataUrl;
    img.alt = attachment.name || "Image";
    var close = function () {
      overlay.remove();
      document.removeEventListener("keydown", onKey);
    };
    var onKey = function (event) {
      if (event.key === "Escape") close();
    };
    overlay.addEventListener("click", function (event) {
      if (event.target === overlay || event.target.classList.contains("attachment-viewer-close")) close();
    });
    document.addEventListener("keydown", onKey);
    document.body.appendChild(overlay);
  }

  /* ---------- Editor widget ---------- */

  function renderEditor(container, initial, onChange, options) {
    if (!container) return;
    options = options || {};
    var maxImages = options.max != null ? options.max : MAX_IMAGES;
    var label = options.label || "Add image";
    var list = attachmentList(initial);
    container.classList.add("attachment-editor");
    container.innerHTML = "";

    function emit() {
      if (typeof onChange === "function") onChange(list.slice());
    }

    function render() {
      container.innerHTML = "";
      if (list.length) {
        var grid = document.createElement("div");
        grid.className = "attachment-grid";
        list.forEach(function (att, index) {
          var figure = document.createElement("figure");
          figure.className = "attachment-thumb";
          var img = document.createElement("img");
          img.src = att.dataUrl;
          img.alt = att.name || "Attached image";
          img.loading = "lazy";
          img.addEventListener("click", function () { openViewer(att); });
          var remove = document.createElement("button");
          remove.type = "button";
          remove.className = "attachment-remove";
          remove.setAttribute("aria-label", "Remove " + (att.name || "image"));
          remove.textContent = "✕";
          remove.addEventListener("click", function (event) {
            event.stopPropagation();
            list.splice(index, 1);
            render();
            emit();
          });
          figure.append(img, remove);
          grid.appendChild(figure);
        });
        container.appendChild(grid);
      }
      var row = document.createElement("div");
      row.className = "attachment-actions";
      var add = document.createElement("button");
      add.type = "button";
      add.className = "attachment-add-btn";
      add.innerHTML =
        '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">' +
        '<rect x="3" y="3" width="18" height="18" rx="3"></rect>' +
        '<circle cx="8.5" cy="8.5" r="1.5"></circle>' +
        '<polyline points="21 15 16 10 5 21"></polyline></svg>' +
        "<span></span>";
      add.querySelector("span").textContent = label;
      add.disabled = list.length >= maxImages;
      var input = document.createElement("input");
      input.type = "file";
      input.accept = "image/*";
      input.multiple = maxImages > 1;
      input.className = "attachment-file-input";
      input.addEventListener("change", function () {
        var files = Array.prototype.slice.call(input.files || []).slice(0, Math.max(0, maxImages - list.length));
        if (!files.length) return;
        add.disabled = true;
        var chain = Promise.resolve();
        files.forEach(function (file) {
          chain = chain.then(function () {
            return readImage(file).then(function (att) {
              if (list.length < maxImages) list.push(att);
            }).catch(function (error) {
              console.warn("Image attach failed:", error);
            });
          });
        });
        chain.then(function () {
          render();
          emit();
        });
      });
      add.addEventListener("click", function () { input.click(); });
      row.appendChild(add);
      row.appendChild(input);
      if (list.length >= maxImages) {
        var hint = document.createElement("span");
        hint.className = "attachment-limit";
        hint.textContent = "Up to " + maxImages + " images";
        row.appendChild(hint);
      }
      container.appendChild(row);
    }

    render();
    // Returning the live list lets callers read it synchronously before emit.
    return list;
  }

  window.Attachments = {
    MAX_IMAGES: MAX_IMAGES,
    list: attachmentList,
    readImage: readImage,
    renderEditor: renderEditor,
    openViewer: openViewer,
  };
})();
