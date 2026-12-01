process.env.JWT_SECRET = "google-sheets-sync-test";
process.env.GOOGLE_CLIENT_ID = "test-client-id.apps.googleusercontent.com";
process.env.GOOGLE_CLIENT_SECRET = "test-client-secret";
process.env.APP_URL = "https://platform.test";
process.env.PLATFORM_DOMAIN = "platform.test";
process.env.GOOGLE_SYNC_HEADER_CACHE_MS = "0";
process.env.GOOGLE_SYNC_MIN_INTERVAL_MS = "30";

const { test, before, after, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const request = require("supertest");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");

const { tenantStorage } = require("../lib/tenantContext");
const googleDrive = require("../services/googleDrive");
const engine = require("../services/googleSheetsSync");
const queueModule = require("../src/queues/googleSyncQueue");
const {
  GOOGLE_DRIVE_COLUMNS,
  sanitizeCell,
  columnLetter,
  rowByKey,
  fmtDate,
} = require("../lib/googleDriveColumns");
const Plan = require("../models/Plan");
const Store = require("../models/Store");
const User = require("../models/User");
const Order = require("../models/Order");
const AuditLog = require("../models/AuditLog");
const GoogleDriveIntegration = require("../models/GoogleDriveIntegration");
const GoogleSheetSyncEvent = require("../models/GoogleSheetSyncEvent");
const GoogleSheetSyncRecord = require("../models/GoogleSheetSyncRecord");
const GoogleSyncLog = require("../models/GoogleSyncLog");

const DEFAULT_HEADERS = GOOGLE_DRIVE_COLUMNS.map((c) => c.header);
const state = {};

/* ------------------------- fake in-memory sheet ------------------------- */

function colIdx(letter) {
  let n = 0;
  for (const ch of String(letter).toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

class FakeSheet {
  constructor(headers) {
    this.grid = [headers.map((h) => String(h))];
    this.logGrid = [["Timestamp", "Event", "Order ID", "Message"]];
  }
  gridFor(sheet) {
    return sheet === "Log" ? this.logGrid : this.grid;
  }
  cell(row, col) {
    const r = this.grid[row - 1];
    if (!r || r[col] === undefined || r[col] === null) return "";
    return String(r[col]);
  }
  dataRows() {
    return this.grid.slice(1);
  }
  // Google INSERT_ROWS er moto: last non-empty row er niche notun row
  lastDataRow(grid) {
    let last = 0;
    (grid || this.grid).forEach((row, i) => {
      if (i === 0) return;
      if (row.some((c) => c !== undefined && c !== null && String(c) !== "")) last = i;
    });
    return last;
  }
  deleteDataRow(rowIndex) {
    this.grid.splice(rowIndex - 1, 1);
  }
  swapDataRows(a, b) {
    const t = this.grid[a - 1];
    this.grid[a - 1] = this.grid[b - 1];
    this.grid[b - 1] = t;
  }
}

function parseRange(range) {
  const bang = range.indexOf("!");
  const sheet = bang >= 0 ? range.slice(0, bang) : "";
  const r = bang >= 0 ? range.slice(bang + 1) : range;
  if (/^\d+:\d+$/.test(r)) {
    return { kind: "row", sheet, row: Number(r.split(":")[0]) };
  }
  const m = /^([A-Za-z]+)(\d+)?(?::([A-Za-z]+)(\d+)?)?$/.exec(r);
  if (!m) throw new Error("fake sheet: range bujhi ni " + range);
  const startCol = colIdx(m[1]);
  const startRow = m[2] ? Number(m[2]) : 0;
  const openEnd = Boolean(m[3] && !m[4]);
  return {
    sheet,
    startCol,
    startRow,
    endCol: m[3] ? colIdx(m[3]) : startCol,
    endRow: openEnd ? Infinity : m[4] ? Number(m[4]) : startRow,
  };
}

function gridCell(g, row, col) {
  const r = g[row - 1];
  if (!r || r[col] === undefined || r[col] === null) return "";
  return String(r[col]);
}

function makeFakeApi(sheet) {
  const calls = [];
  return {
    calls,
    get: async (range) => {
      calls.push({ op: "get", range });
      const p = parseRange(range);
      const g = sheet.gridFor(p.sheet);
      if (p.kind === "row") {
        const row = g[p.row - 1] || [];
        return { data: { values: [row.map((c) => (c === undefined ? "" : c))] } };
      }
      if (p.startCol === p.endCol && p.endRow === p.startRow) {
        const v = gridCell(g, p.startRow, p.startCol);
        return { data: { values: v === "" ? [] : [[v]] } };
      }
      if (p.startCol === p.endCol) {
        let last = Math.min(g.length, Number.isFinite(p.endRow) ? p.endRow : g.length);
        while (last > p.startRow && gridCell(g, last, p.startCol) === "") last -= 1;
        const values = [];
        for (let r = p.startRow; r <= last; r++) values.push([gridCell(g, r, p.startCol)]);
        return { data: { values } };
      }
      const values = [];
      for (let r = p.startRow; r <= Math.min(p.endRow, g.length); r++) {
        const rowVals = [];
        for (let c = p.startCol; c <= p.endCol; c++) rowVals.push(gridCell(g, r, c));
        values.push(rowVals);
      }
      return { data: { values } };
    },
    update: async (range, values) => {
      calls.push({ op: "update", range, values });
      const p = parseRange(range);
      const g = sheet.gridFor(p.sheet);
      (values || []).forEach((rowVals, ri) => {
        const r = p.startRow + ri;
        while (g.length < r) g.push([]);
        const target = g[r - 1];
        rowVals.forEach((v, ci) => {
          target[p.startCol + ci] = v;
        });
      });
      return { data: { updatedCells: 1 } };
    },
    append: async (range, values) => {
      calls.push({ op: "append", range, values });
      const p = parseRange(range);
      const g = sheet.gridFor(p.sheet);
      const last = sheet.lastDataRow(g);
      const newRow = last ? last + 2 : 2;
      while (g.length < newRow) g.push([]);
      const target = g[newRow - 1];
      (values[0] || []).forEach((v, ci) => {
        target[p.startCol + ci] = v;
      });
      const letter = columnLetter(p.startCol);
      return { data: { updates: { updatedRange: `Orders!${letter}${newRow}`, updatedRows: 1 } } };
    },
  };
}

/* ------------------------------ helpers ------------------------------ */

function tokenFor(user) {
  return jwt.sign({ id: String(user._id), role: user.role }, process.env.JWT_SECRET, { expiresIn: "1h" });
}

async function makeIntegration(store, sheetId, overrides = {}) {
  return GoogleDriveIntegration.create({
    store: store._id,
    email: "owner@gmail.com",
    sheetId,
    sheetUrl: "https://docs.google.com/spreadsheets/d/" + sheetId,
    ordersSheetGid: 0,
    logSheetGid: 1,
    status: "active",
    ...overrides,
  });
}

async function makeOrder(store, overrides = {}) {
  const payload = {
    store: store._id,
    orderNumber: "ORD-" + Math.random().toString(36).slice(2, 8).toUpperCase(),
    customerName: "Rahim Uddin",
    customerPhone: "01712345678",
    address: "House 12, Road 5",
    thana: "Dhanmondi",
    district: "Dhaka",
    division: "Dhaka",
    postCode: "1209",
    orderNote: "Call before delivery",
    orderSource: "facebook",
    totalAmount: 2460,
    shippingAmount: 60,
    couponDiscount: 100,
    paymentMethod: "cod",
    paymentLabel: "Cash on delivery",
    items: [
      { product: new mongoose.Types.ObjectId(), title: "Panjabi", quantity: 2, unitPrice: 1250, price: 2500 },
    ],
    ...overrides,
  };
  return Order.create(payload);
}

async function makeEvent(store, order, kind, version) {
  return GoogleSheetSyncEvent.create({ store: store._id, orderId: order._id, kind, version });
}

function depsFor(sheet, notify) {
  return {
    makeApi: () => makeFakeApi(sheet),
    notify:
      notify ||
      (async () => {
        return { ok: true };
      }),
  };
}

async function processEvent(event, sheet, store, notify) {
  return engine.processGoogleSyncEvent(
    { eventId: String(event._id), storeId: String(store._id) },
    depsFor(sheet, notify)
  );
}

/* ------------------------------ harness ------------------------------ */

before(async () => {
  state.mongo = await MongoMemoryServer.create();
  await mongoose.connect(state.mongo.getUri("googlesheetssync"));
  await Promise.all([
    Plan.init(), Store.init(), User.init(), Order.init(), AuditLog.init(),
    GoogleDriveIntegration.init(), GoogleSheetSyncEvent.init(),
    GoogleSheetSyncRecord.init(), GoogleSyncLog.init(),
  ]);

  state.plan = await Plan.create({
    name: "Pro", slug: "pro", price: 0, limits: { products: 0, orders: 0 },
    features: { googleDriveSync: true },
  });
  state.basicPlan = await Plan.create({
    name: "Basic", slug: "basic", price: 0, limits: { products: 0, orders: 0 },
  });
  state.owner = await User.create({ name: "Owner", email: "sync-owner@example.com", role: "customer" });
  state.store = await Store.create({
    name: "Sync Shop", slug: "sync-shop", owner: state.owner._id, plan: state.plan._id,
  });
  state.otherStore = await Store.create({
    name: "Other Shop", slug: "other-shop", owner: state.owner._id, plan: state.plan._id,
  });
  state.basicStore = await Store.create({
    name: "Basic Shop", slug: "basic-shop", owner: state.owner._id, plan: state.basicPlan._id,
  });
  state.token = tokenFor(state.owner);

  state.app = express();
  state.app.use(express.json());
  state.app.use(async (req, res, next) => {
    try {
      const slug = String(req.headers["x-store-slug"] || req.query.store || "").trim().toLowerCase();
      const store = slug ? await Store.findOne({ slug }) : null;
      tenantStorage.run({ storeId: store ? store._id : null }, () => {
        req.store = store;
        next();
      });
    } catch (err) {
      next(err);
    }
  });
  state.app.use("/api/integrations", require("../routes/integrations"));
  state.app.use((err, req, res, next) => {
    res.status(err.status || 500).json({ message: err.message || "Server error" });
  });
}, { timeout: 300000 });

after(async () => {
  await mongoose.disconnect();
  if (state.mongo) await state.mongo.stop();
});

const stubs = {};
const queued = [];
beforeEach(async () => {
  await Promise.all([
    GoogleDriveIntegration.deleteMany({}),
    GoogleSheetSyncEvent.deleteMany({}),
    GoogleSheetSyncRecord.deleteMany({}),
    GoogleSyncLog.deleteMany({}),
    Order.deleteMany({}),
  ]);
  queued.length = 0;
  stubs.ensureUsableClient = googleDrive.ensureUsableClient;
  stubs.enqueueGoogleSync = queueModule.enqueueGoogleSync;
  queueModule.enqueueGoogleSync = async (payload) => {
    queued.push(payload);
    return { queued: true, jobId: "j" + queued.length };
  };
});
afterEach(() => {
  googleDrive.ensureUsableClient = stubs.ensureUsableClient;
  queueModule.enqueueGoogleSync = stubs.enqueueGoogleSync;
});

async function clientOk() {
  googleDrive.ensureUsableClient = async () => ({ fakeClient: true });
}

/* ------------------------- sync engine tests ------------------------- */

test("new order: header krom onujayi full row append + record + log + lastSyncAt", async () => {
  await clientOk();
  const integration = await makeIntegration(state.store, "sheet-1");
  const order = await makeOrder(state.store);
  const version = engine.syncVersionOf(order);
  const event = await makeEvent(state.store, order, "newOrder", version);
  const sheet = new FakeSheet(DEFAULT_HEADERS);

  const res = await processEvent(event, sheet, state.store);
  assert.equal(res.ok, true);
  assert.equal(res.action, "append");
  assert.equal(res.rowIndex, 2);
  assert.equal(sheet.dataRows().length, 1);

  const row = sheet.dataRows()[0];
  assert.deepEqual(
    row.slice(0, DEFAULT_HEADERS.length).map((v) => (v === undefined ? "" : v)),
    rowByKey(order, { phoneMasking: false })
  );

  const record = await GoogleSheetSyncRecord.findOne({ sheetId: integration.sheetId, orderId: order._id });
  assert.ok(record);
  assert.equal(record.rowIndex, 2);
  assert.equal(record.lastSyncedVersion, version);

  const freshEvent = await GoogleSheetSyncEvent.findById(event._id);
  assert.equal(freshEvent.status, "done");

  const log = await GoogleSyncLog.findOne({ store: state.store._id, success: true });
  assert.ok(log);
  assert.equal(log.action, "append");

  const freshInt = await GoogleDriveIntegration.findById(integration._id);
  assert.ok(freshInt.lastSyncAt);
  assert.equal(freshInt.failCount, 0);
});

test("idempotency: same event abar → skip; dui kind e ekটাই row (duplicate nei)", async () => {
  await clientOk();
  await makeIntegration(state.store, "sheet-2");
  const order = await makeOrder(state.store);
  const event = await makeEvent(state.store, order, "newOrder", engine.syncVersionOf(order));
  const sheet = new FakeSheet(DEFAULT_HEADERS);

  await processEvent(event, sheet, state.store);
  const again = await processEvent(event, sheet, state.store);
  assert.equal(again.skipped, true);
  assert.equal(sheet.dataRows().length, 1);

  order.status = "confirmed";
  await order.save();
  const event2 = await makeEvent(state.store, order, "statusChange", engine.syncVersionOf(order));
  const res2 = await processEvent(event2, sheet, state.store);
  assert.equal(res2.action, "update");
  assert.equal(sheet.dataRows().length, 1);
  assert.equal(sheet.cell(2, 0), order.orderNumber);
  assert.equal(sheet.cell(2, 2), "confirmed");

  const record = await GoogleSheetSyncRecord.findOne({ sheetId: "sheet-2", orderId: order._id });
  assert.equal(record.rowIndex, 2);
  assert.equal(record.lastSyncedVersion, event2.version);
});

test("foreign column insert + reorder: mapped column e value jay, foreign cell ashol", async () => {
  await clientOk();
  await makeIntegration(state.store, "sheet-3");
  const headers = [
    "Order ID", "Date", "Status", "Customer name", "Phone", "District",
    "Notes", "Address", "Items", "Subtotal", "Delivery charge", "Discount",
    "Total", "Payment method", "Payment status", "Source", "Customer note",
  ];
  const sheet = new FakeSheet(headers);
  const order = await makeOrder(state.store);
  const event = await makeEvent(state.store, order, "newOrder", engine.syncVersionOf(order));

  await processEvent(event, sheet, state.store);
  const notesIdx = headers.indexOf("Notes");
  const addrIdx = headers.indexOf("Address");
  assert.equal(sheet.cell(2, notesIdx), "");
  assert.equal(sheet.cell(2, addrIdx), "House 12, Road 5, Dhanmondi, Dhaka, 1209");

  // owner nijer note likhlo Notes column e — porer update te ashboi na
  sheet.grid[1][notesIdx] = "owner er note";
  order.status = "shipped";
  await order.save();
  const event2 = await makeEvent(state.store, order, "statusChange", engine.syncVersionOf(order));
  await processEvent(event2, sheet, state.store);

  assert.equal(sheet.cell(2, notesIdx), "owner er note");
  assert.equal(sheet.cell(2, 2), "shipped");
  assert.equal(sheet.cell(2, addrIdx), "House 12, Road 5, Dhanmondi, Dhaka, 1209");
});

test("Order ID column right e shorale anchor sekhane — left column o lekha hoy", async () => {
  await clientOk();
  await makeIntegration(state.store, "sheet-4");
  const headers = ["Note", "Date", "Order ID"];
  for (const h of DEFAULT_HEADERS) if (!headers.includes(h)) headers.push(h);
  const sheet = new FakeSheet(headers);
  const order = await makeOrder(state.store);
  const event = await makeEvent(state.store, order, "newOrder", engine.syncVersionOf(order));

  await processEvent(event, sheet, state.store);
  assert.equal(sheet.cell(2, 0), ""); // foreign "Note" col untouched
  assert.equal(sheet.cell(2, 1), fmtDate(order.createdAt));
  assert.equal(sheet.cell(2, 2), order.orderNumber);
  assert.equal(sheet.cell(2, 3), "pending");
  assert.equal(sheet.dataRows().length, 1);
});

test("row delete hole re-append — duplicate hobe na, mapping notun row e", async () => {
  await clientOk();
  await makeIntegration(state.store, "sheet-5");
  const sheet = new FakeSheet(DEFAULT_HEADERS);
  const orderA = await makeOrder(state.store);
  const orderB = await makeOrder(state.store);

  const evA = await makeEvent(state.store, orderA, "newOrder", engine.syncVersionOf(orderA));
  const evB = await makeEvent(state.store, orderB, "newOrder", engine.syncVersionOf(orderB));
  await processEvent(evA, sheet, state.store);
  await processEvent(evB, sheet, state.store);
  assert.equal(sheet.dataRows().length, 2);

  // malik orderA er row delete korlo
  sheet.deleteDataRow(2);
  assert.equal(sheet.dataRows().length, 1);

  orderA.status = "confirmed";
  await orderA.save();
  const evA2 = await makeEvent(state.store, orderA, "statusChange", engine.syncVersionOf(orderA));
  const res = await processEvent(evA2, sheet, state.store);
  assert.equal(res.action, "append");

  assert.equal(sheet.dataRows().length, 2);
  const ids = sheet.dataRows().map((r) => r[0]);
  assert.equal(ids.filter((v) => v === orderA.orderNumber).length, 1);

  const recordA = await GoogleSheetSyncRecord.findOne({ sheetId: "sheet-5", orderId: orderA._id });
  assert.equal(recordA.rowIndex, 3);
});

test("sort korle mapping repair — column A theke row khuje update", async () => {
  await clientOk();
  await makeIntegration(state.store, "sheet-6");
  const sheet = new FakeSheet(DEFAULT_HEADERS);
  const orderA = await makeOrder(state.store);
  const orderB = await makeOrder(state.store);

  await processEvent(await makeEvent(state.store, orderA, "newOrder", engine.syncVersionOf(orderA)), sheet, state.store);
  await processEvent(await makeEvent(state.store, orderB, "newOrder", engine.syncVersionOf(orderB)), sheet, state.store);

  // malik sort korlo — row swap
  sheet.swapDataRows(2, 3);

  orderA.status = "delivered";
  await orderA.save();
  const evA2 = await makeEvent(state.store, orderA, "statusChange", engine.syncVersionOf(orderA));
  const res = await processEvent(evA2, sheet, state.store);
  assert.equal(res.action, "update");
  assert.equal(res.rowIndex, 3);

  assert.equal(sheet.cell(3, 0), orderA.orderNumber);
  assert.equal(sheet.cell(3, 2), "delivered");
  const recordA = await GoogleSheetSyncRecord.findOne({ sheetId: "sheet-6", orderId: orderA._id });
  assert.equal(recordA.rowIndex, 3);

  const log = await GoogleSyncLog.findOne({ orderId: orderA._id, success: true, action: "update" });
  assert.match(log.message, /remap/);
});

test("header rename → needs_attention + message + notify ekbar; repair + resync", async () => {
  await clientOk();
  await makeIntegration(state.store, "sheet-7");
  const headers = DEFAULT_HEADERS.slice();
  headers[2] = "STAT"; // "Status" rename hoye geche
  const sheet = new FakeSheet(headers);
  const order = await makeOrder(state.store);
  const event = await makeEvent(state.store, order, "newOrder", engine.syncVersionOf(order));

  const notified = [];
  const notify = async (storeId, integration, msg) => {
    notified.push(msg);
    return { ok: true };
  };

  const res = await processEvent(event, sheet, state.store, notify);
  assert.equal(res.deferred, true);
  assert.equal(sheet.dataRows().length, 0);

  let fresh = await GoogleDriveIntegration.findOne({ store: state.store._id });
  assert.equal(fresh.status, "needs_attention");
  assert.match(fresh.attentionMessage, /Status/);

  const evFresh = await GoogleSheetSyncEvent.findById(event._id);
  assert.equal(evFresh.status, "pending"); // hariye jay ni — retry button e asbe

  // same attention e duibar notify na
  await processEvent(event, sheet, state.store, notify);
  assert.equal(notified.length, 1);

  // repair headers — foreign cell ashbei na
  const repaired = await engine.repairHeaders(state.store._id, depsFor(sheet, notify));
  assert.deepEqual(repaired.repaired, ["Status"]);
  assert.equal(sheet.grid[0][2], "STAT"); // rename kora cell ashol
  assert.equal(sheet.grid[0][16], "Status"); // khali slot e notun header

  // ekhon sync cholbe
  const res3 = await processEvent(event, sheet, state.store, notify);
  assert.equal(res3.ok, true);
  assert.equal(sheet.dataRows().length, 1);
  assert.equal(sheet.cell(2, 16), "pending");

  fresh = await GoogleDriveIntegration.findOne({ store: state.store._id });
  assert.equal(fresh.status, "active");
  assert.equal(fresh.attentionMessage, "");
});

test("formula injection: = + - @ shuru hole text hisebe lekha (quote prefix)", async () => {
  await clientOk();
  await makeIntegration(state.store, "sheet-8");
  const sheet = new FakeSheet(DEFAULT_HEADERS);
  const order = await makeOrder(state.store, {
    customerName: '=HYPERLINK("http://evil.example","x")',
    orderNote: "@SUM(A1:A9)",
    address: "+cmd|' /C calc'!A0",
    items: [
      { product: new mongoose.Types.ObjectId(), title: "-minus", quantity: 1, unitPrice: 5, price: 5 },
    ],
  });
  const event = await makeEvent(state.store, order, "newOrder", engine.syncVersionOf(order));
  await processEvent(event, sheet, state.store);

  assert.ok(sheet.cell(2, 3).startsWith("'="));
  assert.ok(sheet.cell(2, 6).startsWith("'+"));
  assert.equal(sheet.cell(2, 7), "1x -minus"); // qty prefix thakay injection risk nei
  assert.ok(sheet.cell(2, 15).startsWith("'@"));
});

test("token revoked → needs_reconnect + event pending (queue ei thake); re-auth e heal", async () => {
  let authBroken = true;
  googleDrive.ensureUsableClient = async (integration) => {
    if (authBroken) {
      integration.status = "needs_reconnect";
      await integration.save();
      return null;
    }
    return { fakeClient: true };
  };
  await makeIntegration(state.store, "sheet-9");
  const sheet = new FakeSheet(DEFAULT_HEADERS);
  const order = await makeOrder(state.store);
  const event = await makeEvent(state.store, order, "newOrder", engine.syncVersionOf(order));

  const res = await processEvent(event, sheet, state.store);
  assert.equal(res.deferred, true);
  assert.equal(sheet.dataRows().length, 0);

  let fresh = await GoogleDriveIntegration.findOne({ store: state.store._id });
  assert.equal(fresh.status, "needs_reconnect");
  const evFresh = await GoogleSheetSyncEvent.findById(event._id);
  assert.equal(evFresh.status, "pending");

  // abar connect korar por status active — sync abar chole
  authBroken = false;
  await GoogleDriveIntegration.updateOne({ store: state.store._id }, { $set: { status: "active" } });
  const res2 = await processEvent(event, sheet, state.store);
  assert.equal(res2.ok, true);
  assert.equal(sheet.dataRows().length, 1);
  fresh = await GoogleDriveIntegration.findOne({ store: state.store._id });
  assert.equal(fresh.status, "active");
});

test("Google down hole order flow abhabe thake: event failed + failCount, recovery e reset", async () => {
  await clientOk();
  await makeIntegration(state.store, "sheet-10");
  const sheet = new FakeSheet(DEFAULT_HEADERS);
  const order = await makeOrder(state.store);
  const event = await makeEvent(state.store, order, "newOrder", engine.syncVersionOf(order));

  let down = true;
  const deps = {
    makeApi: () => {
      const api = makeFakeApi(sheet);
      if (down) {
        api.get = async () => {
          throw new Error("ECONNRESET network down");
        };
      }
      return api;
    },
    notify: async () => ({ ok: true }),
  };

  await assert.rejects(
    engine.processGoogleSyncEvent({ eventId: String(event._id), storeId: String(state.store._id) }, deps),
    /ECONNRESET/
  );
  // queue er final failure path — inline runner jei kaj kore
  await GoogleSheetSyncEvent.updateOne({ _id: event._id }, { $set: { status: "pending" } });
  await assert.rejects(engine.processInline({ eventId: String(event._id), storeId: String(state.store._id) }, deps), /ECONNRESET/);

  let fresh = await GoogleSheetSyncEvent.findById(event._id);
  assert.equal(fresh.status, "failed");
  assert.equal(fresh.attempts, 1);
  assert.match(fresh.lastError, /ECONNRESET/);
  let freshInt = await GoogleDriveIntegration.findOne({ store: state.store._id });
  assert.equal(freshInt.failCount, 1);
  const failLog = await GoogleSyncLog.findOne({ store: state.store._id, success: false });
  assert.ok(failLog);

  // Google ferot ashlo → retry e success, failCount reset
  down = false;
  fresh.status = "pending";
  await fresh.save();
  const res = await engine.processGoogleSyncEvent({ eventId: String(event._id), storeId: String(state.store._id) }, deps);
  assert.equal(res.ok, true);
  freshInt = await GoogleDriveIntegration.findOne({ store: state.store._id });
  assert.equal(freshInt.failCount, 0);
  assert.ok(freshInt.lastSyncAt);
});

test("tenant isolation: store A er event shudhu A er sheet e lekhe", async () => {
  await clientOk();
  const sheetA = new FakeSheet(DEFAULT_HEADERS);
  const sheetB = new FakeSheet(DEFAULT_HEADERS);
  const sheets = { "sheet-A": sheetA, "sheet-B": sheetB };
  const deps = {
    makeApi: (_client, sheetId) => makeFakeApi(sheets[sheetId]),
    notify: async () => ({ ok: true }),
  };

  await makeIntegration(state.store, "sheet-A");
  await makeIntegration(state.otherStore, "sheet-B");
  const orderA = await makeOrder(state.store);
  const orderB = await makeOrder(state.otherStore);

  const evA = await makeEvent(state.store, orderA, "newOrder", engine.syncVersionOf(orderA));
  await engine.processGoogleSyncEvent({ eventId: String(evA._id), storeId: String(state.store._id) }, deps);

  assert.equal(sheetA.dataRows().length, 1);
  assert.equal(sheetB.dataRows().length, 0);
  assert.equal(sheetA.cell(2, 0), orderA.orderNumber);

  const evB = await makeEvent(state.otherStore, orderB, "newOrder", engine.syncVersionOf(orderB));
  await engine.processGoogleSyncEvent({ eventId: String(evB._id), storeId: String(state.otherStore._id) }, deps);

  assert.equal(sheetB.dataRows().length, 1);
  assert.equal(sheetA.dataRows().length, 1);
  assert.equal(sheetB.cell(2, 0), orderB.orderNumber);
});

test("per-store serialization: same store er duita event ek shathe chole na (min interval)", async () => {
  const starts = [];
  const p1 = engine.withStoreLock("lock-store", async () => {
    starts.push(Date.now());
  });
  const p2 = engine.withStoreLock("lock-store", async () => {
    starts.push(Date.now());
  });
  await Promise.all([p1, p2]);
  assert.equal(starts.length, 2);
  assert.ok(starts[1] - starts[0] >= 20, `serialize hoy ni: ${starts[1] - starts[0]}ms`);
});

test("queueOrderEvent: toggle off hole skip; same version dedupe; feature off hole skip", async () => {
  const integration = await makeIntegration(state.store, "sheet-11", {
    syncEvents: { newOrder: false, statusChange: true, payment: true, courier: true },
  });
  const order = await makeOrder(state.store);
  const version = engine.syncVersionOf(order);

  let res = await engine.queueOrderEvent(state.store._id, order._id, "newOrder", version);
  assert.equal(res.skipped, true);
  assert.equal(queued.length, 0);

  integration.syncEvents.newOrder = true;
  await integration.save();
  res = await engine.queueOrderEvent(state.store._id, order._id, "newOrder", version);
  assert.equal(res.queued, true);
  assert.equal(queued.length, 1);

  // same kind + same version — abar queue hobe na
  res = await engine.queueOrderEvent(state.store._id, order._id, "newOrder", version);
  assert.equal(res.skipped, true);
  assert.equal(queued.length, 1);

  // feature nei — skip
  const basicOrder = await makeOrder(state.basicStore);
  res = await engine.queueOrderEvent(state.basicStore._id, basicOrder._id, "newOrder", engine.syncVersionOf(basicOrder));
  assert.equal(res.skipped, true);
  assert.equal(queued.length, 1);
});

test("retryStore: stale record + failed event abar queue e", async () => {
  await makeIntegration(state.store, "sheet-12");
  const orderA = await makeOrder(state.store);
  const orderB = await makeOrder(state.store);
  await GoogleSheetSyncRecord.create({
    store: state.store._id, sheetId: "sheet-12", orderId: orderA._id,
    rowIndex: 2, lastSyncedVersion: "stale-version",
  });
  const failed = await GoogleSheetSyncEvent.create({
    store: state.store._id, orderId: orderB._id, kind: "statusChange",
    version: "v-fail", status: "failed", lastError: "x",
  });

  const res = await engine.retryStore(state.store._id);
  assert.equal(res.queued, 2);
  const eventIds = queued.map((p) => String(p.eventId));
  assert.ok(eventIds.includes(String(failed._id)));

  const retryEvent = await GoogleSheetSyncEvent.findOne({ store: state.store._id, kind: "retry" });
  assert.ok(retryEvent);
  assert.ok(eventIds.includes(String(retryEvent._id)));
  assert.equal(retryEvent.version, engine.syncVersionOf(orderA));
});

test("retryStore: integration nei → 400; needs_reconnect → 400", async () => {
  await assert.rejects(engine.retryStore(state.store._id), /Google connect kora nei/);
  await makeIntegration(state.store, "sheet-13", { status: "needs_reconnect" });
  await assert.rejects(engine.retryStore(state.store._id), /abar Connect korun/);
});

test("phoneMasking chaile sheet e phone mask hoy", async () => {
  await clientOk();
  await makeIntegration(state.store, "sheet-14", { phoneMasking: true });
  const sheet = new FakeSheet(DEFAULT_HEADERS);
  const order = await makeOrder(state.store);
  const event = await makeEvent(state.store, order, "newOrder", engine.syncVersionOf(order));
  await processEvent(event, sheet, state.store);

  assert.equal(sheet.cell(2, 4), "017***678");
  assert.notEqual(sheet.cell(2, 4), "01712345678");
});

/* ------------------------------ route tests ------------------------------ */

function as(method, url, body, slug) {
  const req = request(state.app)[method](url)
    .set("x-store-slug", slug || "sync-shop")
    .set("Authorization", `Bearer ${state.token}`);
  return body === undefined ? req : req.send(body);
}

test("GET /google/log: dokaner sync log fire", async () => {
  await makeIntegration(state.store, "sheet-15");
  await GoogleSyncLog.create({ store: state.store._id, sheetId: "sheet-15", action: "append", success: true, message: "append row 2" });
  const res = await as("get", "/api/integrations/google/log");
  assert.equal(res.status, 200);
  assert.equal(res.body.log.length, 1);
  assert.equal(res.body.log[0].action, "append");
});

test("POST /google/retry: integration nei → 400; thakle pending/failed queue hoy", async () => {
  const noInt = await as("post", "/api/integrations/google/retry");
  assert.equal(noInt.status, 400);

  await makeIntegration(state.store, "sheet-16");
  const order = await makeOrder(state.store);
  await GoogleSheetSyncEvent.create({
    store: state.store._id, orderId: order._id, kind: "statusChange",
    version: "v1", status: "failed", lastError: "x",
  });
  const ok = await as("post", "/api/integrations/google/retry");
  assert.equal(ok.status, 200);
  assert.equal(ok.body.queued, 1);

  const audit = await AuditLog.findOne({ store: state.store._id, action: "integration.google.retry" });
  assert.ok(audit);
});

test("POST /google/repair-headers: integration nei → 400", async () => {
  const res = await as("post", "/api/integrations/google/repair-headers");
  assert.equal(res.status, 400);
  assert.match(res.body.message, /Google connect kora nei/);
});

test("GET /google/status: attentionMessage o ashe", async () => {
  await makeIntegration(state.store, "sheet-17", {
    status: "needs_attention",
    attentionMessage: "Header missing: Status",
  });
  const res = await as("get", "/api/integrations/google/status");
  assert.equal(res.status, 200);
  assert.equal(res.body.status, "needs_attention");
  assert.equal(res.body.attentionMessage, "Header missing: Status");
});

test("sanitizeCell ar rowByKey: hobe na bole kono unexpected cell value", async () => {
  const order = await makeOrder(state.store);
  const row = rowByKey(order, { phoneMasking: false });
  assert.equal(row.length, DEFAULT_HEADERS.length);
  assert.equal(row[0], order.orderNumber);
  assert.equal(row[5], "Dhaka");
  assert.equal(row[8], "2500"); // subtotal = item sum
  assert.equal(row[9], "60"); // delivery charge
  assert.equal(row[10], "100"); // discount
  assert.equal(row[11], "2460"); // total
  assert.equal(row[15], "Call before delivery");
  assert.equal(sanitizeCell("=1+1"), "'=1+1");
  assert.equal(sanitizeCell("plain"), "plain");
});

/* --------------------------- phase 4: test row + export --------------------------- */

test("testRow: fake sheet e TEST row append — record bane na, log action test_row", async () => {
  await clientOk();
  await makeIntegration(state.store, "sheet-18", { phoneMasking: true, status: "needs_attention" });
  const sheet = new FakeSheet(DEFAULT_HEADERS);

  const res = await engine.testRow(state.store._id, depsFor(sheet));
  assert.equal(res.ok, true);
  assert.equal(res.rowIndex, 2);
  assert.match(res.orderId, /^TEST-\d+$/);
  assert.equal(sheet.dataRows().length, 1);
  assert.equal(sheet.cell(2, 0), res.orderId);
  assert.equal(sheet.cell(2, 4), "017***000"); // phoneMasking on — test phone mask
  assert.equal(sheet.cell(2, 15), "Test row — delete korte paren");

  // test row er kono SyncRecord nei — porer real sync e duplicate hobe na
  assert.equal(await GoogleSheetSyncRecord.countDocuments({ sheetId: "sheet-18" }), 0);
  const log = await GoogleSyncLog.findOne({ store: state.store._id, action: "test_row", success: true });
  assert.ok(log);

  // header thik thakle purono attention clear
  const fresh = await GoogleDriveIntegration.findOne({ store: state.store._id });
  assert.equal(fresh.status, "active");
  assert.equal(fresh.attentionMessage, "");
});

test("testRow: header missing → 422 + needs_attention; integration nei → 400", async () => {
  await clientOk();
  const headers = DEFAULT_HEADERS.slice();
  headers[2] = "STAT";
  const sheet = new FakeSheet(headers);

  await makeIntegration(state.store, "sheet-19");
  await assert.rejects(engine.testRow(state.store._id, depsFor(sheet)), /Header missing: Status/);
  const fresh = await GoogleDriveIntegration.findOne({ store: state.store._id });
  assert.equal(fresh.status, "needs_attention");
  assert.match(fresh.attentionMessage, /Status/);

  await GoogleDriveIntegration.deleteMany({});
  await assert.rejects(engine.testRow(state.store._id, depsFor(sheet)), /Google connect kora nei/);
});

test("exportOrders: range er order queue hoy, fresh synced skip, retry-kind event bane", async () => {
  await makeIntegration(state.store, "sheet-20");
  const inRange = new Date("2026-11-05T10:00:00");
  const orderFresh = await makeOrder(state.store, { createdAt: inRange });
  const orderStale = await makeOrder(state.store, { createdAt: new Date("2026-11-06T10:00:00") });
  const orderNew = await makeOrder(state.store, { createdAt: new Date("2026-11-07T10:00:00") });
  const orderOutside = await makeOrder(state.store, { createdAt: new Date("2026-10-01T10:00:00") });

  await GoogleSheetSyncRecord.create({
    store: state.store._id, sheetId: "sheet-20", orderId: orderFresh._id,
    rowIndex: 2, lastSyncedVersion: engine.syncVersionOf(orderFresh),
  });
  await GoogleSheetSyncRecord.create({
    store: state.store._id, sheetId: "sheet-20", orderId: orderStale._id,
    rowIndex: 3, lastSyncedVersion: "purano",
  });

  const res = await engine.exportOrders(state.store._id, { from: "2026-11-01", to: "2026-11-07" });
  assert.equal(res.total, 3); // outside range count hoy ni
  assert.equal(res.skipped, 1); // fresh record
  assert.equal(res.queued, 2); // stale + notun

  const retryEvents = await GoogleSheetSyncEvent.find({ store: state.store._id, kind: "retry" });
  assert.equal(retryEvents.length, 2);
  const ids = retryEvents.map((e) => String(e.orderId));
  assert.ok(ids.includes(String(orderStale._id)));
  assert.ok(ids.includes(String(orderNew._id)));

  // abar run → shob fresh (retry event version match na korleo record update hoyni — events dedupe)
  const res2 = await engine.exportOrders(state.store._id, { from: "2026-11-01", to: "2026-11-07" });
  assert.equal(res2.queued, 0); // same version er retry event upsert hoy — notun enqueue nei
});

test("exportOrders validation: bad date / from>to / 93+ din / future / no integration", async () => {
  await makeIntegration(state.store, "sheet-21");
  await assert.rejects(engine.exportOrders(state.store._id, { from: "2026-11-1", to: "2026-11-30" }), /From date thik nei/);
  await assert.rejects(engine.exportOrders(state.store._id, { from: "2026-11-30", to: "2026-11-01" }), /age hote hobe/);
  await assert.rejects(engine.exportOrders(state.store._id, { from: "2026-08-01", to: "2026-11-30" }), /93 diner beshi/);
  await assert.rejects(engine.exportOrders(state.store._id, { from: "2026-11-01", to: "2026-12-05" }), /Future date/);

  await GoogleDriveIntegration.updateOne({ store: state.store._id }, { $set: { status: "needs_reconnect" } });
  await assert.rejects(engine.exportOrders(state.store._id, { from: "2026-11-01", to: "2026-11-07" }), /abar Connect korun/);
  await GoogleDriveIntegration.deleteMany({});
  await assert.rejects(engine.exportOrders(state.store._id, { from: "2026-11-01", to: "2026-11-07" }), /Google connect kora nei/);
});

/* --------------------------- phase 4: route tests --------------------------- */

test("PATCH /google/settings: syncEvents + phoneMasking save hoy, audit thake; invalid → 400", async () => {
  const noInt = await as("patch", "/api/integrations/google/settings", { syncEvents: { newOrder: false } });
  assert.equal(noInt.status, 400);

  await makeIntegration(state.store, "sheet-22");
  const ok = await as("patch", "/api/integrations/google/settings", {
    syncEvents: { newOrder: false, courier: false },
    phoneMasking: true,
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.syncEvents.newOrder, false);
  assert.equal(ok.body.syncEvents.statusChange, true); // chhoya hoyni
  assert.equal(ok.body.syncEvents.courier, false);
  assert.equal(ok.body.phoneMasking, true);

  const audit = await AuditLog.findOne({ store: state.store._id, action: "integration.google.settings" });
  assert.ok(audit);
  assert.equal(audit.oldValue.syncEvents.newOrder, true);
  assert.equal(audit.newValue.phoneMasking, true);

  const bad = await as("patch", "/api/integrations/google/settings", { syncEvents: { newOrder: "yes" } });
  assert.equal(bad.status, 400);
  const bad2 = await as("patch", "/api/integrations/google/settings", { phoneMasking: "yes" });
  assert.equal(bad2.status, 400);
  const empty = await as("patch", "/api/integrations/google/settings", {});
  assert.equal(empty.status, 400);
});

test("POST /google/test-row: engine result fire + audit; GoogleSyncError status passthrough", async () => {
  const orig = engine.testRow;
  engine.testRow = async () => ({ ok: true, rowIndex: 7, orderId: "TEST-1" });
  try {
    await makeIntegration(state.store, "sheet-23");
    const res = await as("post", "/api/integrations/google/test-row");
    assert.equal(res.status, 200);
    assert.equal(res.body.rowIndex, 7);
    const audit = await AuditLog.findOne({ store: state.store._id, action: "integration.google.test_row" });
    assert.ok(audit);
  } finally {
    engine.testRow = orig;
  }

  engine.testRow = async () => {
    throw new engine.GoogleSyncError("Header missing: Status", 422);
  };
  try {
    const err = await as("post", "/api/integrations/google/test-row");
    assert.equal(err.status, 422);
    assert.match(err.body.message, /Header missing/);
  } finally {
    engine.testRow = orig;
  }
});

test("POST /google/export: audit with from/to + engine result; bad body → 400", async () => {
  const orig = engine.exportOrders;
  engine.exportOrders = async (storeId, body) => {
    assert.deepEqual(body, { from: "2026-11-01", to: "2026-11-07" });
    return { total: 3, queued: 2, skipped: 1 };
  };
  try {
    await makeIntegration(state.store, "sheet-24");
    const res = await as("post", "/api/integrations/google/export", { from: "2026-11-01", to: "2026-11-07" });
    assert.equal(res.status, 200);
    assert.equal(res.body.total, 3);
    assert.equal(res.body.queued, 2);
    const audit = await AuditLog.findOne({ store: state.store._id, action: "integration.google.export" });
    assert.ok(audit);
    assert.equal(audit.newValue.from, "2026-11-01");
    assert.equal(audit.newValue.queued, 2);
  } finally {
    engine.exportOrders = orig;
  }

  const bad = await as("post", "/api/integrations/google/export", { from: "2026-11-1", to: "2026-11-07" });
  assert.equal(bad.status, 400);
  assert.match(bad.body.message, /From date thik nei/);
});

test("syncJobId: BullMQ-er custom jobId rule mane (purono colon-format prod-e throw korto)", () => {
  const id = queueModule.syncJobId({
    storeId: "68f1a2b3c4d5e6f7a8b9c0d1",
    eventId: "68f1a2b3c4d5e6f7a8b9c0d2",
  });
  // bullmq classes/job.js: jobId e kolon thakle exactly 3 part lagbe, na hole throw
  const bullmqAllows = (jobId) => !(jobId.includes(":") && jobId.split(":").length !== 3);
  assert.ok(bullmqAllows(id), "rejected by BullMQ: " + id);
  assert.equal(id.split("-")[0], "gds");
  assert.ok(id.length < 120);
  assert.ok(!bullmqAllows("gds:68f1a2b3c4d5e6f7a8b9c0d1:68f1a2b3c4d5e6f7a8b9c0d2:mk3j2"),
    "colon-based id must NOT be accepted");
});
