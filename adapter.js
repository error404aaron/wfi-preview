(function (global) {
  "use strict";

  const FIELD = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  const HEX = /^[a-f0-9]{64}$/;
  const TTL = 300_000;
  const MAX_DRAFTS = 1000;
  const FORBIDDEN = new Set(["__proto__", "constructor", "prototype"]);
  const CANDIDATE_COMMIT = "9e1cf4d137e8641414ab62bebd309c7e3f9548e2";

  class AdapterError extends Error {
    constructor(status, message) {
      super(message);
      this.name = "AdapterError";
      this.status = status;
    }
  }

  function isPlainObject(v) {
    if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
    const proto = Object.getPrototypeOf(v);
    return proto === Object.prototype || proto === null;
  }

  function isString(v, max) {
    return typeof v === "string" && v.length <= max;
  }

  function checkField(v) {
    return isString(v, 64) && FIELD.test(v) && !FORBIDDEN.has(v);
  }

  function makeUuid() {
    if (global.crypto && typeof global.crypto.randomUUID === "function") {
      return global.crypto.randomUUID();
    }
    const bytes = new Uint8Array(16);
    global.crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = [...bytes].map(b => b.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }

  async function sha256Hex(text) {
    const data = new TextEncoder().encode(text);
    const buf = await global.crypto.subtle.digest("SHA-256", data);
    return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
  }

  function normalizeInput(input) {
    if (!isPlainObject(input) || !isPlainObject(input.packet) || !Array.isArray(input.required)) {
      throw new AdapterError(400, "Provide a packet and a required evidence list.");
    }
    const { packet, required } = input;
    if (
      !isString(packet.title, 160) ||
      !packet.title.trim() ||
      !isPlainObject(packet.evidence) ||
      Object.keys(packet.evidence).length > 32 ||
      required.length < 1 ||
      required.length > 16 ||
      !required.every(checkField) ||
      new Set(required).size !== required.length
    ) {
      throw new AdapterError(400, "Use a title, at most 32 evidence fields, and 1–16 distinct required fields.");
    }
    const parsed = [];
    for (const key of Object.keys(packet.evidence).sort()) {
      const v = packet.evidence[key];
      if (!checkField(key)) throw new AdapterError(400, "Invalid evidence field.");
      if (isString(v, 1024)) {
        parsed.push([key, v.trim()]);
      } else if (v === null) {
        parsed.push([key, null]);
      } else if (
        isPlainObject(v) &&
        Object.keys(v).every(k => k === "status" || k === "reference") &&
        ["complete", "missing", "incomplete", "pending"].includes(v.status) &&
        (v.reference === undefined || isString(v.reference, 1024))
      ) {
        parsed.push([key, { status: v.status, reference: (v.reference ?? "").trim() }]);
      } else {
        throw new AdapterError(400, "Evidence values must be text, null, or a status and optional text reference.");
      }
    }
    return {
      packet: { title: packet.title.trim(), evidence: Object.fromEntries(parsed) },
      required: required.slice()
    };
  }

  function isComplete(v) {
    return typeof v === "string" ? v.length > 0 : v?.status === "complete" && v.reference.length > 0;
  }

  function canonicalReceipt(v) {
    return JSON.stringify({
      version: v.version,
      mode: v.mode,
      authority: v.authority,
      candidateCommit: v.candidateCommit,
      id: v.id,
      action: v.action,
      title: v.title,
      planDigest: v.planDigest,
      reviewedAt: v.reviewedAt,
      outcome: v.outcome
    });
  }

  async function verifySyntheticReceipt(v) {
    if (
      !isPlainObject(v) ||
      v.version !== 1 ||
      v.mode !== "synthetic" ||
      v.synthetic !== true ||
      v.authority !== "synthetic-browser-preview" ||
      typeof v.id !== "string" ||
      !UUID.test(v.id) ||
      typeof v.title !== "string" ||
      v.action !== "record-reviewed-synthetic" ||
      v.outcome !== "reviewed-synthetic" ||
      !HEX.test(v.planDigest) ||
      !Number.isSafeInteger(v.reviewedAt) ||
      v.reviewedAt < 0 ||
      !HEX.test(v.digest)
    ) {
      return false;
    }
    const expected = await sha256Hex(canonicalReceipt(v));
    return v.digest === expected;
  }

  function openIdb(dbName) {
    return new Promise((resolve, reject) => {
      if (!global.indexedDB) {
        reject(new AdapterError(503, "IndexedDB is unavailable in this browser."));
        return;
      }
      const req = global.indexedDB.open(dbName, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains("wfi_meta")) {
          db.createObjectStore("wfi_meta", { keyPath: "singleton" });
        }
        if (!db.objectStoreNames.contains("wfi_drafts")) {
          const store = db.createObjectStore("wfi_drafts", { keyPath: "id" });
          store.createIndex("createdAt", "createdAt", { unique: false });
        }
        if (!db.objectStoreNames.contains("wfi_reviews")) {
          db.createObjectStore("wfi_reviews", { keyPath: "id" });
        }
        if (!db.objectStoreNames.contains("wfi_receipts")) {
          db.createObjectStore("wfi_receipts", { keyPath: "id" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(new AdapterError(503, "Failed to open local IndexedDB store."));
    });
  }

  function idbReq(request) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error("IndexedDB request failed."));
    });
  }

  function idbTx(db, stores, mode, fn) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(stores, mode);
      let result;
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error || new AdapterError(500, "IndexedDB transaction failed."));
      tx.onabort = () => reject(tx.error || new AdapterError(409, "IndexedDB transaction aborted."));
      Promise.resolve(fn(tx))
        .then(value => {
          result = value;
        })
        .catch(err => {
          try { tx.abort(); } catch { /* ignore */ }
          reject(err);
        });
    });
  }

  function createSyntheticAdapter({
    dbName = "wfi-preview-synthetic-v1",
    clock = Date.now,
    candidateCommit = CANDIDATE_COMMIT
  } = {}) {
    let dbPromise = null;

    async function getDb() {
      if (!dbPromise) dbPromise = openIdb(dbName);
      return dbPromise;
    }

    async function stamp(db) {
      return idbTx(db, ["wfi_meta"], "readwrite", async tx => {
        const metaStore = tx.objectStore("wfi_meta");
        const meta = (await idbReq(metaStore.get(1))) || { singleton: 1, highWater: 0 };
        const n = clock();
        if (!Number.isSafeInteger(n) || n < 1 || n > Number.MAX_SAFE_INTEGER - TTL || n < meta.highWater) {
          throw new AdapterError(409, "Clock unavailable or moved backward. No synthetic action taken.");
        }
        meta.highWater = n;
        await idbReq(metaStore.put(meta));
        return n;
      });
    }

    function toView(record) {
      return {
        id: record.id,
        title: record.plan.title,
        revision: record.plan.version,
        packet: record.input.packet,
        required: record.input.required.slice(),
        state: record.state,
        synthetic: true,
        authority: "synthetic-browser-preview",
        createdAt: record.createdAt,
        plan: {
          digest: record.digest,
          missing: record.plan.missing.slice(),
          branch: record.plan.branch,
          expiresAt: record.plan.expiresAt
        }
      };
    }

    return {
      AdapterError,
      info() {
        return {
          mode: "synthetic",
          authoritative: false,
          label: "Synthetic browser adapter (IndexedDB)",
          candidateCommit
        };
      },

      async listDrafts() {
        const db = await getDb();
        return idbTx(db, ["wfi_drafts"], "readonly", async tx => {
          const all = await idbReq(tx.objectStore("wfi_drafts").getAll());
          all.sort((a, b) => b.createdAt - a.createdAt);
          return all.map(toView);
        });
      },

      async getDraft(id) {
        if (typeof id !== "string" || !UUID.test(id)) {
          throw new AdapterError(404, "Workflow draft not found.");
        }
        const db = await getDb();
        return idbTx(db, ["wfi_drafts"], "readonly", async tx => {
          const row = await idbReq(tx.objectStore("wfi_drafts").get(id));
          if (!row) throw new AdapterError(404, "Workflow draft not found.");
          return toView(row);
        });
      },

      async saveDraft(input) {
        const v = normalizeInput(input);
        const db = await getDb();
        const id = makeUuid();
        const now = await stamp(db);
        const missing = v.required.filter(
          k => !Object.hasOwn(v.packet.evidence, k) || !isComplete(v.packet.evidence[k])
        );
        const inputJson = JSON.stringify(v);
        const inputDigest = await sha256Hex(inputJson);
        const plan = {
          version: 1,
          id,
          action: "record-reviewed-synthetic",
          title: v.packet.title,
          inputDigest,
          branch: missing.length ? "missing" : "ready",
          missing,
          createdAt: now,
          expiresAt: now + TTL
        };
        const planBytes = JSON.stringify(plan);
        const digest = await sha256Hex(planBytes);

        const record = {
          id,
          input: v,
          inputJson,
          plan,
          planJson: planBytes,
          digest,
          state: "draft",
          approvedDigest: null,
          createdAt: now
        };

        return idbTx(db, ["wfi_drafts"], "readwrite", async tx => {
          const store = tx.objectStore("wfi_drafts");
          const count = await idbReq(store.count());
          if (count >= MAX_DRAFTS) {
            throw new AdapterError(409, "Local synthetic draft capacity reached.");
          }
          await idbReq(store.add(record));
          return toView(record);
        });
      },

      async approveDraft(id, digest) {
        if (typeof id !== "string" || !UUID.test(id)) {
          throw new AdapterError(404, "Workflow draft not found.");
        }
        const db = await getDb();
        const now = await stamp(db);
        return idbTx(db, ["wfi_drafts"], "readwrite", async tx => {
          const store = tx.objectStore("wfi_drafts");
          const row = await idbReq(store.get(id));
          if (!row) throw new AdapterError(404, "Workflow draft not found.");
          if (row.state !== "draft" || row.plan.branch !== "ready" || digest !== row.digest) {
            throw new AdapterError(409, "A complete, exact, unapproved preview is required.");
          }
          if (now >= row.plan.expiresAt) {
            throw new AdapterError(409, "The plan expired. Save a new draft if a new review is intended.");
          }
          row.state = "approved";
          row.approvedDigest = row.digest;
          await idbReq(store.put(row));
          return toView(row);
        });
      },

      async getReceipt(id) {
        if (typeof id !== "string" || !UUID.test(id)) {
          throw new AdapterError(404, "Workflow draft not found.");
        }
        const db = await getDb();
        const bundle = await idbTx(db, ["wfi_drafts", "wfi_reviews", "wfi_receipts"], "readonly", async tx => {
          const draft = await idbReq(tx.objectStore("wfi_drafts").get(id));
          if (!draft) throw new AdapterError(404, "Workflow draft not found.");
          const review = await idbReq(tx.objectStore("wfi_reviews").get(id));
          const receiptRow = await idbReq(tx.objectStore("wfi_receipts").get(id));
          return { draft, review, receiptRow };
        });

        if (!bundle.receiptRow) {
          if (bundle.draft.state === "committed" || bundle.review) {
            throw new AdapterError(409, "Committed synthetic effect cannot be verified.");
          }
          return null;
        }

        const v = bundle.receiptRow.receipt;
        const valid = await verifySyntheticReceipt(v);
        if (
          bundle.draft.state !== "committed" ||
          !bundle.review ||
          !valid ||
          v.id !== bundle.draft.id ||
          v.title !== bundle.review.title ||
          v.reviewedAt !== bundle.review.recordedAt ||
          v.planDigest !== bundle.draft.digest
        ) {
          throw new AdapterError(409, "Synthetic receipt integrity check failed.");
        }
        return v;
      },

      async executeDraft(id, { simulateInterruptAfterClaim = false } = {}) {
        if (typeof id !== "string" || !UUID.test(id)) {
          throw new AdapterError(404, "Workflow draft not found.");
        }
        const db = await getDb();
        const existing = await this.getDraft(id);
        if (existing.state === "committed") {
          const receipt = await this.getReceipt(id);
          return { draft: existing, receipt, duplicatePrevented: true };
        }

        const admittedAt = await stamp(db);
        const alreadyCommitted = await idbTx(db, ["wfi_drafts"], "readwrite", async tx => {
          const store = tx.objectStore("wfi_drafts");
          const row = await idbReq(store.get(id));
          if (!row) throw new AdapterError(404, "Workflow draft not found.");
          if (row.state === "committed") return true;
          if (row.state === "unknown") {
            throw new AdapterError(409, "Outcome is unknown. No automatic retry was performed.");
          }
          if (row.state !== "approved" || row.approvedDigest !== row.digest || row.plan.branch !== "ready") {
            throw new AdapterError(409, "Explicit approval is required before synthetic execution.");
          }
          if (admittedAt >= row.plan.expiresAt) {
            throw new AdapterError(409, "The plan expired before execution. Save a new draft.");
          }
          row.state = "unknown";
          await idbReq(store.put(row));
          return false;
        });

        if (alreadyCommitted) {
          const receipt = await this.getReceipt(id);
          return { draft: await this.getDraft(id), receipt, duplicatePrevented: true };
        }

        if (simulateInterruptAfterClaim) {
          throw new AdapterError(499, "Simulated interruption after claim before commit. Record remains unknown.");
        }

        const end = await stamp(db);
        const receiptBase = {
          version: 1,
          mode: "synthetic",
          synthetic: true,
          authority: "synthetic-browser-preview",
          candidateCommit,
          id,
          action: existing.plan ? "record-reviewed-synthetic" : "record-reviewed-synthetic",
          title: existing.title,
          planDigest: existing.plan.digest,
          reviewedAt: end,
          outcome: "reviewed-synthetic"
        };
        const digest = await sha256Hex(canonicalReceipt(receiptBase));
        const receipt = { ...receiptBase, digest };

        const updatedDraft = await idbTx(db, ["wfi_drafts", "wfi_reviews", "wfi_receipts"], "readwrite", async tx => {
          const draftStore = tx.objectStore("wfi_drafts");
          const reviewStore = tx.objectStore("wfi_reviews");
          const receiptStore = tx.objectStore("wfi_receipts");

          const row = await idbReq(draftStore.get(id));
          if (!row || row.state !== "unknown" || row.approvedDigest !== row.digest) {
            throw new AdapterError(409, "Synthetic execution claim is not valid.");
          }
          if (end >= row.plan.expiresAt) {
            throw new AdapterError(409, "The plan expired during execution.");
          }

          await idbReq(reviewStore.add({ id, title: row.plan.title, recordedAt: end }));
          await idbReq(receiptStore.add({ id, receipt }));
          row.state = "committed";
          await idbReq(draftStore.put(row));
          return toView(row);
        });

        return { draft: updatedDraft, receipt, duplicatePrevented: false };
      },

      async clearAll() {
        const db = await getDb();
        await idbTx(db, ["wfi_meta", "wfi_drafts", "wfi_reviews", "wfi_receipts"], "readwrite", async tx => {
          await idbReq(tx.objectStore("wfi_meta").clear());
          await idbReq(tx.objectStore("wfi_drafts").clear());
          await idbReq(tx.objectStore("wfi_reviews").clear());
          await idbReq(tx.objectStore("wfi_receipts").clear());
        });
      }
    };
  }

  global.WfiSyntheticAdapter = {
    createSyntheticAdapter,
    verifySyntheticReceipt,
    AdapterError,
    CANDIDATE_COMMIT
  };
})(typeof self !== "undefined" ? self : window);
