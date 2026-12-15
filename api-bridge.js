window.FEUR_API_URL = "https://script.google.com/macros/s/AKfycbyqWxynp4nUmzhEN6plk7-0bpjgnKRMXV7kSCmfrvpH_oIlBfE8RPa6R2j21vQo0Ndp/exec";

(function () {
  const CACHEABLE_READS = new Set([
    "searchLibraryHoldings",
    "fetchCurrentPatrons",
    "fetchRecentCheckouts",
    "fetchLibraryStatistics",
    "getAttendanceStatistics"
  ]);

  let jsonpCounter = 0;
  function editionStatus(state) { window.dispatchEvent(new CustomEvent("feur-api-status", {detail:{state}})); }

  function serializeFormElement(formEl) {
    return new Promise((resolve, reject) => {
      const out = {};
      const elements = Array.from(formEl.elements || []);
      let filePromise = Promise.resolve();

      elements.forEach((el) => {
        if (!el.name) return;
        if (el.type === "file" && el.files && el.files[0]) {
          const file = el.files[0];
          filePromise = new Promise((resFile, rejFile) => {
            const reader = new FileReader();
            reader.onload = () => {
              const base64 = String(reader.result || "").split(",")[1] || "";
              out.fileName = file.name;
              out.mimeType = file.type || "image/jpeg";
              out.base64Data = base64;
              resFile();
            };
            reader.onerror = () => rejFile(new Error("Failed to read image file."));
            reader.readAsDataURL(file);
          });
        } else {
          out[el.name] = el.value;
        }
      });

      filePromise.then(() => resolve(out)).catch(reject);
    });
  }

  function callViaJsonp(payloadObj, timeoutMs) {
    return new Promise((resolve, reject) => {
      const cbName = "__feurJsonp_" + Date.now() + "_" + (++jsonpCounter);
      const script = document.createElement("script");
      let done = false;

      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        cleanup();
        reject(new Error("Request timed out. Verify your /exec URL and 'Anyone' access."));
      }, timeoutMs);

      function cleanup() {
        clearTimeout(timer);
        delete window[cbName];
        if (script.parentNode) script.parentNode.removeChild(script);
      }

      window[cbName] = function (response) {
        if (done) return;
        done = true;
        cleanup();
        resolve(response);
      };

      script.onerror = function () {
        if (done) return;
        done = true;
        cleanup();
        reject(new Error("Apps Script blocked the request. Check that FEUR_API_URL ends in /exec and 'Who has access' is set to Anyone."));
      };

      const sep = window.FEUR_API_URL.indexOf("?") === -1 ? "?" : "&";
      script.src =
        window.FEUR_API_URL +
        sep +
        "callback=" +
        encodeURIComponent(cbName) +
        "&payload=" +
        encodeURIComponent(JSON.stringify(payloadObj));

      document.head.appendChild(script);
    });
  }

  async function callViaPost(payloadObj, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const res = await fetch(window.FEUR_API_URL, {
        method: "POST",
        redirect: "follow",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify(payloadObj),
        signal: controller.signal
      });
      const responseText = await res.text();

      if (!res.ok) {
        throw new Error("Apps Script returned HTTP " + res.status + ". " + responseText.slice(0, 300));
      }

      try {
        return JSON.parse(responseText);
      } catch (parseError) {
        throw new Error("Apps Script returned a non-JSON response. Check deployment access and execution logs.");
      }
    } catch (err) {
      if (err && err.name === "AbortError") {
        throw new Error("POST request timed out after " + Math.round(timeoutMs / 1000) + " seconds.");
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  function createRunner(successHandler, failureHandler, userObject) {
    return new Proxy(function () {}, {
      get(_, prop) {
        if (prop === "withSuccessHandler") {
          return (fn) => createRunner(fn, failureHandler, userObject);
        }
        if (prop === "withFailureHandler") {
          return (fn) => createRunner(successHandler, fn, userObject);
        }
        if (prop === "withUserObject") {
          return (obj) => createRunner(successHandler, failureHandler, obj);
        }

        return async function (...rawArgs) {
          const fnName = String(prop);
          const libraryKey = localStorage.getItem("FEUR_ACTIVE_LIBRARY") || "ELEMENTARY";

          if (fnName === "setActiveLibrary" && rawArgs[0]) {
            localStorage.setItem("FEUR_ACTIVE_LIBRARY", String(rawArgs[0]).toUpperCase());
          }

          const args = await Promise.all(
            rawArgs.map((arg) =>
              typeof HTMLFormElement !== "undefined" && arg instanceof HTMLFormElement
                ? serializeFormElement(arg)
                : arg
            )
          );

          const payloadObj = { fn: fnName, args, libraryKey };
          const cacheKey = "feur_cache_" + libraryKey + "_" + fnName + "_" + JSON.stringify(args);

          editionStatus("busy");
          try {
            if (!window.FEUR_API_URL || !window.FEUR_API_URL.endsWith("/exec")) {
              throw new Error("FEUR_API_URL in api-bridge.js must end with /exec.");
            }

            const serialized = JSON.stringify(payloadObj);
            // Allow Apps Script more time for spreadsheet operations and lock waits.
            // Keep the timeout consistent for JSONP and POST requests.
            const REQUEST_TIMEOUT_MS = 60000;
            const data =
              serialized.length > 1800
                ? await callViaPost(payloadObj, REQUEST_TIMEOUT_MS)
                : await callViaJsonp(payloadObj, REQUEST_TIMEOUT_MS);

            if (!data || !data.ok) {
              throw new Error((data && data.error) || "Server error");
            }

            if (fnName === "setActiveLibrary" && data.result && data.result.success) {
              localStorage.setItem(
                "FEUR_ACTIVE_LIBRARY",
                String(data.result.libraryKey || rawArgs[0] || "ELEMENTARY").toUpperCase()
              );
              Object.keys(localStorage).forEach((k) => {
                if (k.startsWith("feur_cache_")) localStorage.removeItem(k);
              });
              data.result.appUrl = window.location.origin + window.location.pathname;
            }

            const isCatalogSave =
              (fnName === "saveBookToInventory" || fnName === "updateLibraryItem") &&
              data.result &&
              data.result.success;

            if (isCatalogSave && typeof window.clearCatalogDraft === "function") {
              window.clearCatalogDraft();
            }

            if (CACHEABLE_READS.has(fnName)) {
              try { localStorage.setItem(cacheKey, JSON.stringify(data.result)); } catch (e) {}
            }

            editionStatus("success");
            if (typeof successHandler === "function") {
              successHandler(data.result, userObject);
            }

            if (isCatalogSave && typeof window.handleCatalogSaveCleanup === "function") {
              setTimeout(() => window.handleCatalogSaveCleanup(), 150);
            }

            if (fnName === "setActiveLibrary" && data.result && data.result.success) {
              setTimeout(() => {
                window.location.reload();
              }, 300);
            }
          } catch (err) {
            const message = err && err.message ? err.message : String(err);

            if (CACHEABLE_READS.has(fnName)) {
              const cached = localStorage.getItem(cacheKey);
              if (cached && typeof successHandler === "function") {
                editionStatus("cached");
                successHandler(JSON.parse(cached), userObject);
                return;
              }
            }

            editionStatus("error");
            if (typeof failureHandler === "function") {
              failureHandler(new Error(message), userObject);
            } else {
              console.error("API call failed (" + fnName + "):", message);
              if (typeof window.showToast === "function") {
                window.showToast("Connection error (" + fnName + "): " + message, "error", 6000);
              }
            }
          }
        };
      }
    });
  }

  window.google = window.google || {};
  window.google.script = window.google.script || {};
  window.google.script.run = createRunner(null, null, null);
})();

(function initCatalogLibraryAutoSync() {
  function getCurrentLibraryKey() {
    const headerSelect = document.getElementById("activeLibrarySelect");
    if (headerSelect && headerSelect.value) {
      return String(headerSelect.value).toUpperCase();
    }
    const stored = localStorage.getItem("FEUR_ACTIVE_LIBRARY");
    if (stored === "HIGH_SCHOOL" || stored === "ELEMENTARY") {
      return stored;
    }
    const indicator = document.getElementById("activeLibraryIndicator");
    if (indicator && /high\s*school/i.test(indicator.textContent || "")) {
      return "HIGH_SCHOOL";
    }
    return "ELEMENTARY";
  }

  function findCatalogLibrarySelect() {
    const byId =
      document.getElementById("bookLibraryBranch") ||
      document.getElementById("catalogLibraryBranch");
    if (byId) return byId;

    const groups = document.querySelectorAll("#tab-cataloging .form-group");
    for (const group of groups) {
      const lbl = group.querySelector("label");
      const sel = group.querySelector("select");
      if (lbl && sel && /^library$/i.test((lbl.textContent || "").trim())) {
        return sel;
      }
    }

    const selects = document.querySelectorAll("#tab-cataloging select");
    for (const sel of selects) {
      const hasBranchOption = Array.from(sel.options || []).some((opt) =>
        /elementary library|high school library/i.test(opt.text || opt.value)
      );
      if (hasBranchOption) return sel;
    }
    return null;
  }

  function syncCatalogLibraryDropdown(force) {
    const editMode = document.getElementById("bookEditMode");
    if (!force && editMode && editMode.value === "1") return;

    const select = findCatalogLibrarySelect();
    if (!select || !select.options || select.options.length === 0) return;

    const key = getCurrentLibraryKey();
    const targetLabel =
      key === "HIGH_SCHOOL" ? "High School Library" : "Elementary Library";

    const match = Array.from(select.options).find(
      (opt) =>
        opt.value === targetLabel ||
        opt.value.toUpperCase() === key ||
        (opt.text || "").trim().toLowerCase() === targetLabel.toLowerCase()
    );

    if (match && select.value !== match.value) {
      select.value = match.value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    }
  }

  window.syncCatalogLibraryDropdown = syncCatalogLibraryDropdown;
  window.findCatalogLibrarySelect = findCatalogLibrarySelect;

  function attachCatalogSyncListeners() {
    syncCatalogLibraryDropdown(false);

    const catalogingTab = document.getElementById("tab-cataloging");
    if (catalogingTab) {
      const observer = new MutationObserver((mutations) => {
        const hasNewNodes = mutations.some(
          (m) => m.addedNodes && m.addedNodes.length > 0
        );
        if (hasNewNodes) syncCatalogLibraryDropdown(false);
      });
      observer.observe(catalogingTab, { childList: true, subtree: true });
    }

    const headerSelect = document.getElementById("activeLibrarySelect");
    if (headerSelect) {
      headerSelect.addEventListener("change", () => {
        setTimeout(() => syncCatalogLibraryDropdown(false), 50);
      });
    }

    const bookForm = document.getElementById("newBookForm");
    if (bookForm) {
      bookForm.addEventListener("reset", () => {
        setTimeout(() => syncCatalogLibraryDropdown(true), 0);
      });
    }

    document.addEventListener("click", (e) => {
      const trigger = e.target.closest(
        '[onclick*="cataloging"], [onclick*="cancelCatalogEdit"]'
      );
      if (trigger) {
        setTimeout(() => syncCatalogLibraryDropdown(false), 60);
      }
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", attachCatalogSyncListeners);
  } else {
    attachCatalogSyncListeners();
  }
})();

(function initCatalogDraftAutoSave() {
  const DRAFT_PREFIX = "FEUR_CATALOG_DRAFT_";
  const EXCLUDED_IDS = new Set([
    "bookEditMode",
    "bookOriginalAccession",
    "bookTargetLibraryKey",
    "catalogLibrarySearchInput"
  ]);

  let saveTimer = null;
  let isRestoring = false;
  let hasUserChanges = false;
  let activeDraftKey = "";
  let restoreRunId = 0;

  function getLibraryKey() {
    // The saved library key is authoritative during the first page render;
    // the header selector can briefly show its HTML default before server sync.
    const stored = String(localStorage.getItem("FEUR_ACTIVE_LIBRARY") || "").trim().toUpperCase();
    if (stored === "ELEMENTARY" || stored === "HIGH_SCHOOL") return stored;

    const headerSelect = document.getElementById("activeLibrarySelect");
    const selected = String(headerSelect && headerSelect.value || "").trim().toUpperCase();
    return selected === "HIGH_SCHOOL" ? "HIGH_SCHOOL" : "ELEMENTARY";
  }

  function isEditingExistingItem() {
    const editMode = document.getElementById("bookEditMode");
    return Boolean(editMode && editMode.value === "1");
  }

  function getCurrentDraftKey() {
    const libraryKey = getLibraryKey();

    if (isEditingExistingItem()) {
      const targetLibrary = document.getElementById("bookTargetLibraryKey");
      const keyLibrary = String(targetLibrary && targetLibrary.value || libraryKey).trim().toUpperCase();
      const originalAccession = document.getElementById("bookOriginalAccession");
      const accessionInput = document.getElementById("bookAccession");
      const accession = String(
        originalAccession && originalAccession.value ||
        accessionInput && accessionInput.value ||
        ""
      ).trim();
      return accession ? DRAFT_PREFIX + keyLibrary + "_EDIT_" + encodeURIComponent(accession) : "";
    }

    return DRAFT_PREFIX + libraryKey;
  }

  function safeReadDraft(key) {
    if (!key) return null;
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || !parsed.fields || typeof parsed.fields !== "object") return null;
      return parsed;
    } catch (e) {
      console.warn("Unable to read cataloging draft:", e);
      return null;
    }
  }

  function findLatestDraftForLibrary(libraryKey) {
    const candidates = [];
    const newBookKey = DRAFT_PREFIX + libraryKey;
    const newBookDraft = safeReadDraft(newBookKey);
    if (newBookDraft) candidates.push({ key: newBookKey, draft: newBookDraft, mode: "new" });

    // Also scan accession-specific keys. This recovers edit drafts created by
    // the previous autosave release, which did not save a separate resume pointer.
    const editPrefix = DRAFT_PREFIX + libraryKey + "_EDIT_";
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (!key || !key.startsWith(editPrefix)) continue;
        const draft = safeReadDraft(key);
        if (draft) candidates.push({ key: key, draft: draft, mode: "edit" });
      }
    } catch (e) {
      console.warn("Unable to scan cataloging drafts:", e);
    }

    if (!candidates.length) return null;
    candidates.sort((a, b) => Number(b.draft.updatedAt || 0) - Number(a.draft.updatedAt || 0));
    return candidates[0];
  }

  function updateDraftStatusBadge(text) {
    const subtitle = document.getElementById("catalogingPageSubtitle");
    if (!subtitle) return;

    let badge = document.getElementById("catalogDraftStatusBadge");
    if (!text) {
      if (badge) badge.remove();
      return;
    }

    if (!badge) {
      badge = document.createElement("span");
      badge.id = "catalogDraftStatusBadge";
      badge.style.cssText =
        "display:inline-flex;align-items:center;gap:8px;margin-left:10px;padding:2px 9px;" +
        "border-radius:999px;background:#e6f4ed;color:#006633;font-size:11px;font-weight:600;";
      subtitle.appendChild(badge);
    }

    badge.innerHTML = "";
    const label = document.createElement("span");
    label.textContent = text;
    badge.appendChild(label);

    const clearBtn = document.createElement("button");
    clearBtn.type = "button";
    clearBtn.textContent = "Discard";
    clearBtn.style.cssText =
      "border:none;background:none;color:#b91c1c;font-size:11px;font-weight:700;cursor:pointer;padding:0;text-decoration:underline;";
    clearBtn.onclick = function () {
      handleCatalogSaveCleanup();
      if (typeof window.showToast === "function") {
        window.showToast("Cataloging draft discarded.", "info", 2500);
      }
    };
    badge.appendChild(clearBtn);
  }

  function collectCatalogFields(form) {
    const fields = {};
    form.querySelectorAll("input, select, textarea").forEach((el) => {
      if (!el.id || EXCLUDED_IDS.has(el.id)) return;
      if (["file", "button", "submit", "reset"].includes(el.type)) return;

      if (el.type === "checkbox" || el.type === "radio") {
        fields[el.id] = Boolean(el.checked);
      } else {
        fields[el.id] = el.value;
      }
    });
    return fields;
  }

  function saveCatalogDraft() {
    if (isRestoring || !hasUserChanges) return;
    const form = document.getElementById("newBookForm");
    if (!form) return;

    const key = getCurrentDraftKey();
    if (!key) return;

    activeDraftKey = key;
    const editing = isEditingExistingItem();
    const originalAccession = document.getElementById("bookOriginalAccession");
    const accessionInput = document.getElementById("bookAccession");
    const targetLibrary = document.getElementById("bookTargetLibraryKey");
    const accession = editing ? String(
      originalAccession && originalAccession.value || accessionInput && accessionInput.value || ""
    ).trim() : "";

    try {
      localStorage.setItem(key, JSON.stringify({
        updatedAt: Date.now(),
        mode: editing ? "edit" : "new",
        accession: accession,
        libraryKey: editing ? String(targetLibrary && targetLibrary.value || getLibraryKey()).toUpperCase() : getLibraryKey(),
        fields: collectCatalogFields(form)
      }));
      hasUserChanges = false;
      const timeStr = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      updateDraftStatusBadge("Draft auto-saved (" + timeStr + ")");
    } catch (e) {
      console.warn("Unable to save cataloging draft:", e);
      updateDraftStatusBadge("Draft could not be saved");
      if (typeof window.showToast === "function") {
        window.showToast("Cataloging draft could not be saved in this browser.", "error", 4500);
      }
    }
  }

  function scheduleSaveDraft(event) {
    if (isRestoring) return;
    const target = event && event.target;
    if (target && ["file", "button", "submit", "reset"].includes(target.type)) return;

    const key = getCurrentDraftKey();
    if (!key) return;
    activeDraftKey = key;
    hasUserChanges = true;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveCatalogDraft, 350);
  }

  function clearCatalogDraft(explicitKey) {
    clearTimeout(saveTimer);
    const key = explicitKey || activeDraftKey || getCurrentDraftKey();
    if (key) {
      try { localStorage.removeItem(key); }
      catch (e) { console.warn("Unable to clear cataloging draft:", e); }
    }
    hasUserChanges = false;
    updateDraftStatusBadge("");
  }

  function handleCatalogSaveCleanup() {
    isRestoring = true;
    try {
      clearCatalogDraft(activeDraftKey || getCurrentDraftKey());

      const editMode = document.getElementById("bookEditMode");
      const origAcc = document.getElementById("bookOriginalAccession");
      const targetLib = document.getElementById("bookTargetLibraryKey");
      const editBanner = document.getElementById("catalogEditingBanner");
      if (editMode) editMode.value = "0";
      if (origAcc) origAcc.value = "";
      if (targetLib) targetLib.value = "";
      if (editBanner) editBanner.classList.remove("active");

      const form = document.getElementById("newBookForm");
      const librarySelect = typeof window.findCatalogLibrarySelect === "function"
        ? window.findCatalogLibrarySelect() : null;
      if (form) {
        form.querySelectorAll("input, select, textarea").forEach((el) => {
          if (["button", "submit", "reset"].includes(el.type)) return;
          if (el.id === "bookAccession" || el.id === "bookCollectionType") return;
          if (librarySelect && el === librarySelect) return;
          if (el.type === "checkbox" || el.type === "radio") el.checked = false;
          else if (el.tagName === "SELECT") el.selectedIndex = 0;
          else if (el.type !== "file") el.value = "";
        });
      }

      const coverInput = document.getElementById("bookCoverUrl");
      if (coverInput) coverInput.dispatchEvent(new Event("input", { bubbles: true }));
      if (typeof window.syncCatalogLibraryDropdown === "function") window.syncCatalogLibraryDropdown(true);
      if (typeof window.handleCollectionChange === "function") window.handleCollectionChange();
    } finally {
      setTimeout(() => {
        isRestoring = false;
        activeDraftKey = "";
        hasUserChanges = false;
      }, 150);
    }
  }

  function applyFieldValue(el, value) {
    if (!el || value === undefined || value === null || el.type === "file") return;
    if (el.type === "checkbox" || el.type === "radio") el.checked = Boolean(value);
    else el.value = String(value); // Empty strings are meaningful: they may be intentional edits.
  }

  function prepareEditResume(candidate, libraryKey) {
    const draft = candidate.draft || {};
    const fields = draft.fields || {};
    let accession = String(draft.accession || "").trim();
    if (!accession && candidate.key.indexOf(DRAFT_PREFIX + libraryKey + "_EDIT_") === 0) {
      try { accession = decodeURIComponent(candidate.key.substring((DRAFT_PREFIX + libraryKey + "_EDIT_").length)); }
      catch (e) { accession = candidate.key.substring((DRAFT_PREFIX + libraryKey + "_EDIT_").length); }
    }

    const editMode = document.getElementById("bookEditMode");
    const original = document.getElementById("bookOriginalAccession");
    const targetLibrary = document.getElementById("bookTargetLibraryKey");
    const accessionInput = document.getElementById("bookAccession");
    const banner = document.getElementById("catalogEditingBanner");
    const title = document.getElementById("catalogingPageTitle");
    const subtitle = document.getElementById("catalogingPageSubtitle");
    const saveButton = document.getElementById("saveBookBtn");

    // Set edit mode before firing dependent dropdown handlers; otherwise the
    // form may asynchronously generate a new accession number over the draft.
    if (editMode) editMode.value = "1";
    if (original) original.value = accession;
    if (targetLibrary) targetLibrary.value = String(draft.libraryKey || libraryKey).toUpperCase();
    if (accessionInput && accession) accessionInput.value = accession;
    if (banner) banner.classList.add("active");
    if (title) title.textContent = "Resume Item Edit";
    if (subtitle) subtitle.textContent = "Recovered unfinished changes for accession " + (accession || "this item") + ".";
    if (saveButton) saveButton.textContent = "Save Changes";
  }

  function restoreCatalogDraft() {
    const form = document.getElementById("newBookForm");
    if (!form || isRestoring) return;

    const libraryKey = getLibraryKey();
    let candidate = null;

    if (isEditingExistingItem()) {
      const exactKey = getCurrentDraftKey();
      const exactDraft = safeReadDraft(exactKey);
      candidate = exactDraft ? { key: exactKey, draft: exactDraft, mode: "edit" } : null;
      // Keep the current item context even when there is no draft yet.
      activeDraftKey = exactKey || activeDraftKey;
    } else {
      candidate = findLatestDraftForLibrary(libraryKey);
    }

    if (!candidate) {
      updateDraftStatusBadge("");
      hasUserChanges = false;
      return;
    }

    if (candidate.mode === "edit" || candidate.draft.mode === "edit" || candidate.key.indexOf(DRAFT_PREFIX + libraryKey + "_EDIT_") === 0) {
      prepareEditResume(candidate, libraryKey);
    }

    activeDraftKey = candidate.key;
    const fields = candidate.draft.fields;
    const thisRestoreRun = ++restoreRunId;
    isRestoring = true;
    hasUserChanges = false;

    try {
      const priorityIds = ["bookCollectionType", "bookType", "bookMainGenre", "bookSection"];
      priorityIds.forEach((id) => {
        const el = document.getElementById(id);
        if (el && fields[id] !== undefined && String(fields[id]) !== "") {
          el.value = String(fields[id]);
          el.dispatchEvent(new Event("change", { bubbles: true }));
        }
      });

      setTimeout(() => {
        if (thisRestoreRun !== restoreRunId) return;

        Object.keys(fields).forEach((id) => {
          if (EXCLUDED_IDS.has(id) || priorityIds.includes(id)) return;
          applyFieldValue(document.getElementById(id), fields[id]);
        });

        // Keep the edit identity fields out of the serialized form but restore
        // them explicitly so a refreshed page can save back to the same item.
        if (candidate.mode === "edit" || candidate.draft.mode === "edit" || candidate.key.indexOf(DRAFT_PREFIX + libraryKey + "_EDIT_") === 0) {
          prepareEditResume(candidate, libraryKey);
        }

        const coverInput = document.getElementById("bookCoverUrl");
        if (coverInput && coverInput.value) coverInput.dispatchEvent(new Event("input", { bubbles: true }));

        isRestoring = false;
        hasUserChanges = false;
        const savedAt = candidate.draft.updatedAt ? new Date(candidate.draft.updatedAt) : null;
        const timeStr = savedAt && !isNaN(savedAt.getTime())
          ? savedAt.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
        updateDraftStatusBadge(timeStr ? "Draft restored (saved " + timeStr + ")" : "Draft restored");
      }, 220);
    } catch (err) {
      isRestoring = false;
      console.warn("Unable to restore cataloging draft:", err);
      updateDraftStatusBadge("Draft could not be restored");
    }
  }

  window.clearCatalogDraft = clearCatalogDraft;
  window.restoreCatalogDraft = restoreCatalogDraft;
  window.handleCatalogSaveCleanup = handleCatalogSaveCleanup;

  function bindCatalogDraftEvents() {
    const form = document.getElementById("newBookForm");
    if (!form || form.dataset.catalogDraftBound === "1") return;
    form.dataset.catalogDraftBound = "1";

    form.addEventListener("input", scheduleSaveDraft);
    form.addEventListener("change", scheduleSaveDraft);

    // Synchronous localStorage write before a tab close or refresh. This only
    // flushes a dirty form and never clears a draft on native form.reset().
    window.addEventListener("beforeunload", () => {
      if (!isRestoring && hasUserChanges) saveCatalogDraft();
    });
    window.addEventListener("pagehide", () => {
      if (!isRestoring && hasUserChanges) saveCatalogDraft();
    });

    const headerSelect = document.getElementById("activeLibrarySelect");
    if (headerSelect) headerSelect.addEventListener("change", () => setTimeout(restoreCatalogDraft, 220));

    document.addEventListener("click", (e) => {
      const trigger = e.target && e.target.closest && e.target.closest('[onclick*="cataloging"]');
      if (trigger) setTimeout(restoreCatalogDraft, 220);
    });

    // The form exists when this script is evaluated; wait until other app
    // initializers populate its dependent selects before restoring the snapshot.
    setTimeout(restoreCatalogDraft, 900);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", bindCatalogDraftEvents);
  else bindCatalogDraftEvents();
})();

(function initSpineCopyPrefixFormatter() {
  function formatSpineCopyValue(raw) {
    const isCopyInput = /copy/i.test(el.id || "");
if (!isCopyInput) return;
  }

  document.addEventListener("change", (e) => {
    const el = e.target;
    if (!el || el.tagName !== "INPUT") return;
    const isVolumeInput =
      /volume|copy/i.test(el.id || "") ||
      /c\.1,\s*v\.1/i.test(el.placeholder || "");
    if (!isVolumeInput) return;

    const formatted = formatSpineCopyValue(el.value);
    if (formatted !== el.value) {
      el.value = formatted;
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }
  });
})();
