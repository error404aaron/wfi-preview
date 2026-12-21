"use strict";

const by = id => document.getElementById(id);
const packetInput = by("packet");
const requiredInput = by("required");
const confirmInput = by("confirm-synthetic");

const LOCAL_DRAFT_KEY = "wfi-preview:draft:v1";
const THEME_KEY = "wfi-preview:theme";
const MAX_INPUT = 64 * 1024;

const completeSample = {
  title: "Synthetic release review (complete)",
  evidence: {
    build: { status: "complete", reference: "synthetic-build:9e1cf4d" },
    tests: "Synthetic fixture: 17 checks passed"
  }
};

const incompleteSample = {
  title: "Synthetic release review (missing evidence)",
  evidence: {
    build: { status: "complete", reference: "synthetic-build:9e1cf4d" },
    tests: { status: "pending", reference: "" }
  }
};

const adapter = window.WfiSyntheticAdapter.createSyntheticAdapter();
window.__wfiPreviewAdapter = adapter;

const memory = {
  selected: null,
  dirty: true,
  busy: false,
  uncertain: new Set(),
  waitingWorker: null,
  lastReceipt: null
};

function say(message, kind = "info") {
  const el = by("status");
  el.textContent = message;
  el.dataset.kind = kind;
}

function updateConnectionPill() {
  const pill = by("connection");
  const online = navigator.onLine;
  pill.textContent = online ? "Synthetic · Online" : "Synthetic · Offline";
  pill.dataset.offline = online ? "false" : "true";
}

function applyTheme(mode) {
  const root = document.documentElement;
  const btn = by("theme-toggle");
  if (mode === "dark" || mode === "light") {
    root.dataset.theme = mode;
    btn.textContent = mode === "dark" ? "Dark" : "Light";
  } else {
    delete root.dataset.theme;
    btn.textContent = "Auto";
  }
  try {
    if (mode === "auto") localStorage.removeItem(THEME_KEY);
    else localStorage.setItem(THEME_KEY, mode);
  } catch { /* ignore storage errors */ }
}

function initTheme() {
  let saved = "auto";
  try {
    saved = localStorage.getItem(THEME_KEY) || "auto";
  } catch { /* ignore */ }
  applyTheme(saved);
  by("theme-toggle").addEventListener("click", () => {
    const current = document.documentElement.dataset.theme || "auto";
    const next = current === "auto" ? "dark" : current === "dark" ? "light" : "auto";
    applyTheme(next);
  });
}

function restoreLocalDraft() {
  try {
    const raw = localStorage.getItem(LOCAL_DRAFT_KEY);
    if (!raw) return null;
    const record = JSON.parse(raw);
    if (typeof record?.packet === "string" && record.packet.length <= MAX_INPUT) {
      packetInput.value = record.packet;
    }
    if (typeof record?.required === "string" && record.required.length <= MAX_INPUT) {
      requiredInput.value = record.required;
    }
    return typeof record?.selectedId === "string" ? record.selectedId : null;
  } catch {
    return null;
  }
}

function rememberDraft() {
  try {
    localStorage.setItem(LOCAL_DRAFT_KEY, JSON.stringify({
      packet: packetInput.value.slice(0, MAX_INPUT),
      required: requiredInput.value.slice(0, MAX_INPUT),
      selectedId: memory.selected?.id || null
    }));
    return true;
  } catch {
    return false;
  }
}

function editorChanged() {
  memory.dirty = true;
  const saved = rememberDraft();
  paintPlan();
  if (!saved) {
    say("Local draft storage is unavailable. Copy your draft before closing.", "error");
  }
}

function syncEditor(row) {
  if (!row || !row.packet || !Array.isArray(row.required)) return;
  packetInput.value = JSON.stringify(row.packet, null, 2);
  requiredInput.value = row.required.join(", ");
  memory.dirty = false;
  rememberDraft();
}

function expiry(plan) {
  if (Number.isFinite(plan?.expiresAt)) return plan.expiresAt;
  const value = typeof plan?.expiresAt === "string" ? Date.parse(plan.expiresAt) : NaN;
  return Number.isFinite(value) ? value : null;
}

function paintPlan() {
  const row = memory.selected;
  const plan = row?.plan;
  const details = Boolean(row && plan);
  const missing = Array.isArray(plan?.missing) ? plan.missing : [];
  const stale = expiry(plan);
  const expired = stale !== null && Date.now() >= stale;
  const uncertain = row && memory.uncertain.has(row.id);
  const isUnknown = row && ["pending", "unknown", "unknown-revoked"].includes(row.state);

  by("plan-details").hidden = !details;
  by("plan-title").textContent = row ? (row.title ?? row.packet?.title ?? "Saved synthetic draft") : "Save a draft or open one from history.";

  const branchEl = by("plan-branch");
  branchEl.textContent = details ? (missing.length ? "Missing evidence" : "Ready for synthetic review") : "";
  branchEl.dataset.tone = !details ? "" : missing.length ? "warn" : "ok";

  const stateEl = by("plan-state");
  stateEl.textContent = row?.state ?? "";
  stateEl.dataset.tone = !row ? ""
    : row.state === "committed" ? "ok"
    : isUnknown ? "err"
    : row.state === "approved" ? "ok" : "";

  by("plan-expiration").textContent = stale === null ? "Not available" : new Date(stale).toLocaleString();
  by("plan-digest").textContent = plan?.digest ?? "";

  by("plan-missing").replaceChildren(...missing.map(item => {
    const li = document.createElement("li");
    li.textContent = `Missing or incomplete required evidence: ${String(item)}`;
    return li;
  }));
  by("plan-missing").hidden = missing.length === 0;

  by("plan-impact").textContent = !details
    ? "Previewing does not record a synthetic review."
    : isUnknown || uncertain
      ? "Outcome is unknown. Check status and recover any committed receipt. Do not retry."
      : row.state === "committed"
        ? "Synthetic review committed in IndexedDB. Duplicate execution is blocked; export the original receipt from History."
        : memory.dirty
          ? "The editor has unsaved changes. Save & preview a new draft before approving."
          : missing.length
            ? "Required evidence is missing or incomplete. Approval is blocked on this branch."
            : expired
              ? "This plan expired. Save a new draft if a new synthetic review is intended."
              : "Synthetic effect: append one reviewed entry and its synthetic receipt to browser IndexedDB.";

  const confirmed = Boolean(confirmInput.checked);
  const canMutate = !memory.busy && !memory.dirty && !uncertain && details && missing.length === 0 && !expired;

  by("save-draft").disabled = memory.busy;
  by("approve").disabled = !canMutate || !confirmed || row?.state !== "draft";
  by("execute").disabled = !canMutate || row?.state !== "approved";
  by("refresh-status").disabled = memory.busy || !row;
  by("refresh-history").disabled = memory.busy;
  by("export-receipt").disabled = memory.busy || !(row?.state === "committed" || uncertain || isUnknown);
  by("copy-receipt").disabled = memory.busy || !(row?.state === "committed");

  for (const id of ["packet", "required", "packet-file", "load-sample", "load-incomplete", "new-draft", "confirm-synthetic", "clear-synthetic"]) {
    by(id).disabled = memory.busy;
  }

  const receiptPreview = by("receipt-preview");
  if (memory.lastReceipt && memory.lastReceipt.id === row?.id) {
    receiptPreview.textContent = JSON.stringify(memory.lastReceipt, null, 2);
    receiptPreview.hidden = false;
  } else {
    receiptPreview.textContent = "";
    receiptPreview.hidden = true;
  }
}

function readDraftInputs() {
  if (packetInput.value.length > MAX_INPUT || requiredInput.value.length > MAX_INPUT) {
    throw new Error("The draft is too large (64 KiB max).");
  }
  let packet;
  try {
    packet = JSON.parse(packetInput.value);
  } catch {
    throw new Error("Enter a valid JSON qualification packet.");
  }
  if (!packet || Array.isArray(packet) || typeof packet.title !== "string" || !packet.title.trim()
      || !packet.evidence || typeof packet.evidence !== "object" || Array.isArray(packet.evidence)) {
    throw new Error("Provide a title and an evidence object.");
  }
  const required = [...new Set(requiredInput.value.split(",").map(key => key.trim()).filter(Boolean))];
  if (!required.length) throw new Error("Enter at least one required evidence key.");
  return { packet, required };
}

async function fetchHistory() {
  const rows = await adapter.listDrafts();
  by("history-count").textContent = `(${rows.length})`;
  by("history-list").replaceChildren(...rows.map(row => {
    const li = document.createElement("li");
    const button = document.createElement("button");
    const caption = document.createElement("span");
    const meta = document.createElement("span");
    const state = document.createElement("span");
    const branch = document.createElement("span");

    button.type = "button";
    button.className = "quiet history-item";
    button.dataset.id = row.id;
    button.setAttribute("aria-pressed", memory.selected?.id === row.id ? "true" : "false");

    caption.textContent = row.title ?? row.packet?.title ?? "Synthetic draft";
    meta.className = "history-meta";
    state.className = "history-state";
    state.textContent = row.state ?? "";
    branch.className = "history-state";
    branch.textContent = row.plan?.branch === "missing" ? "Missing evidence" : "Ready";

    meta.append(state, branch);
    button.append(caption, meta);
    li.append(button);
    return li;
  }));
  by("history-note").textContent = rows.length
    ? "Select a synthetic record to inspect its state or export its receipt."
    : "No synthetic reviews or drafts saved yet.";
}

async function checkStatus(id, loadIntoEditor) {
  const record = await adapter.getDraft(id);
  memory.selected = record;
  if (loadIntoEditor) syncEditor(record);
  if (record.state === "committed") {
    memory.uncertain.delete(id);
    memory.lastReceipt = await adapter.getReceipt(id);
  } else {
    memory.lastReceipt = null;
  }
  rememberDraft();
  return record;
}

async function guarded(work, onProblem) {
  if (memory.busy) return;
  memory.busy = true;
  paintPlan();
  try {
    await work();
  } catch (problem) {
    if (!onProblem?.(problem)) {
      say(problem?.message ?? "Unexpected synthetic workspace error.", "error");
    }
  } finally {
    memory.busy = false;
    paintPlan();
  }
}

by("packet-file").addEventListener("change", async event => {
  const input = event.currentTarget;
  const file = input.files?.[0];
  input.value = "";
  if (!file) return;
  if (file.size > MAX_INPUT) return say("Choose a JSON packet under 64 KiB.", "error");
  await guarded(async () => {
    let value;
    try {
      value = JSON.parse(await file.text());
    } catch {
      throw new Error("The selected file is not readable JSON.");
    }
    if (!value || typeof value.title !== "string" || !value.title.trim()
        || !value.evidence || typeof value.evidence !== "object" || Array.isArray(value.evidence)) {
      throw new Error("The file needs a title and an evidence object.");
    }
    packetInput.value = JSON.stringify(value, null, 2);
    if (!requiredInput.value.trim()) requiredInput.value = "build, tests";
    editorChanged();
    say("Packet imported into editor. Tap Save & preview to evaluate evidence.", "ok");
  });
});

by("load-sample").addEventListener("click", () => {
  packetInput.value = JSON.stringify(completeSample, null, 2);
  requiredInput.value = "build, tests";
  editorChanged();
  say("Complete synthetic sample loaded. Tap Save & preview.", "info");
});

by("load-incomplete").addEventListener("click", () => {
  packetInput.value = JSON.stringify(incompleteSample, null, 2);
  requiredInput.value = "build, tests";
  editorChanged();
  say("Incomplete synthetic sample loaded. Tap Save & preview to test the missing-evidence branch.", "info");
});

by("new-draft").addEventListener("click", () => {
  packetInput.value = "";
  requiredInput.value = "";
  confirmInput.checked = false;
  memory.selected = null;
  memory.lastReceipt = null;
  editorChanged();
  packetInput.focus();
  say("Started a new draft. Existing IndexedDB history is unchanged.", "info");
});

packetInput.addEventListener("input", editorChanged);
requiredInput.addEventListener("input", editorChanged);
confirmInput.addEventListener("change", paintPlan);

by("save-draft").addEventListener("click", () => guarded(async () => {
  const data = readDraftInputs();
  const record = await adapter.saveDraft(data);
  memory.selected = record;
  memory.lastReceipt = null;
  confirmInput.checked = false;
  syncEditor(record);
  await fetchHistory();
  if (record.plan.branch === "missing") {
    say(`Draft saved (${record.plan.missing.join(", ")} missing). Approval is blocked until evidence is complete.`, "info");
  } else {
    say("Draft saved and ready for synthetic approval.", "ok");
  }
}));

by("approve").addEventListener("click", () => guarded(async () => {
  const record = memory.selected;
  if (!record) return;
  const updated = await adapter.approveDraft(record.id, record.plan.digest);
  memory.selected = updated;
  await fetchHistory();
  say("Synthetic approval recorded. You can now record the synthetic entry.", "ok");
}));

by("execute").addEventListener("click", () => guarded(async () => {
  const record = memory.selected;
  if (!record) return;
  const result = await adapter.executeDraft(record.id);
  memory.selected = result.draft;
  memory.lastReceipt = result.receipt;
  await fetchHistory();
  if (result.duplicatePrevented) {
    say("Duplicate execution prevented: returned existing synthetic receipt.", "info");
  } else {
    say("Synthetic review committed in IndexedDB. Export or copy the synthetic receipt from History.", "ok");
  }
}));

by("refresh-history").addEventListener("click", () => guarded(async () => {
  await fetchHistory();
  say("Refreshed synthetic history from IndexedDB.", "info");
}));

by("refresh-status").addEventListener("click", () => guarded(async () => {
  if (!memory.selected) return;
  const record = await checkStatus(memory.selected.id, false);
  await fetchHistory();
  say(record.state === "committed"
    ? "Confirmed committed synthetic review. Original receipt is available."
    : `Current synthetic state: ${record.state}.`, "info");
}));

by("history-list").addEventListener("click", event => {
  const id = event.target.closest("button[data-id]")?.dataset.id;
  if (!id) return;
  if (memory.dirty && packetInput.value.trim()
      && !window.confirm("Open the saved packet and replace the unsaved text in the editor?")) {
    return;
  }
  void guarded(async () => {
    const record = await checkStatus(id, true);
    confirmInput.checked = false;
    await fetchHistory();
    say(`Opened saved synthetic record (${record.state}).`, "info");
  });
});

by("export-receipt").addEventListener("click", () => guarded(async () => {
  if (!memory.selected) return;
  const id = memory.selected.id;
  const receipt = await adapter.getReceipt(id);
  if (!receipt) throw new Error("No committed synthetic receipt is available for this record.");
  memory.lastReceipt = receipt;
  const blob = new Blob([JSON.stringify(receipt, null, 2) + "\n"], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `wfi-synthetic-receipt-${id.replace(/[^a-zA-Z0-9-]/g, "")}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
  say("Exported synthetic receipt JSON.", "ok");
}));

by("copy-receipt").addEventListener("click", () => guarded(async () => {
  if (!memory.selected) return;
  const receipt = await adapter.getReceipt(memory.selected.id);
  if (!receipt) throw new Error("No committed synthetic receipt is available.");
  memory.lastReceipt = receipt;
  const text = JSON.stringify(receipt, null, 2);
  if (navigator.clipboard && navigator.clipboard.writeText) {
    await navigator.clipboard.writeText(text);
    say("Copied synthetic receipt JSON to clipboard.", "ok");
  } else {
    say("Clipboard API unavailable here; receipt JSON is shown below.", "info");
  }
}));

by("clear-synthetic").addEventListener("click", () => {
  if (!window.confirm("Clear all synthetic drafts, reviews, and receipts from browser IndexedDB?")) return;
  void guarded(async () => {
    await adapter.clearAll();
    memory.selected = null;
    memory.lastReceipt = null;
    memory.dirty = true;
    confirmInput.checked = false;
    rememberDraft();
    await fetchHistory();
    say("Cleared synthetic IndexedDB store.", "info");
  });
});

document.querySelectorAll(".nav-tab").forEach(tab => {
  tab.addEventListener("click", () => {
    document.querySelectorAll(".nav-tab").forEach(el => el.setAttribute("aria-current", el === tab ? "true" : "false"));
  });
});

window.addEventListener("offline", () => { updateConnectionPill(); paintPlan(); });
window.addEventListener("online", () => { updateConnectionPill(); paintPlan(); });

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("./sw.js", { scope: "./" }).then(reg => {
    const showUpdate = worker => {
      if (!worker) return;
      memory.waitingWorker = worker;
      by("update-banner").hidden = false;
    };
    if (reg.waiting && navigator.serviceWorker.controller) {
      showUpdate(reg.waiting);
    }
    reg.addEventListener("updatefound", () => {
      const installing = reg.installing;
      if (!installing) return;
      installing.addEventListener("statechange", () => {
        if (installing.state === "installed" && navigator.serviceWorker.controller) {
          showUpdate(installing);
        }
      });
    });
  }).catch(() => { /* local drafts & IndexedDB still work without SW */ });

  let refreshing = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (refreshing) return;
    refreshing = true;
    window.location.reload();
  });
}

by("apply-update").addEventListener("click", () => {
  if (memory.waitingWorker) {
    memory.waitingWorker.postMessage({ type: "SKIP_WAITING" });
  }
});

initTheme();
updateConnectionPill();
const restoredId = restoreLocalDraft();
paintPlan();

void guarded(async () => {
  await fetchHistory();
  if (restoredId) {
    try {
      await checkStatus(restoredId, false);
      await fetchHistory();
    } catch {
      rememberDraft();
    }
  }
});
