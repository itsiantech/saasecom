process.env.JWT_SECRET = "google-drive-test-secret";
process.env.GOOGLE_CLIENT_ID = "test-client-id.apps.googleusercontent.com";
process.env.GOOGLE_CLIENT_SECRET = "test-client-secret";
process.env.APP_URL = "https://platform.test";
process.env.PLATFORM_DOMAIN = "platform.test";

const { test, before, after, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const request = require("supertest");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");

const { tenantStorage } = require("../lib/tenantContext");
const secretBox = require("../lib/secretBox");
const googleDrive = require("../services/googleDrive");
const {
  GOOGLE_DRIVE_SCHEMA_VERSION,
  GOOGLE_DRIVE_COLUMNS,
  headersForVersion,
  sanitizeCell,
} = require("../lib/googleDriveColumns");
const Plan = require("../models/Plan");
const Store = require("../models/Store");
const User = require("../models/User");
const Settings = require("../models/Settings");
const AuditLog = require("../models/AuditLog");
const GoogleOAuthState = require("../models/GoogleOAuthState");
const GoogleDriveIntegration = require("../models/GoogleDriveIntegration");

const state = {};

function tokenFor(user) {
  return jwt.sign({ id: String(user._id), role: user.role }, process.env.JWT_SECRET, { expiresIn: "1h" });
}

function as(method, url, body, token) {
  const req = request(state.app)[method](url)
    .set("x-store-slug", "gd-shop")
    .set("Authorization", `Bearer ${token || state.token}`);
  return body === undefined ? req : req.send(body);
}

async function makeState(overrides = {}) {
  return GoogleOAuthState.create({
    state: "a".repeat(48),
    nonce: "b".repeat(24),
    storeId: state.store._id,
    userId: state.owner._id,
    returnTo: "https://custom.example/admin.html",
    ...overrides,
  });
}

before(async () => {
  state.mongo = await MongoMemoryServer.create();
  await mongoose.connect(state.mongo.getUri("googledrive"));
  await Promise.all([
    Plan.init(), Store.init(), User.init(), Settings.init(),
    AuditLog.init(), GoogleOAuthState.init(), GoogleDriveIntegration.init(),
  ]);

  state.plan = await Plan.create({
    name: "Pro", slug: "pro", price: 0, limits: { products: 0, orders: 0 },
    features: { googleDriveSync: true },
  });
  state.basicPlan = await Plan.create({
    name: "Basic", slug: "basic", price: 0, limits: { products: 0, orders: 0 },
  });
  state.owner = await User.create({ name: "Owner", email: "gd-owner@example.com", role: "customer" });
  state.store = await Store.create({
    name: "GD Shop", slug: "gd-shop", owner: state.owner._id, plan: state.plan._id,
    customDomain: "custom.example", customDomainStatus: "verified",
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
beforeEach(async () => {
  await GoogleDriveIntegration.deleteMany({});
  await GoogleOAuthState.deleteMany({});
  stubs.tokensFromCode = googleDrive.tokensFromCode;
  stubs.emailOf = googleDrive.emailOf;
  stubs.createStoreSpreadsheet = googleDrive.createStoreSpreadsheet;
  stubs.sheetAccessible = googleDrive.sheetAccessible;
  stubs.revokeToken = googleDrive.revokeToken;
  stubs.oauthClient = googleDrive.oauthClient;
});
afterEach(() => {
  googleDrive.tokensFromCode = stubs.tokensFromCode;
  googleDrive.emailOf = stubs.emailOf;
  googleDrive.createStoreSpreadsheet = stubs.createStoreSpreadsheet;
  googleDrive.sheetAccessible = stubs.sheetAccessible;
  googleDrive.revokeToken = stubs.revokeToken;
  googleDrive.oauthClient = stubs.oauthClient;
});

/* ------------------------------ connect ------------------------------ */

test("connect URL: offline consent + drive.file scope + state record bound to store/user", async () => {
  const res = await as("get", "/api/integrations/google/connect");
  assert.equal(res.status, 200);
  const url = new URL(res.body.url);
  assert.equal(url.searchParams.get("access_type"), "offline");
  assert.equal(url.searchParams.get("prompt"), "consent");
  assert.equal(url.searchParams.get("scope"), "https://www.googleapis.com/auth/drive.file");
  assert.equal(url.searchParams.get("redirect_uri"), "https://platform.test/api/integrations/google/callback");
  const rawState = url.searchParams.get("state");
  assert.match(rawState, /^[0-9a-f]{48}\.[0-9a-f]{24}$/);
  const record = await GoogleOAuthState.findOne({ state: rawState.split(".")[0] });
  assert.ok(record);
  assert.equal(String(record.storeId), String(state.store._id));
  assert.equal(String(record.userId), String(state.owner._id));
  assert.equal(record.usedAt, null);
});

test("connect: returnTo foreign host e 400, store er custom domain e ok", async () => {
  const bad = await as("get", "/api/integrations/google/connect?returnTo=https%3A%2F%2Fevil.example%2Fdashboard.html");
  assert.equal(bad.status, 400);
  const good = await as("get", "/api/integrations/google/connect?returnTo=https%3A%2F%2Fcustom.example%2Fadmin.html");
  assert.equal(good.status, 200);
  const platform = await as("get", "/api/integrations/google/connect?returnTo=https%3A%2F%2Fplatform.test%2Fdashboard.html");
  assert.equal(platform.status, 200);
});

test("connect: googleDriveSync feature off hole 403 feature_locked", async () => {
  await Store.updateOne({ _id: state.store._id }, { $set: { plan: state.basicPlan._id } });
  try {
    const res = await as("get", "/api/integrations/google/connect");
    assert.equal(res.status, 403);
    assert.equal(res.body.code, "feature_locked");
  } finally {
    await Store.updateOne({ _id: state.store._id }, { $set: { plan: state.plan._id } });
  }
});

test("connect: client secret env missing hole 503 google_not_configured", async () => {
  const saved = process.env.GOOGLE_CLIENT_SECRET;
  delete process.env.GOOGLE_CLIENT_SECRET;
  try {
    const res = await as("get", "/api/integrations/google/connect");
    assert.equal(res.status, 503);
    assert.equal(res.body.code, "google_not_configured");
  } finally {
    process.env.GOOGLE_CLIENT_SECRET = saved;
  }
});

/* ------------------------------ callback ------------------------------ */

test("callback: happy path — integration + encrypted token + sheet + audit + redirect", async () => {
  const st = await makeState();
  googleDrive.tokensFromCode = async () => ({ refresh_token: "rt-secret-1", access_token: "at-1", expiry_date: Date.now() + 3600000 });
  googleDrive.emailOf = async () => "owner@gmail.com";
  googleDrive.createStoreSpreadsheet = async () => ({
    sheetId: "sheet-1", sheetUrl: "https://docs.google.com/spreadsheets/d/sheet-1", ordersGid: 0, logGid: 1,
  });
  googleDrive.sheetAccessible = async () => false;

  const res = await request(state.app).get(`/api/integrations/google/callback?state=${st.state}.${st.nonce}&code=c-1`);
  assert.equal(res.status, 303);
  assert.equal(res.headers.location, "https://custom.example/admin.html?google=ok");

  const integration = await GoogleDriveIntegration.findOne({ store: state.store._id }).select("+tokensEnc");
  assert.ok(integration);
  assert.equal(integration.email, "owner@gmail.com");
  assert.equal(integration.sheetId, "sheet-1");
  assert.equal(integration.ordersSheetGid, 0);
  assert.equal(integration.logSheetGid, 1);
  assert.equal(integration.schemaVersion, GOOGLE_DRIVE_SCHEMA_VERSION);
  assert.equal(integration.status, "active");
  assert.ok(integration.tokensEnc && integration.tokensEnc.startsWith("v1:"));
  assert.notEqual(integration.tokensEnc, JSON.stringify({ refresh_token: "rt-secret-1" }));
  const tokens = secretBox.decrypt(integration.tokensEnc);
  assert.equal(tokens.refresh_token, "rt-secret-1");

  const used = await GoogleOAuthState.findById(st._id);
  assert.ok(used.usedAt);
  const audit = await AuditLog.findOne({ action: "integration.google.connect" });
  assert.ok(audit);
  assert.equal(String(audit.store), String(state.store._id));
});

test("callback: existing sheet accessible hole notun sheet banay na", async () => {
  const st = await makeState({ state: "c".repeat(48), nonce: "d".repeat(24) });
  await GoogleDriveIntegration.create({
    store: state.store._id, email: "old@gmail.com", tokensEnc: "x",
    sheetId: "sheet-old", sheetUrl: "https://docs.google.com/spreadsheets/d/sheet-old", ordersSheetGid: 5, logSheetGid: 6,
  });
  let created = 0;
  googleDrive.tokensFromCode = async () => ({ refresh_token: "rt-2" });
  googleDrive.emailOf = async () => "owner@gmail.com";
  googleDrive.sheetAccessible = async () => true;
  googleDrive.createStoreSpreadsheet = async () => { created += 1; throw new Error("should not be called"); };

  const res = await request(state.app).get(`/api/integrations/google/callback?state=${st.state}.${st.nonce}&code=c-2`);
  assert.equal(res.status, 303);
  assert.equal(created, 0);
  const integration = await GoogleDriveIntegration.findOne({ store: state.store._id });
  assert.equal(integration.sheetId, "sheet-old");
  assert.equal(integration.email, "owner@gmail.com");
});

test("callback: sheet creation fail hole needs_attention — token + email thakbe", async () => {
  const st = await makeState({ state: "e".repeat(48), nonce: "f".repeat(24) });
  googleDrive.tokensFromCode = async () => ({ refresh_token: "rt-3" });
  googleDrive.emailOf = async () => "owner@gmail.com";
  googleDrive.sheetAccessible = async () => false;
  googleDrive.createStoreSpreadsheet = async () => { throw new Error("google down"); };

  const res = await request(state.app).get(`/api/integrations/google/callback?state=${st.state}.${st.nonce}&code=c-3`);
  assert.equal(res.status, 303);
  assert.equal(res.headers.location, "https://custom.example/admin.html?google=ok");
  const integration = await GoogleDriveIntegration.findOne({ store: state.store._id });
  assert.equal(integration.status, "needs_attention");
  assert.equal(integration.email, "owner@gmail.com");
});

test("callback: state missing / unknown / nonce mismatch e 400", async () => {
  const noState = await request(state.app).get("/api/integrations/google/callback?code=x");
  assert.equal(noState.status, 400);

  const unknown = await request(state.app).get("/api/integrations/google/callback?state=" + "9".repeat(48) + "." + "8".repeat(24) + "&code=x");
  assert.equal(unknown.status, 400);

  const st = await makeState();
  const badNonce = await request(state.app).get(`/api/integrations/google/callback?state=${st.state}.${"7".repeat(24)}&code=x`);
  assert.equal(badNonce.status, 400);
});

test("callback: state single-use — second callback reject", async () => {
  const st = await makeState({ state: "1".repeat(48), nonce: "2".repeat(24) });
  googleDrive.tokensFromCode = async () => ({ refresh_token: "rt-4" });
  googleDrive.emailOf = async () => "owner@gmail.com";
  googleDrive.createStoreSpreadsheet = async () => ({ sheetId: "s", sheetUrl: "u", ordersGid: 0, logGid: 1 });
  googleDrive.sheetAccessible = async () => false;

  const first = await request(state.app).get(`/api/integrations/google/callback?state=${st.state}.${st.nonce}&code=c-a`);
  assert.equal(first.status, 303);
  const second = await request(state.app).get(`/api/integrations/google/callback?state=${st.state}.${st.nonce}&code=c-b`);
  assert.equal(second.status, 400);
});

test("callback: expired state reject", async () => {
  const st = await makeState({ state: "3".repeat(48), nonce: "4".repeat(24) });
  await GoogleOAuthState.updateOne({ _id: st._id }, { $set: { createdAt: new Date(Date.now() - 20 * 60 * 1000) } });
  const res = await request(state.app).get(`/api/integrations/google/callback?state=${st.state}.${st.nonce}&code=x`);
  assert.equal(res.status, 400);
});

test("callback: google error=access_denied → returnTo te google=denied", async () => {
  const st = await makeState();
  const res = await request(state.app).get(`/api/integrations/google/callback?state=${st.state}.${st.nonce}&error=access_denied`);
  assert.equal(res.status, 303);
  assert.equal(res.headers.location, "https://custom.example/admin.html?google=denied");
});

test("callback: token exchange fail hole google=error redirect, integration banay na", async () => {
  const st = await makeState({ state: "5".repeat(48), nonce: "6".repeat(24) });
  googleDrive.tokensFromCode = async () => { throw new Error("bad code"); };
  const res = await request(state.app).get(`/api/integrations/google/callback?state=${st.state}.${st.nonce}&code=bad`);
  assert.equal(res.status, 303);
  assert.equal(res.headers.location, "https://custom.example/admin.html?google=error");
  assert.equal(await GoogleDriveIntegration.countDocuments({ store: state.store._id }), 0);
});

/* ------------------------------ status / disconnect ------------------------------ */

test("status: API te token ba encrypted blob kokhono jay na", async () => {
  await GoogleDriveIntegration.create({
    store: state.store._id, email: "owner@gmail.com",
    tokensEnc: googleDrive.encryptTokens({ refresh_token: "rt-super-secret" }),
    sheetId: "sheet-9", sheetUrl: "https://docs.google.com/spreadsheets/d/sheet-9", status: "active",
  });
  const res = await as("get", "/api/integrations/google/status");
  assert.equal(res.status, 200);
  assert.equal(res.body.connected, true);
  assert.equal(res.body.email, "owner@gmail.com");
  assert.equal(res.body.sheetUrl, "https://docs.google.com/spreadsheets/d/sheet-9");
  assert.ok(!("tokensEnc" in res.body));
  assert.ok(!res.text.includes("rt-super-secret"));
  assert.ok(!res.text.includes("tokensEnc"));
});

test("status: connect na thakle connected:false", async () => {
  await GoogleDriveIntegration.deleteMany({ store: state.store._id });
  const res = await as("get", "/api/integrations/google/status");
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { connected: false });
});

test("disconnect: revoke + delete + audit", async () => {
  await GoogleDriveIntegration.create({
    store: state.store._id, email: "owner@gmail.com",
    tokensEnc: googleDrive.encryptTokens({ refresh_token: "rt-5" }),
  });
  let revoked = 0;
  googleDrive.revokeToken = async () => { revoked += 1; };
  const res = await as("post", "/api/integrations/google/disconnect");
  assert.equal(res.status, 200);
  assert.equal(revoked, 1);
  assert.equal(await GoogleDriveIntegration.countDocuments({ store: state.store._id }), 0);
  const audit = await AuditLog.findOne({ action: "integration.google.disconnect" });
  assert.ok(audit);
  assert.equal(audit.oldValue.email, "owner@gmail.com");
});

test("disconnect: revoke fail holeo record delete hoy", async () => {
  await GoogleDriveIntegration.create({
    store: state.store._id, email: "owner@gmail.com",
    tokensEnc: googleDrive.encryptTokens({ refresh_token: "rt-6" }),
  });
  googleDrive.revokeToken = async () => { throw new Error("google 500"); };
  const res = await as("post", "/api/integrations/google/disconnect");
  assert.equal(res.status, 200);
  assert.equal(await GoogleDriveIntegration.countDocuments({ store: state.store._id }), 0);
});

/* ------------------------------ encryption & payload ------------------------------ */

test("encryptTokens: per-record IV + decrypt roundtrip", async () => {
  const a = googleDrive.encryptTokens({ refresh_token: "rt-x", access_token: "at-x" });
  const b = googleDrive.encryptTokens({ refresh_token: "rt-x", access_token: "at-x" });
  assert.notEqual(a, b);
  assert.equal(secretBox.decrypt(a).refresh_token, "rt-x");
  assert.equal(secretBox.decrypt(a).access_token, "at-x");
});

test("publicPayload: toJSON + payload dui path ei token bahir hoy na", async () => {
  const doc = await GoogleDriveIntegration.create({
    store: state.store._id, email: "a@b.c",
    tokensEnc: googleDrive.encryptTokens({ refresh_token: "rt-leak-test" }),
  });
  const payload = googleDrive.publicPayload(doc);
  assert.ok(!("tokensEnc" in payload));
  assert.ok(!JSON.stringify(payload).includes("rt-leak-test"));
  assert.ok(!JSON.stringify(doc.toJSON()).includes("rt-leak-test"));
  assert.ok(!("tokensEnc" in doc.toJSON()));
});

/* ------------------------------ formula injection + config ------------------------------ */

test("sanitizeCell: formula injection payload gulo text hoy", () => {
  assert.equal(sanitizeCell('=HYPERLINK("http://evil")'), "'=HYPERLINK(\"http://evil\")");
  assert.equal(sanitizeCell("=IMPORTXML(\"http://evil\",\"//x\")"), "'=IMPORTXML(\"http://evil\",\"//x\")");
  assert.equal(sanitizeCell("+cmd|' /C calc'!A0"), "'+cmd|' /C calc'!A0");
  assert.equal(sanitizeCell("@SUM(A1:A9)"), "'@SUM(A1:A9)");
  assert.equal(sanitizeCell("-1+1"), "'-1+1");
  assert.equal(sanitizeCell("\t=EVIL"), "'\t=EVIL");
  assert.equal(sanitizeCell("\r=EVIL"), "'\r=EVIL");
  assert.equal(sanitizeCell("01712345678"), "01712345678");
  assert.equal(sanitizeCell("Karim Uddin"), "Karim Uddin");
  assert.equal(sanitizeCell(null), "");
  assert.equal(sanitizeCell("x".repeat(60000)).length, 50000);
});

test("headersForVersion: schemaVersion 1 = fixed 16 headers in order", () => {
  const expected = [
    "Order ID", "Date", "Status", "Customer name", "Phone", "District", "Address", "Items",
    "Subtotal", "Delivery charge", "Discount", "Total", "Payment method", "Payment status",
    "Source", "Customer note",
  ];
  assert.deepEqual(headersForVersion(1), expected);
  assert.deepEqual(GOOGLE_DRIVE_COLUMNS.map((c) => c.header), expected);
  assert.deepEqual(headersForVersion(99), []);
});

test("sheetSetupRequests: Orders rename + frozen header + Log tab", () => {
  const requests = googleDrive.sheetSetupRequests();
  assert.equal(requests[0].updateSheetProperties.properties.title, "Orders");
  assert.equal(requests[0].updateSheetProperties.properties.gridProperties.frozenRowCount, 1);
  assert.equal(requests[1].addSheet.properties.title, "Log");
});

test("protectOrderIdRequest: column A row 2+ protected, owner-only", () => {
  const req = googleDrive.protectOrderIdRequest(7);
  const pr = req.addProtectedRange.protectedRange;
  assert.deepEqual(pr.range, { sheetId: 7, startRowIndex: 1, startColumnIndex: 0, endColumnIndex: 1 });
  assert.equal(pr.warningOnly, false);
  assert.ok(!pr.editors);
});

/* ------------------------------ needs_reconnect ------------------------------ */

test("ensureUsableClient: invalid_grant hole needs_reconnect, events hariye jabe na", async () => {
  const integration = await GoogleDriveIntegration.create({
    store: state.store._id, email: "a@b.c",
    tokensEnc: googleDrive.encryptTokens({ refresh_token: "rt-old", access_token: "at-old", expiry_date: Date.now() - 1000 }),
  });
  const fakeClient = {
    credentials: { access_token: "at-old", expiry_date: Date.now() - 1000, refresh_token: "rt-old" },
    refreshAccessToken: async () => { throw new Error("invalid_grant"); },
  };
  const client = await googleDrive.ensureUsableClient(integration, fakeClient);
  assert.equal(client, null);
  const fresh = await GoogleDriveIntegration.findById(integration._id);
  assert.equal(fresh.status, "needs_reconnect");
});

test("ensureUsableClient: valid refresh hole client fire + status active thake", async () => {
  const integration = await GoogleDriveIntegration.create({
    store: state.store._id, email: "a@b.c",
    tokensEnc: googleDrive.encryptTokens({ refresh_token: "rt-good", access_token: "at-old", expiry_date: Date.now() - 1000 }),
  });
  const fakeClient = {
    credentials: { access_token: "at-fresh", expiry_date: Date.now() + 3600000, refresh_token: "rt-good" },
    refreshAccessToken: async () => {},
  };
  const client = await googleDrive.ensureUsableClient(integration, fakeClient);
  assert.equal(client, fakeClient);
  const fresh = await GoogleDriveIntegration.findById(integration._id);
  assert.equal(fresh.status, "active");
});
