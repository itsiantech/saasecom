/* ==========================================================================
   Google Sheets sync engine.
   - Order event → idempotent event record → queue (retry + backoff) → sheet
   - Row mapping SyncRecord e thake; column A (Order ID) verify kore
     row delete/sort hole mapping repair hoy, dorkar hole re-append
   - Header row thekei column position chini (kono fixed position nei);
     foreign columns kokhono overwrite hoy na (shudhu nijeder mapped cells)
   - Sheet failure kokhono order flow block kore na — sob hook fire-and-forget
   - ensureUsableClient e je client create hoy engine tar upor
     googleDrive module e call kore — test e patched exports dhore kaj kore
   ========================================================================== */
const { google } = require("googleapis");
const GoogleDriveIntegration = require("../models/GoogleDriveIntegration");
const GoogleSheetSyncEvent = require("../models/GoogleSheetSyncEvent");
const GoogleSheetSyncRecord = require("../models/GoogleSheetSyncRecord");
const GoogleSyncLog = require("../models/GoogleSyncLog");
const Order = require("../models/Order");
const Store = require("../models/Store");
const googleDrive = require("./googleDrive");
const { featuresForStore } = require("../lib/features");
const { sendMail } = require("../lib/mailer");
const {
  GOOGLE_DRIVE_COLUMNS,
  headersForVersion,
  sanitizeCell,
  columnLetter,
  fmtDate,
  rowByKey,
} = require("../lib/googleDriveColumns");

const KINDS = ["newOrder", "statusChange", "payment", "courier"];
const PROCESSING_STUCK_MS = 10 * 60 * 1000;

class GoogleSyncError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = "GoogleSyncError";
    this.status = status;
  }
}

function headerCacheMs() {
  const n = Number(process.env.GOOGLE_SYNC_HEADER_CACHE_MS);
  return Number.isFinite(n) && n >= 0 ? n : 10 * 60 * 1000;
}

function minIntervalMs() {
  const n = Number(process.env.GOOGLE_SYNC_MIN_INTERVAL_MS);
  return Number.isFinite(n) && n > 0 ? n : 2000;
}

// Order er current state → version string. Same state er duplicate event
// filter hoy; updatedAt thakay protiti save notun version.
function syncVersionOf(order) {
  const o = order || {};
  const updated = o.updatedAt ? new Date(o.updatedAt).getTime() : Date.now();
  return [o.status || "", o.paymentStatus || "", o.courierStatus || "", updated].join("|");
}

/* ------------------------- per-store serialization ------------------------- */

// Ek dokaner write ek shathe ekta — jate orderId scan + append race na kore.
// Min interval Google er per-user quota ke safe rakhe.
const storeLocks = new Map(); // storeId -> { queue: Promise, lastRunAt: number }

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withStoreLock(storeId, fn) {
  const key = String(storeId);
  const entry = storeLocks.get(key) || { queue: Promise.resolve(), lastRunAt: 0 };
  const run = entry.queue.then(async () => {
    // delay age theke hisab korle previous run er lastRunAt dhora porbe na —
    // tai wait previous run shesh howar por ei hisab hoy
    const wait = Math.max(0, entry.lastRunAt + minIntervalMs() - Date.now());
    if (wait) await sleep(wait);
    entry.lastRunAt = Date.now();
    return fn();
  });
  entry.queue = run.then(
    () => undefined,
    () => undefined
  );
  storeLocks.set(key, entry);
  if (storeLocks.size > 1000) {
    // long-running worker e memory bound rakha — 1h+ purano entries fele dewa
    for (const [k, v] of storeLocks) {
      if (Date.now() - v.lastRunAt > 60 * 60 * 1000) storeLocks.delete(k);
    }
  }
  return run;
}

/* ------------------------------ queue entry ------------------------------ */

// Hook gulo etai call kore. Integration/feature/toggle check + event dedupe.
// Kono error order flow e ashte parbe na — sob try/catch e.
async function queueOrderEvent(storeId, orderId, kind, version) {
  try {
    if (!KINDS.includes(kind)) return { skipped: true, reason: "kind chena jayni" };
    const store = await Store.findOne({ _id: storeId }).select("plan featureOverrides").lean();
    if (!store) return { skipped: true, reason: "store nei" };
    const access = await featuresForStore(store);
    if (!access.features.googleDriveSync) return { skipped: true, reason: "feature off" };
    const integration = await GoogleDriveIntegration.findOne({ store: storeId });
    if (!integration || !integration.sheetId) return { skipped: true, reason: "integration nei" };
    if ((integration.syncEvents || {})[kind] === false) return { skipped: true, reason: "event toggle off" };

    let event = await GoogleSheetSyncEvent.findOne({ store: storeId, orderId, kind });
    if (!event) {
      try {
        event = await GoogleSheetSyncEvent.create({ store: storeId, orderId, kind, version });
      } catch (err) {
        if (err && err.code === 11000) return { skipped: true, reason: "dup" };
        throw err;
      }
    } else if (event.version !== version) {
      event.version = version;
      event.status = "pending";
      event.lastError = "";
      await event.save();
    } else if (event.status === "pending" || event.status === "processing" || event.status === "done") {
      return { skipped: true, reason: "agei queued/done" };
    } else {
      event.status = "pending";
      event.lastError = "";
      await event.save();
    }

    const { enqueueGoogleSync } = require("../src/queues/googleSyncQueue");
    const res = await enqueueGoogleSync({ eventId: String(event._id), storeId: String(storeId) });
    return { queued: true, eventId: String(event._id), inline: !!res.inline };
  } catch (err) {
    console.error("google sync queueOrderEvent:", err.message);
    return { skipped: true, reason: err.message };
  }
}

/* ------------------------------ sheets api ------------------------------ */

function sheetApi(client, spreadsheetId) {
  const sheets = google.sheets({ version: "v4", auth: client });
  return {
    get: (range) => sheets.spreadsheets.values.get({ spreadsheetId, range }),
    update: (range, values) =>
      sheets.spreadsheets.values.update({
        spreadsheetId,
        range,
        valueInputOption: "RAW",
        resource: { values },
      }),
    append: (range, values) =>
      sheets.spreadsheets.values.append({
        spreadsheetId,
        range,
        valueInputOption: "RAW",
        insertDataOption: "INSERT_ROWS",
        resource: { values },
      }),
  };
}

/* ----------------------------- header mapping ----------------------------- */

// Header row theke key→column index map. Position kokhono assume kora hoy na.
// TTL cache: header change hole kichhukkhon por nije refresh hoy.
const headerCache = new Map(); // sheetId -> { at, map, missing, row1 }

function clearHeaderCache(sheetId) {
  if (sheetId) headerCache.delete(String(sheetId));
  else headerCache.clear();
}

async function readHeaderMap(api, sheetId, options = {}) {
  const force = Boolean(options.force);
  const cached = headerCache.get(String(sheetId));
  if (!force && cached && Date.now() - cached.at < headerCacheMs()) return cached;

  const res = await api.get("Orders!1:1");
  const row1 = (res.data && res.data.values && res.data.values[0]) || [];
  const map = {};
  const missing = [];
  GOOGLE_DRIVE_COLUMNS.forEach((col) => {
    const found = row1.findIndex(
      (cell) => String(cell === null || cell === undefined ? "" : cell).trim().toLowerCase() === col.header.toLowerCase()
    );
    if (found >= 0) map[col.key] = found;
    else missing.push(col.header);
  });
  const entry = { at: Date.now(), map, missing, row1 };
  headerCache.set(String(sheetId), entry);
  return entry;
}

async function readCellAt(api, colIdx, rowIndex) {
  const res = await api.get(`Orders!${columnLetter(colIdx)}${rowIndex}`);
  const rows = (res.data && res.data.values) || [];
  return rows[0] ? String(rows[0][0] === undefined ? "" : rows[0][0]) : "";
}

// Order ID column scan kore row khoje (1-based return; 0 = nei)
async function findRowByOrderId(api, colIdx, value) {
  const res = await api.get(`Orders!${columnLetter(colIdx)}2:${columnLetter(colIdx)}`);
  const rows = (res.data && res.data.values) || [];
  const idx = rows.findIndex((r) => String(r && r[0] !== undefined ? r[0] : "") === value);
  return idx >= 0 ? idx + 2 : 0;
}

/* ------------------------------ row writing ------------------------------ */

function runsOf(indexes) {
  const sorted = Array.from(new Set(indexes)).sort((a, b) => a - b);
  const runs = [];
  for (const idx of sorted) {
    const last = runs[runs.length - 1];
    if (last && last[last.length - 1] + 1 === idx) last.push(idx);
    else runs.push([idx]);
  }
  return runs;
}

// key→column index map onujayi fullRow theke mapped cells
function sparseEntries(headerMap, fullRow) {
  const entries = [];
  GOOGLE_DRIVE_COLUMNS.forEach((col, i) => {
    if (headerMap[col.key] !== undefined) entries.push([headerMap[col.key], fullRow[i]]);
  });
  return entries.sort((a, b) => a[0] - b[0]);
}

// Existing row: shudhu mapped columns er run update — foreign cell touch hobe na
async function writeRowAt(api, headerMap, fullRow, rowIndex) {
  const entries = sparseEntries(headerMap, fullRow);
  for (const run of runsOf(entries.map(([i]) => i))) {
    const vals = entries
      .filter(([i]) => i >= run[0] && i <= run[run.length - 1])
      .map(([, v]) => v);
    await api.update(
      `Orders!${columnLetter(run[0])}${rowIndex}:${columnLetter(run[run.length - 1])}${rowIndex}`,
      [vals]
    );
  }
}

// Notun row: Order ID column e anchor kore INSERT_ROWS append — existing
// data (foreign rows soho) shift hoy na, overwrite hoy na. Order ID column er
// bame thaka mapped column gulo append er por alada update hoy.
async function appendRow(api, headerMap, fullRow) {
  const orderIdIdx = headerMap.orderId !== undefined ? headerMap.orderId : 0;
  const anchorLetter = columnLetter(orderIdIdx);
  const entries = sparseEntries(headerMap, fullRow);
  const right = entries.filter(([i]) => i >= orderIdIdx);
  const width = right.length ? right[right.length - 1][0] - orderIdIdx + 1 : 1;
  const row = new Array(width).fill("");
  right.forEach(([i, v]) => {
    row[i - orderIdIdx] = v;
  });
  const res = await api.append(`Orders!${anchorLetter}2`, [row]);
  const range = (res.data && res.data.updates && res.data.updates.updatedRange) || "";
  const m = /(\d+)$/.exec(String(range));
  const rowIndex = m ? Number(m[1]) : 0;

  const left = entries.filter(([i]) => i < orderIdIdx);
  if (left.length && rowIndex) {
    for (const run of runsOf(left.map(([i]) => i))) {
      const vals = left
        .filter(([i]) => i >= run[0] && i <= run[run.length - 1])
        .map(([, v]) => v);
      await api.update(
        `Orders!${columnLetter(run[0])}${rowIndex}:${columnLetter(run[run.length - 1])}${rowIndex}`,
        [vals]
      );
    }
  }
  return rowIndex;
}

/* ----------------------------- state + logging ----------------------------- */

async function markEventStatus(event, status, extra = {}) {
  const set = { status };
  if (extra.reason) set.lastError = String(extra.reason).slice(0, 300);
  await GoogleSheetSyncEvent.updateOne({ _id: event._id }, { $set: set });
}

async function logSync({ storeId, sheetId = "", orderId = null, kind = "", action = "sync", success = true, message = "" }) {
  try {
    await GoogleSyncLog.create({
      store: storeId,
      sheetId,
      orderId,
      kind,
      action,
      success,
      message: String(message).slice(0, 500),
    });
  } catch (err) {
    console.error("google sync log:", err.message);
  }
}

async function markEventFailed(eventId, err) {
  const event = await GoogleSheetSyncEvent.findById(eventId);
  if (!event) return;
  await GoogleSheetSyncEvent.updateOne(
    { _id: eventId },
    {
      $set: { status: "failed", lastError: String((err && err.message) || "unknown").slice(0, 300) },
      $inc: { attempts: 1 },
    }
  );
  await GoogleDriveIntegration.updateOne({ store: event.store }, { $inc: { failCount: 1 } });
  await logSync({
    storeId: event.store,
    sheetId: "",
    orderId: event.orderId,
    kind: event.kind,
    action: "sync",
    success: false,
    message: String((err && err.message) || "unknown").slice(0, 300),
  });
}

async function defaultNotify(storeId, integration, message) {
  const to = String(integration.email || "").trim();
  if (!to) return { skipped: true, reason: "recipient nei" };
  const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return sendMail(storeId, {
    to,
    subject: "Google Sheets সিঙ্ক — অ্যাটেনশন দরকার",
    html: `<p>আপনার দোকানের Google Sheets সিঙ্কে সমস্যা হয়েছে:</p><p><b>${esc(message)}</b></p><p>ড্যাশবোর্ড → Integrations → Google Drive থেকে দেখুন।</p>`,
  });
}

// needs_attention/reconnect transition e ekbar notice; recovery te email nei
async function markIntegrationState(deps, storeId, integration, status, message) {
  if (integration.status === status) return;
  integration.status = status;
  integration.attentionMessage = status === "needs_attention" ? String(message || "").slice(0, 500) : "";
  await integration.save();
  if (status !== "active") {
    try {
      await deps.notify(storeId, integration, message);
    } catch (err) {
      console.error("google sync notify:", err.message);
    }
  }
}

// Sheet er Log tab e best-effort row — fail korle sync fail hobe na
async function appendLogTab(api, integration, kind, orderIdValue, message) {
  const row = [fmtDate(new Date()), kind, orderIdValue, message];
  await api.append("Log!A2", [row.map((v) => sanitizeCell(v))]);
}

/* ------------------------------- sync flow ------------------------------- */

async function doSync(event, integration, deps) {
  const storeId = integration.store;
  const order = await Order.findOne({ _id: event.orderId, store: storeId }).lean();
  if (!order) {
    await markEventStatus(event, "done", { reason: "order deleted" });
    return { skipped: true, reason: "order deleted" };
  }

  const client = await googleDrive.ensureUsableClient(integration);
  if (!client) {
    // ensureUsableClient status needs_reconnect kore diyeche — event queue ei thake
    await markEventStatus(event, "pending", { reason: "Google access nei" });
    await logSync({
      storeId,
      sheetId: integration.sheetId,
      orderId: event.orderId,
      kind: event.kind,
      action: "sync",
      success: false,
      message: "Google access nei — abar Connect korun",
    });
    return { deferred: true, reason: "reconnect dorkar" };
  }

  const api = deps.makeApi ? deps.makeApi(client, integration.sheetId) : sheetApi(client, integration.sheetId);

  if (!headersForVersion(integration.schemaVersion).length) {
    await markIntegrationState(deps, storeId, integration, "needs_attention", "Sheet schema version chena jayni — abar Connect korun");
    await markEventStatus(event, "pending", { reason: "schema version unknown" });
    await logSync({ storeId, sheetId: integration.sheetId, orderId: event.orderId, kind: event.kind, action: "sync", success: false, message: "Sheet schema version chena jayni" });
    return { deferred: true, reason: "schema version unknown" };
  }

  const headerInfo = await readHeaderMap(api, integration.sheetId);
  if (headerInfo.missing.length) {
    const missingMsg = "Header missing: " + headerInfo.missing.join(", ");
    await markIntegrationState(deps, storeId, integration, "needs_attention", missingMsg);
    await markEventStatus(event, "pending", { reason: missingMsg.slice(0, 300) });
    await logSync({ storeId, sheetId: integration.sheetId, orderId: event.orderId, kind: event.kind, action: "sync", success: false, message: missingMsg });
    return { deferred: true, reason: "header missing" };
  }

  const fullRow = rowByKey(order, { phoneMasking: !!integration.phoneMasking });
  const orderIdValue = fullRow[0];
  const record = await GoogleSheetSyncRecord.findOne({ sheetId: integration.sheetId, orderId: event.orderId });

  let targetRow = record ? record.rowIndex : null;
  let action = "append";
  let note = "";

  if (targetRow) {
    const atCell = await readCellAt(api, headerInfo.map.orderId, targetRow);
    if (atCell === orderIdValue) {
      action = "update";
    } else {
      const found = await findRowByOrderId(api, headerInfo.map.orderId, orderIdValue);
      if (found) {
        action = "update";
        note = `row remap ${targetRow} → ${found}`;
        targetRow = found;
      } else {
        targetRow = null;
        action = "append";
        note = "row delete hoyechilo — notun row append";
      }
    }
  } else {
    const found = await findRowByOrderId(api, headerInfo.map.orderId, orderIdValue);
    if (found) {
      targetRow = found;
      action = "update";
      note = "record nei chilo — row khuje update";
    }
  }

  let rowIndex;
  if (action === "update") {
    rowIndex = targetRow;
    await writeRowAt(api, headerInfo.map, fullRow, rowIndex);
  } else {
    rowIndex = await appendRow(api, headerInfo.map, fullRow);
  }

  await GoogleSheetSyncRecord.updateOne(
    { sheetId: integration.sheetId, orderId: event.orderId },
    { $set: { store: storeId, sheetId: integration.sheetId, orderId: event.orderId, rowIndex, lastSyncedVersion: event.version } },
    { upsert: true }
  );

  const clearedAttention = integration.status !== "active";
  integration.lastSyncAt = new Date();
  if (integration.failCount) integration.failCount = 0;
  if (clearedAttention) {
    integration.status = "active";
    integration.attentionMessage = "";
  }
  await integration.save();

  await markEventStatus(event, "done", {});
  const msg = note || `${action} row ${rowIndex}`;
  await logSync({
    storeId,
    sheetId: integration.sheetId,
    orderId: event.orderId,
    kind: event.kind,
    action,
    success: true,
    message: msg,
  });
  appendLogTab(api, integration, event.kind, orderIdValue, msg).catch(() => {});

  return { ok: true, action, rowIndex };
}

// Worker/queue entry. deps inject kore test e fake sheet api + notify pathano jay.
async function processGoogleSyncEvent(payload, deps = {}) {
  const eventId = payload && payload.eventId;
  if (!eventId) throw new GoogleSyncError("eventId nei");
  const dep = {
    makeApi: deps.makeApi || null,
    notify: deps.notify || defaultNotify,
  };

  const event = await GoogleSheetSyncEvent.findById(eventId);
  if (!event) return { skipped: true, reason: "event nei" };
  if (event.status === "done") return { skipped: true, reason: "already done" };

  // atomic claim — duplicate job ba concurrent run hole ekta shudhu cholbe
  let claimed = await GoogleSheetSyncEvent.findOneAndUpdate(
    { _id: event._id, status: { $in: ["pending", "failed"] } },
    { $set: { status: "processing" } },
    { new: true }
  );
  if (!claimed) {
    // crash e atke thaka processing reclaim — 10 min por
    claimed = await GoogleSheetSyncEvent.findOneAndUpdate(
      { _id: event._id, status: "processing", updatedAt: { $lt: new Date(Date.now() - PROCESSING_STUCK_MS) } },
      { $set: { status: "processing" } },
      { new: true }
    );
    if (!claimed) return { skipped: true, reason: "already processing" };
  }
  event.status = "processing";

  const integration = await GoogleDriveIntegration.findOne({ store: event.store }).select("+tokensEnc");
  if (!integration) {
    await markEventStatus(event, "done", { reason: "integration removed" });
    return { skipped: true, reason: "integration removed" };
  }
  if (!integration.sheetId) {
    await markIntegrationState(dep, String(event.store), integration, "needs_attention", "Sheet pawa jayni — abar Connect korun");
    await markEventStatus(event, "pending", { reason: "sheet nei" });
    return { deferred: true, reason: "sheet nei" };
  }
  if (integration.status === "needs_reconnect") {
    await markEventStatus(event, "pending", { reason: "reconnect dorkar" });
    return { deferred: true, reason: "reconnect dorkar" };
  }

  return withStoreLock(String(event.store), () => doSync(event, integration, dep));
}

// Redis nei (local dev/test) — inline fire-and-forget runner
async function processInline(payload, deps) {
  try {
    return await processGoogleSyncEvent(payload, deps);
  } catch (err) {
    await markEventFailed(payload && payload.eventId, err).catch(() => {});
    throw err;
  }
}

/* --------------------------- retry + repair headers --------------------------- */

async function enqueueForRetry(storeId, event) {
  try {
    const { enqueueGoogleSync } = require("../src/queues/googleSyncQueue");
    const res = await enqueueGoogleSync({ eventId: String(event._id), storeId: String(storeId) });
    return res && (res.queued || res.inline) ? 1 : 0;
  } catch (err) {
    console.error("google sync retry enqueue:", err.message);
    return 0;
  }
}

// Retry button: stale row (lastSyncedVersion purano) + pending/failed event
// sob abar queue e — sheet er state e ja ase tai latest version e lekha hobe.
async function retryStore(storeId) {
  const integration = await GoogleDriveIntegration.findOne({ store: storeId });
  if (!integration) throw new GoogleSyncError("Google connect kora nei — Integrations theke Connect korun", 400);
  if (!integration.sheetId) throw new GoogleSyncError("Sheet nei — abar Connect korun", 400);
  if (integration.status === "needs_reconnect") {
    throw new GoogleSyncError("Google theke access nei — abar Connect korun", 400);
  }

  let queued = 0;
  const records = await GoogleSheetSyncRecord.find({ store: storeId }).limit(2000);
  if (records.length) {
    const orders = await Order.find({ _id: { $in: records.map((r) => r.orderId) }, store: storeId })
      .select("status paymentStatus courierStatus updatedAt")
      .lean();
    const verByOrder = new Map(orders.map((o) => [String(o._id), syncVersionOf(o)]));
    for (const rec of records) {
      const v = verByOrder.get(String(rec.orderId));
      if (!v || v === rec.lastSyncedVersion) continue;
      const event = await GoogleSheetSyncEvent.findOneAndUpdate(
        { store: storeId, orderId: rec.orderId, kind: "retry", version: v },
        { $setOnInsert: { store: storeId, orderId: rec.orderId, kind: "retry", version: v } },
        { upsert: true, returnDocument: "after" }
      );
      queued += await enqueueForRetry(storeId, event);
    }
  }

  const events = await GoogleSheetSyncEvent.find({ store: storeId, status: { $in: ["pending", "failed"] } }).limit(1000);
  for (const ev of events) {
    if (ev.kind === "retry") continue;
    await GoogleSheetSyncEvent.updateOne({ _id: ev._id }, { $set: { status: "pending", lastError: "" } });
    queued += await enqueueForRetry(storeId, ev);
  }
  return { queued };
}

// Missing/renamed header gulo row 1 er khali cell e restore — onno kono
// data (foreign column, owner er lekha) touch hoy na.
async function repairHeaders(storeId, deps = {}) {
  const integration = await GoogleDriveIntegration.findOne({ store: storeId });
  if (!integration) throw new GoogleSyncError("Google connect kora nei", 400);
  if (!integration.sheetId) throw new GoogleSyncError("Sheet nei — abar Connect korun", 400);
  if (integration.status === "needs_reconnect") {
    throw new GoogleSyncError("Google theke access nei — abar Connect korun", 400);
  }

  const client = await googleDrive.ensureUsableClient(integration);
  if (!client) throw new GoogleSyncError("Google theke access nei — abar Connect korun", 400);

  const api = deps.makeApi ? deps.makeApi(client, integration.sheetId) : sheetApi(client, integration.sheetId);
  const headerInfo = await readHeaderMap(api, integration.sheetId, { force: true });
  const row1 = (headerInfo.row1 || []).slice();
  const taken = new Set(Object.values(headerInfo.map));

  const repaired = [];
  for (let i = 0; i < GOOGLE_DRIVE_COLUMNS.length; i++) {
    const col = GOOGLE_DRIVE_COLUMNS[i];
    if (headerInfo.map[col.key] !== undefined) continue;
    let slot = -1;
    for (let c = 0; c < row1.length + GOOGLE_DRIVE_COLUMNS.length; c++) {
      if (taken.has(c)) continue;
      const cell = row1[c];
      if (cell === undefined || cell === null || String(cell).trim() === "") {
        slot = c;
        break;
      }
    }
    if (slot < 0) {
      throw new GoogleSyncError("Header row e khali cell nei — nije header likhun", 422);
    }
    taken.add(slot);
    await api.update(`Orders!${columnLetter(slot)}1`, [[sanitizeCell(col.header)]]);
    repaired.push(col.header);
  }

  clearHeaderCache(integration.sheetId);
  if (repaired.length) {
    if (integration.status === "needs_attention") {
      integration.status = "active";
      integration.attentionMessage = "";
      await integration.save();
    }
    await logSync({
      storeId,
      sheetId: integration.sheetId,
      action: "repair_headers",
      success: true,
      message: "Repaired: " + repaired.join(", "),
    });
  }
  return { repaired };
}

/* --------------------------- test row + export --------------------------- */

// Admin panel er "Test row" — engine er same append path use kore, tai
// formula-injection guard + anchor logic test e real ekbar dhora pore.
async function testRow(storeId, deps = {}) {
  const integration = await GoogleDriveIntegration.findOne({ store: storeId });
  if (!integration) throw new GoogleSyncError("Google connect kora nei — Integrations theke Connect korun", 400);
  if (!integration.sheetId) throw new GoogleSyncError("Sheet nei — abar Connect korun", 400);
  if (integration.status === "needs_reconnect") {
    throw new GoogleSyncError("Google theke access nei — abar Connect korun", 400);
  }

  const client = await googleDrive.ensureUsableClient(integration);
  if (!client) throw new GoogleSyncError("Google theke access nei — abar Connect korun", 400);

  const api = deps.makeApi ? deps.makeApi(client, integration.sheetId) : sheetApi(client, integration.sheetId);
  const headerInfo = await readHeaderMap(api, integration.sheetId, { force: true });
  if (headerInfo.missing.length) {
    const missingMsg = "Header missing: " + headerInfo.missing.join(", ");
    await markIntegrationState({ notify: deps.notify || defaultNotify }, storeId, integration, "needs_attention", missingMsg);
    throw new GoogleSyncError(missingMsg + " — Repair headers kore abar try korun", 422);
  }

  const fakeOrder = {
    orderNumber: "TEST-" + Date.now(),
    createdAt: new Date(),
    status: "Test row",
    customerName: "Test (admin panel)",
    customerPhone: "01700000000",
    district: "Dhaka",
    address: "Test address",
    items: [{ title: "Test item", quantity: 1, price: 0 }],
    shippingAmount: 0,
    couponDiscount: 0,
    totalAmount: 0,
    paymentMethod: "Test",
    paymentStatus: "Test",
    orderSource: "Admin test",
    orderNote: "Test row — delete korte paren",
  };
  const fullRow = rowByKey(fakeOrder, { phoneMasking: !!integration.phoneMasking });
  const rowIndex = await withStoreLock(String(storeId), () => appendRow(api, headerInfo.map, fullRow));

  // header ekhon thik ache — purono attention (jodi chilo) clear
  if (integration.status === "needs_attention") {
    integration.status = "active";
    integration.attentionMessage = "";
    await integration.save();
  }
  await logSync({
    storeId,
    sheetId: integration.sheetId,
    action: "test_row",
    success: true,
    message: "Test row appended (row " + rowIndex + ")",
  });
  return { ok: true, rowIndex, orderId: fakeOrder.orderNumber };
}

const EXPORT_MAX_ORDERS = 5000;
const EXPORT_MAX_DAYS = 93;
const EXPORT_BATCH = 100;

function parseIsoDate(raw, label) {
  if (typeof raw !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    throw new GoogleSyncError(`${label} date thik nei — YYYY-MM-DD din`, 400);
  }
  const d = new Date(raw + "T00:00:00");
  if (Number.isNaN(d.getTime())) throw new GoogleSyncError(`${label} date thik nei — YYYY-MM-DD din`, 400);
  return d;
}

// Past-order export: date range er order gulo batch e "retry"-kind event hisebe
// queue e jay — engine e idempotent row khuje update ba append kore, tai
// duplicate kokhono hoy na. Already fresh synced order skip hoy.
async function exportOrders(storeId, { from, to } = {}) {
  const integration = await GoogleDriveIntegration.findOne({ store: storeId });
  if (!integration) throw new GoogleSyncError("Google connect kora nei — Integrations theke Connect korun", 400);
  if (!integration.sheetId) throw new GoogleSyncError("Sheet nei — abar Connect korun", 400);
  if (integration.status === "needs_reconnect") {
    throw new GoogleSyncError("Google theke access nei — abar Connect korun", 400);
  }

  const fromD = parseIsoDate(from, "From");
  const toD = parseIsoDate(to, "To");
  if (fromD > toD) throw new GoogleSyncError("From date To date er age hote hobe", 400);
  const spanDays = Math.ceil((toD.getTime() - fromD.getTime()) / 86400000);
  if (spanDays > EXPORT_MAX_DAYS) {
    throw new GoogleSyncError(`${EXPORT_MAX_DAYS} diner beshi range ekbar e export kora jabe na — chhoto range nin`, 400);
  }
  const todayEnd = new Date();
  todayEnd.setHours(23, 59, 59, 999);
  if (fromD > todayEnd || toD > todayEnd) throw new GoogleSyncError("Future date dewa jabe na", 400);

  const range = { createdAt: { $gte: fromD, $lt: new Date(toD.getTime() + 86400000) } };
  const total = await Order.countDocuments({ store: storeId, ...range });
  if (total > EXPORT_MAX_ORDERS) {
    throw new GoogleSyncError(
      `Ei range e ${total} ta order — ekbar e max ${EXPORT_MAX_ORDERS} export kora jay, chhoto range nin`,
      400
    );
  }

  const fresh = new Set();
  const records = await GoogleSheetSyncRecord.find({ store: storeId })
    .select("orderId lastSyncedVersion")
    .limit(5000)
    .lean();
  records.forEach((r) => fresh.add(String(r.orderId) + "|" + (r.lastSyncedVersion || "")));

  let queued = 0;
  let skipped = 0;
  for (let i = 0; i < total; i += EXPORT_BATCH) {
    const orders = await Order.find({ store: storeId, ...range })
      .select("status paymentStatus courierStatus updatedAt")
      .sort({ createdAt: 1 })
      .skip(i)
      .limit(EXPORT_BATCH)
      .lean();
    for (const order of orders) {
      const v = syncVersionOf(order);
      if (fresh.has(String(order._id) + "|" + v)) {
        skipped++;
        continue;
      }
      // same version er retry event age thekei queue/done thakle abar pathai na
      const existing = await GoogleSheetSyncEvent.findOne({
        store: storeId,
        orderId: order._id,
        kind: "retry",
        version: v,
      });
      if (existing && existing.status !== "failed") {
        skipped++;
        continue;
      }
      const event = await GoogleSheetSyncEvent.findOneAndUpdate(
        { store: storeId, orderId: order._id, kind: "retry", version: v },
        { $setOnInsert: { store: storeId, orderId: order._id, kind: "retry", version: v } },
        { upsert: true, returnDocument: "after" }
      );
      queued += await enqueueForRetry(storeId, event);
    }
  }
  return { total, queued, skipped };
}

module.exports = {
  KINDS,
  GoogleSyncError,
  syncVersionOf,
  queueOrderEvent,
  withStoreLock,
  sheetApi,
  readHeaderMap,
  clearHeaderCache,
  runsOf,
  sparseEntries,
  writeRowAt,
  appendRow,
  findRowByOrderId,
  readCellAt,
  markEventFailed,
  processGoogleSyncEvent,
  processInline,
  retryStore,
  repairHeaders,
  testRow,
  exportOrders,
  _defaultNotify: defaultNotify,
};
