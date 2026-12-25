/* Popup: renders the account list and dispatches actions to the service worker. */

const t = (key, ...subs) => chrome.i18n.getMessage(key, subs.map(String)) || key;

const $ = (id) => document.getElementById(id);
const listEl = $("list");
const emptyEl = $("empty");
const statusEl = $("status");

let busy = false;

/** Fills the static HTML from _locales/. */
function localizeDom() {
  document.documentElement.lang = chrome.i18n.getUILanguage();
  for (const el of document.querySelectorAll("[data-i18n]")) {
    el.textContent = t(el.dataset.i18n);
  }
  for (const el of document.querySelectorAll("[data-i18n-title]")) {
    el.title = t(el.dataset.i18nTitle);
  }
}

function send(type, payload = {}) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage({ type, ...payload }, (res) => {
      if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
      if (!res?.ok) return reject(new Error(res?.error || t("errUnknown")));
      resolve(res.data);
    });
  });
}

function notify(message, ok = false) {
  statusEl.textContent = message;
  statusEl.classList.toggle("ok", ok);
  statusEl.hidden = !message;
}

function initials(account) {
  const source = account.label || account.name || account.email || "?";
  return source
    .split(/[\s@._-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0].toUpperCase())
    .join("");
}

/** A personal workspace is named "<e-mail>'s Organization": it only repeats the e-mail, so it is not shown. */
function orgRepeatsEmail(account) {
  return Boolean(account.org && account.email && account.org.toLowerCase().includes(account.email.toLowerCase()));
}

function subtitle(account) {
  const bits = [];
  if (account.email && account.email !== account.label) bits.push(account.email);
  if (account.org && account.org !== account.name && !orgRepeatsEmail(account)) bits.push(account.org);
  if (!bits.length && account.savedAt) {
    const date = new Date(account.savedAt).toLocaleDateString(chrome.i18n.getUILanguage());
    bits.push(t("savedOn", date));
  }
  return bits.join(" · ");
}

function render(state) {
  listEl.replaceChildren();
  emptyEl.hidden = state.accounts.length > 0;
  $("remove-all").hidden = state.accounts.length === 0;

  for (const account of state.accounts) {
    const isActive = account.id === state.activeId;

    const li = document.createElement("li");
    li.className = `item${isActive ? " active" : ""}`;
    li.style.setProperty("--profile", account.color || "#d97757");
    li.title = isActive ? t("titleActive") : t("titleSwitch", account.label);

    const avatar = document.createElement("div");
    avatar.className = "avatar";
    avatar.style.background = account.color || "#d97757";
    avatar.textContent = initials(account);

    const info = document.createElement("div");
    info.className = "info";
    const name = document.createElement("div");
    name.className = "name";
    name.textContent = account.label || account.name;
    const sub = document.createElement("div");
    sub.className = "sub";
    sub.textContent = subtitle(account);
    info.append(name, sub);

    const actions = document.createElement("div");
    actions.className = "actions";

    const renameBtn = document.createElement("button");
    renameBtn.className = "icon-btn";
    renameBtn.textContent = "✎";
    renameBtn.title = t("titleEdit");
    renameBtn.addEventListener("click", async (e) => {
      e.stopPropagation();
      const result = await openModal({
        title: t("titleEdit"),
        okLabel: t("btnSave"),
        edit: { name: account.label || account.name || "", color: account.color }
      });
      if (result) await run(() => send("update", { id: account.id, label: result.name, color: result.color }));
    });

    const removeBtn = document.createElement("button");
    removeBtn.className = "icon-btn";
    removeBtn.textContent = "🗑";
    removeBtn.title = t("titleRemove");
    removeBtn.addEventListener("click", async (e) => {
      e.stopPropagation();
      const ok = await openModal({
        title: t("titleRemove"),
        text: t("confirmRemove", account.label || account.name),
        okLabel: t("btnDelete"),
        danger: true
      });
      if (ok) await run(() => send("remove", { id: account.id }));
    });

    actions.append(renameBtn, removeBtn);
    li.dataset.id = account.id;
    li.draggable = true;
    const grip = document.createElement("span");
    grip.className = "grip";
    grip.title = t("titleDrag");
    li.append(grip);

    li.append(avatar, info);

    if (!isActive) {
      li.addEventListener("click", () =>
        run(async () => {
          const next = await send("switchTo", { id: account.id });
          notify(t("okSwitched", account.label), true);
          return next;
        })
      );
    }

    li.append(actions);

    if (isActive) {
      // last, so the badge sits at the right edge; the (hover-only) buttons appear to its left
      const badge = document.createElement("span");
      badge.className = "badge";
      badge.textContent = t("badgeActive");
      li.append(badge);
    }

    listEl.append(li);
  }
}

/** Wraps an action: double-click lock, re-render, error reporting. */
async function run(action) {
  if (busy) return;
  busy = true;
  document.querySelectorAll("button").forEach((b) => (b.disabled = true));
  try {
    const state = await action();
    if (state?.accounts) render(state);
    else await load();
  } catch (err) {
    notify(err.message);
  } finally {
    busy = false;
    document.querySelectorAll("button").forEach((b) => (b.disabled = false));
  }
}

async function load() {
  const { state, loggedIn } = await send("getState");
  render(state);
  if (!loggedIn && state.accounts.length) notify(t("warnNoSession"));
  return state;
}

localizeDom();

$("add").addEventListener("click", () =>
  run(async () => {
    const state = await send("addCurrent");
    notify(t("okSaved"), true);
    return state;
  })
);

$("refresh").addEventListener("click", () =>
  run(async () => {
    const state = await send("refreshActive");
    notify(t("okRefreshed"), true);
    return state;
  })
);

$("fresh").addEventListener("click", () =>
  run(async () => {
    const state = await send("freshSession");
    notify(t("okFresh"), true);
    return state;
  })
);

$("open-claude").addEventListener("click", () => send("openClaude").then(() => window.close()));

/* ------------------------------------------------------- import / export --- */

const importFileEl = $("import-file");
const MAX_IMPORT_BYTES = 20 * 1024 * 1024;
const inTab = location.hash === "#tab";
// Firefox closes the toolbar popup when a file picker opens, so Import runs in a tab there.
const needsTabForImport = navigator.userAgent.includes("Firefox/") && !inTab;

if (inTab) document.documentElement.classList.add("in-tab");

function downloadJson(data, filename) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

const footerEl = document.querySelector("footer");
const pwEl = $("pw");
const pwInput = $("pw-input");
const pwRepeat = $("pw-repeat");
let pwResolve = null;

/** Shows the password panel in place of the buttons; resolves with the password, or null if cancelled. */
function askPassword({ label, repeat }) {
  $("pw-label").textContent = label;
  pwInput.value = "";
  pwRepeat.value = "";
  pwRepeat.hidden = !repeat;
  pwRepeat.placeholder = t("pwRepeatLabel");
  pwRepeat.setAttribute("aria-label", t("pwRepeatLabel"));
  footerEl.hidden = true;
  pwEl.hidden = false;
  pwInput.focus();
  return new Promise((resolve) => {
    pwResolve = resolve;
  });
}

function closePassword(value) {
  pwEl.hidden = true;
  footerEl.hidden = false;
  pwInput.value = "";
  pwRepeat.value = "";
  const resolve = pwResolve;
  pwResolve = null;
  resolve?.(value);
}

$("pw-ok").addEventListener("click", () => {
  const value = pwInput.value;
  if (!pwRepeat.hidden) {
    if (value && value.length < 8) return notify(t("errPasswordShort"));
    if (value !== pwRepeat.value) return notify(t("errPasswordMismatch"));
  }
  notify("");
  closePassword(value);
});

$("pw-cancel").addEventListener("click", () => {
  notify("");
  closePassword(null);
});

pwEl.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    $("pw-ok").click();
  } else if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation();
    $("pw-cancel").click();
  }
});

$("export").addEventListener("click", async () => {
  closeMenu();
  if (busy) return;
  const password = await askPassword({ label: t("pwExportLabel"), repeat: true });
  if (password === null) return;
  // Without a password the file holds the cookies in plain text: make that a conscious choice.
  if (!password) {
    const proceed = await openModal({
      title: t("titleExportPlain"),
      text: t("confirmExport"),
      okLabel: t("btnOk"),
      danger: true
    });
    if (!proceed) return;
  }

  await run(async () => {
    const data = await send("exportAccounts", { password });
    const day = new Date().toISOString().slice(0, 10);
    downloadJson(data, `claude-switch-account-${day}.json`);
    const { state } = await send("getState");
    notify(t(password ? "okExportedEncrypted" : "okExported", state.accounts.length), true);
    return state;
  });
});

/** Parses the export text, asks for the password when it is encrypted, and imports. */
async function importFromText(text) {
  let data;
  try {
    if (text.length > MAX_IMPORT_BYTES) throw new Error("too large");
    data = JSON.parse(text);
  } catch {
    notify(t("errImportInvalid"));
    return;
  }

  let password = "";
  if (data?.encrypted === true) {
    password = await askPassword({ label: t("pwImportLabel"), repeat: false });
    if (password === null) return;
  }

  await run(async () => {
    const state = await send("importAccounts", { data, password });
    const { added, updated, skipped } = state.importResult;
    notify(t("okImported", added, updated, skipped), true);
    return state;
  });
}

$("import").addEventListener("click", async () => {
  closeMenu();
  if (!needsTabForImport) {
    importFileEl.click();
    return;
  }
  // Firefox closes the toolbar popup when a file picker opens: paste the text here instead,
  // or (second choice) pick the file in a tab.
  const result = await openModal({
    title: t("titleImport"),
    okLabel: t("btnDoImport"),
    paste: { label: t("labelImportPaste"), fileLabel: t("btnChooseFile") }
  });
  if (!result) return;
  if (result.file) {
    chrome.tabs.create({ url: chrome.runtime.getURL("popup.html#tab") });
    window.close();
    return;
  }
  await importFromText(result.text);
});

importFileEl.addEventListener("change", async () => {
  const file = importFileEl.files?.[0];
  importFileEl.value = "";
  if (!file) return;
  if (file.size > MAX_IMPORT_BYTES) {
    notify(t("errImportInvalid"));
    return;
  }
  await importFromText(await file.text());
});

/* ------------------------------------------------------ drag to reorder --- */

let dragged = null;
let orderBefore = [];

const currentOrder = () => [...listEl.querySelectorAll(".item")].map((el) => el.dataset.id);

/** The first other item whose vertical midpoint is below the pointer (null = drop at the end). */
function itemAfter(y) {
  const others = [...listEl.querySelectorAll(".item:not(.dragging)")];
  return others.find((el) => {
    const box = el.getBoundingClientRect();
    return y < box.top + box.height / 2;
  }) || null;
}

listEl.addEventListener("dragstart", (e) => {
  const item = e.target instanceof Element ? e.target.closest(".item") : null;
  if (!item || busy) {
    e.preventDefault();
    return;
  }
  dragged = item;
  orderBefore = currentOrder();
  e.dataTransfer.effectAllowed = "move";
  e.dataTransfer.setData("text/plain", item.dataset.id); // Firefox does not start a drag without data
  requestAnimationFrame(() => dragged === item && item.classList.add("dragging"));
});

listEl.addEventListener("dragover", (e) => {
  if (!dragged) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = "move";
  const next = itemAfter(e.clientY);
  if (next) {
    if (dragged.nextElementSibling !== next) listEl.insertBefore(dragged, next);
  } else if (listEl.lastElementChild !== dragged) {
    listEl.append(dragged);
  }
});

listEl.addEventListener("drop", (e) => {
  if (dragged) e.preventDefault();
});

listEl.addEventListener("dragend", async () => {
  if (!dragged) return;
  dragged.classList.remove("dragging");
  dragged = null;

  const ids = currentOrder();
  if (ids.join() === orderBefore.join()) return;

  await run(async () => {
    try {
      return await send("reorder", { ids });
    } catch (err) {
      await load(); // put the list back in sync with what is actually saved
      throw err;
    }
  });
});

/* ------------------------------------------------------------------ menu --- */

const menuBtn = $("menu-btn");
const menuEl = $("menu");

function menuIcon() {
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  for (const [k, v] of Object.entries({ viewBox: "0 0 16 16", width: "14", height: "14", "aria-hidden": "true" })) svg.setAttribute(k, v);
  for (const cx of [3, 8, 13]) {
    const dot = document.createElementNS(NS, "circle");
    for (const [k, v] of Object.entries({ cx, cy: "8", r: "1.4", fill: "currentColor" })) dot.setAttribute(k, v);
    svg.append(dot);
  }
  return svg;
}

menuBtn.replaceChildren(menuIcon());
menuBtn.title = t("titleMenu");
menuBtn.setAttribute("aria-label", t("titleMenu"));

function closeMenu() {
  if (menuEl.hidden) return;
  menuEl.hidden = true;
  menuBtn.setAttribute("aria-expanded", "false");
}

function openMenu() {
  menuEl.hidden = false;
  menuBtn.setAttribute("aria-expanded", "true");
  menuEl.querySelector(".menu-item:not([hidden]):not(:disabled)")?.focus();
}

menuBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  if (menuEl.hidden) openMenu();
  else closeMenu();
});

document.addEventListener("click", (e) => {
  if (!menuEl.hidden && !menuEl.contains(e.target) && e.target !== menuBtn) closeMenu();
});

menuEl.addEventListener("keydown", (e) => {
  const items = [...menuEl.querySelectorAll(".menu-item:not([hidden]):not(:disabled)")];
  const at = items.indexOf(document.activeElement);
  if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation();
    closeMenu();
    menuBtn.focus();
  } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    items[(at + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
  } else if (e.key === "Tab") {
    closeMenu();
  }
});

/* --------------------------------------------------------------- dialogs --- */

// Native confirm() / prompt() are unreliable in extension popups (Firefox may show nothing and
// freeze the popup), so confirmations and the edit form are drawn inside the popup itself.

const PROFILE_COLORS = [
  "#d97757", "#c2687f", "#c9a227", "#5fa87c",
  "#4f8fc0", "#6a9fb5", "#8a7bbd", "#a2795d"
];

const modalEl = $("modal");
const modalName = $("modal-name");
let modalResolve = null;
let modalEdit = false;
let modalPaste = false;
const modalPasteText = $("modal-paste-text");
let modalColor = null;
let modalOpener = null;

function renderSwatches() {
  const box = $("modal-colors");
  box.replaceChildren();
  const colors = PROFILE_COLORS.includes(modalColor) || !modalColor ? PROFILE_COLORS : [modalColor, ...PROFILE_COLORS];
  for (const color of colors) {
    const swatch = document.createElement("button");
    swatch.type = "button";
    swatch.className = "swatch";
    swatch.style.background = color;
    swatch.setAttribute("role", "radio");
    swatch.setAttribute("aria-checked", String(color === modalColor));
    swatch.setAttribute("aria-label", `${t("labelColor")} ${color}`);
    swatch.addEventListener("click", () => {
      modalColor = color;
      renderSwatches();
      box.querySelector('[aria-checked="true"]')?.focus();
    });
    box.append(swatch);
  }
}

/**
 * Shows the dialog. Resolves with true (confirmed), { name, color } (edit form) or null (cancelled).
 * Confirmations focus "Cancel" first so a stray Enter never deletes anything.
 */
function openModal({ title, text = "", okLabel, danger = false, edit = null, paste = null }) {
  if (modalResolve) closeModal(null);
  modalOpener = document.activeElement;
  $("modal-title").textContent = title;
  const textEl = $("modal-text");
  textEl.textContent = text;
  textEl.hidden = !text;

  modalEdit = Boolean(edit);
  modalPaste = Boolean(paste);
  $("modal-paste").hidden = !paste;
  if (paste) {
    $("modal-paste-label").textContent = paste.label;
    modalPasteText.value = "";
    modalPasteText.classList.remove("invalid");
    const choose = $("modal-choose-file");
    choose.hidden = !paste.fileLabel;
    choose.textContent = paste.fileLabel || "";
  }
  $("modal-fields").hidden = !edit;
  if (edit) {
    modalName.value = edit.name;
    modalName.classList.remove("invalid");
    modalColor = edit.color || PROFILE_COLORS[0];
    renderSwatches();
  }

  const ok = $("modal-ok");
  ok.textContent = okLabel;
  ok.classList.toggle("danger", danger);
  ok.classList.toggle("primary", !danger);

  document.documentElement.classList.add("modal-open");
  modalEl.hidden = false;
  (edit ? modalName : paste ? modalPasteText : $("modal-cancel")).focus();
  if (edit) modalName.select();
  return new Promise((resolve) => {
    modalResolve = resolve;
  });
}

function closeModal(value) {
  modalEl.hidden = true;
  document.documentElement.classList.remove("modal-open");
  const resolve = modalResolve;
  modalResolve = null;
  resolve?.(value);
  modalOpener?.focus?.();
}

$("modal-choose-file").addEventListener("click", () => closeModal({ file: true }));

$("modal-ok").addEventListener("click", () => {
  if (modalPaste) {
    const pasted = modalPasteText.value.trim();
    if (!pasted) {
      modalPasteText.classList.add("invalid");
      modalPasteText.focus();
      return;
    }
    return closeModal({ text: pasted });
  }
  if (!modalEdit) return closeModal(true);
  const name = modalName.value.trim();
  if (!name) {
    modalName.classList.add("invalid");
    modalName.focus();
    return;
  }
  closeModal({ name, color: modalColor });
});

$("modal-cancel").addEventListener("click", () => closeModal(null));

modalEl.addEventListener("click", (e) => {
  if (e.target === modalEl) closeModal(null); // click on the dimmed background
});

modalEl.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation();
    closeModal(null);
  } else if (e.key === "Enter" && e.target === modalName) {
    e.preventDefault();
    $("modal-ok").click();
  } else if (e.key === "Tab") {
    // keep the focus inside the dialog
    const focusable = [...modalEl.querySelectorAll("input, textarea, button")].filter((el) => !el.closest("[hidden]"));
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }
});

$("remove-all").addEventListener("click", async () => {
  closeMenu();
  if (busy) return;
  const count = listEl.children.length;
  const ok = await openModal({
    title: t("titleRemoveAll"),
    text: t("confirmRemoveAll", count),
    okLabel: t("btnDelete"),
    danger: true
  });
  if (!ok) return;
  await run(async () => {
    const state = await send("removeAll");
    notify(t("okRemovedAll"), true);
    return state;
  });
});

/* ----------------------------------------------------------------- theme --- */

const THEME_MODES = ["auto", "light", "dark"];
const themeBtn = $("theme");
let themeMode = "auto";
try {
  const saved = localStorage.getItem("cmc-theme");
  if (saved === "light" || saved === "dark") themeMode = saved;
} catch {
  // storage unavailable: automatic
}

/** Small inline icon (built with the DOM, no innerHTML): half circle = auto, sun = light, moon = dark. */
function themeIcon(mode) {
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  for (const [k, v] of Object.entries({ viewBox: "0 0 16 16", width: "14", height: "14", "aria-hidden": "true" })) {
    svg.setAttribute(k, v);
  }
  const add = (tag, attrs) => {
    const el = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    svg.append(el);
  };
  const line = { fill: "none", stroke: "currentColor", "stroke-width": "1.5", "stroke-linecap": "round" };
  if (mode === "auto") {
    add("circle", { cx: "8", cy: "8", r: "5.5", ...line });
    add("path", { d: "M8 2.5a5.5 5.5 0 0 0 0 11z", fill: "currentColor" });
  } else if (mode === "light") {
    add("circle", { cx: "8", cy: "8", r: "2.8", ...line });
    add("path", { d: "M8 1.5v1.7M8 12.8v1.7M1.5 8h1.7M12.8 8h1.7M3.4 3.4l1.2 1.2M11.4 11.4l1.2 1.2M3.4 12.6l1.2-1.2M11.4 4.6l1.2-1.2", ...line });
  } else {
    add("path", { d: "M13 9.6A5.5 5.5 0 0 1 6.4 3a5.5 5.5 0 1 0 6.6 6.6z", fill: "currentColor" });
  }
  return svg;
}

function applyTheme() {
  if (themeMode === "auto") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = themeMode;
  const label = t(`titleTheme${themeMode[0].toUpperCase()}${themeMode.slice(1)}`);
  themeBtn.replaceChildren(themeIcon(themeMode), document.createTextNode(label));
  themeBtn.title = label;
}

themeBtn.addEventListener("click", () => {
  themeMode = THEME_MODES[(THEME_MODES.indexOf(themeMode) + 1) % THEME_MODES.length];
  try {
    if (themeMode === "auto") localStorage.removeItem("cmc-theme");
    else localStorage.setItem("cmc-theme", themeMode);
  } catch {
    // not persisted, still applied for this session
  }
  applyTheme();
});

applyTheme();

load().catch((err) => notify(err.message));
