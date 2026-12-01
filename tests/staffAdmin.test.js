process.env.PLATFORM_DOMAIN = "amarbazaar.bd";
process.env.JWT_SECRET = "staff-admin-secret";
process.env.APP_MODE = "saas";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const request = require("supertest");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");
const bcrypt = require("bcryptjs");

const User = require("../models/User");
const Staff = require("../models/Staff");
const Store = require("../models/Store");
const Plan = require("../models/Plan");
const Settings = require("../models/Settings");
const { auth, requireAdmin } = require("../middleware/auth");

const state = {};
const PASSWORD = "passw0rd123";
const HOST_A = "shop-a.amarbazaar.bd";
const HOST_B = "shop-b.amarbazaar.bd";
const HOST_C = "shop-c.amarbazaar.bd";

before(async () => {
  state.mongo = await MongoMemoryServer.create();
  await mongoose.connect(state.mongo.getUri("staff_admin"));
  await Promise.all([User.init(), Staff.init(), Store.init(), Plan.init(), Settings.init()]);

  const hash = await bcrypt.hash(PASSWORD, 4);
  state.ownerA = await User.create({ name: "Owner A", email: "owner-a@example.com", password: hash, role: "admin" });
  state.ownerB = await User.create({ name: "Owner B", email: "owner-b@example.com", password: hash, role: "admin" });
  state.ownerC = await User.create({ name: "Owner C", email: "owner-c@example.com", password: hash, role: "admin" });
  state.root = await User.create({ name: "Root", email: "root@example.com", password: hash, role: "superadmin" });
  state.shopper = await User.create({ name: "Shopper", email: "shopper@example.com", password: hash, role: "customer" });

  state.plan = await Plan.create({
    name: "Growth",
    slug: "growth",
    price: 0,
    features: { whiteLabelAdmin: true },
    limits: { staffMembers: 10 },
  });
  // one-seat plan, so the limit test does not depend on how many members
  // the earlier cases already created on shop-a
  state.planSeat = await Plan.create({
    name: "Starter",
    slug: "starter",
    price: 0,
    features: { whiteLabelAdmin: true },
    limits: { staffMembers: 1 },
  });
  state.storeA = await Store.create({ name: "Dokan A", slug: "shop-a", owner: state.ownerA._id, plan: state.plan._id });
  state.storeB = await Store.create({ name: "Dokan B", slug: "shop-b", owner: state.ownerB._id, plan: state.plan._id });
  state.storeC = await Store.create({ name: "Dokan C", slug: "shop-c", owner: state.ownerC._id, plan: state.planSeat._id });

  state.app = express();
  state.app.use(express.json());
  state.app.use(require("../middleware/tenant"));
  state.app.use("/api/auth", require("../routes/auth"));
  state.app.use("/api/staff", require("../routes/staff"));
  state.app.use("/api/stores", require("../routes/stores"));
  // stand-ins for the real module routers: the point is the path→module map
  // in lib/staffModules.js and the level check in requireAdmin.
  for (const [path, key] of [["/api/products", "products"], ["/api/settings", "settings"], ["/api/admin/reports", "reports"]]) {
    state.app.get(path, auth, requireAdmin, (req, res) => res.json({ ok: true, module: key, actor: req.actor.kind }));
    state.app.post(path, auth, requireAdmin, (req, res) => res.json({ ok: true, module: key, actor: req.actor.kind }));
  }
  // deliberately absent from the registry → owner-only
  state.app.get("/api/addons", auth, requireAdmin, (req, res) => res.json({ ok: true }));
  // panel shell read — branding only, open to every store account
  state.app.get("/api/settings/site", auth, requireAdmin, (req, res) => res.json({ ok: true, shell: true }));
  state.app.post("/api/settings/site", auth, requireAdmin, (req, res) => res.json({ ok: true }));
  state.app.use((err, req, res, next) => {
    res.status(err.status || 500).json({ message: err.message || "Server error", code: err.code });
  });
}, { timeout: 300000 });

after(async () => {
  await mongoose.disconnect();
  if (state.mongo) await state.mongo.stop();
});

async function ownerToken(storeHost) {
  const res = await request(state.app)
    .post("/api/auth/login")
    .set("Host", storeHost)
    .send({ identifier: "owner-a@example.com", password: PASSWORD });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.token;
}

// creates a staff row through the API and returns its bearer token
async function makeStaff(token, { name, email, role, password = PASSWORD }) {
  const res = await request(state.app)
    .post("/api/staff")
    .set("Host", HOST_A)
    .set("Authorization", `Bearer ${token}`)
    .send({ name, email, role, password });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body;
}

async function staffToken(email, host = HOST_A, password = PASSWORD) {
  const res = await request(state.app)
    .post("/api/auth/login")
    .set("Host", host)
    .send({ identifier: email, password });
  return res;
}

async function changePassword(token, current = PASSWORD) {
  return request(state.app)
    .post("/api/auth/change-password")
    .set("Host", HOST_A)
    .set("Authorization", `Bearer ${token}`)
    .send({ currentPassword: current, newPassword: "brandnew1pass" });
}

test("owner creates a staff account and the member signs in", async () => {
  const token = await ownerToken(HOST_A);
  const staff = await makeStaff(token, { name: "Rina", email: "rina@example.com", role: "editor" });
  assert.equal(staff.role, "editor");
  assert.equal(staff.mustChangePassword, true);
  assert.ok(!("password" in staff), "no password in the response");

  const login = await staffToken("rina@example.com");
  assert.equal(login.status, 200, JSON.stringify(login.body));
  assert.equal(login.body.user.type, "staff");
  assert.equal(login.body.user.role, "editor");
  state.rinaToken = login.body.token;
});

test("a fresh staff account is locked to its credential paths until it changes password", async () => {
  const blocked = await request(state.app)
    .get("/api/products")
    .set("Host", HOST_A)
    .set("Authorization", `Bearer ${state.rinaToken}`);
  assert.equal(blocked.status, 403);
  assert.equal(blocked.body.code, "password_change_required");

  const me = await request(state.app)
    .get("/api/auth/me")
    .set("Host", HOST_A)
    .set("Authorization", `Bearer ${state.rinaToken}`);
  assert.equal(me.status, 200);
  assert.equal(me.body.mustChangePassword, true);

  const changed = await changePassword(state.rinaToken);
  assert.equal(changed.status, 200, JSON.stringify(changed.body));

  const after = await request(state.app)
    .get("/api/products")
    .set("Host", HOST_A)
    .set("Authorization", `Bearer ${state.rinaToken}`);
  assert.equal(after.status, 200, JSON.stringify(after.body));
});

test("editor writes products but never settings", async () => {
  const fresh = await staffToken("rina@example.com", HOST_A, "brandnew1pass");
  const token = fresh.body.token;

  const read = await request(state.app).get("/api/products").set("Host", HOST_A).set("Authorization", `Bearer ${token}`);
  assert.equal(read.status, 200);
  const write = await request(state.app).post("/api/products").set("Host", HOST_A).set("Authorization", `Bearer ${token}`);
  assert.equal(write.status, 200);

  const settings = await request(state.app).get("/api/settings").set("Host", HOST_A).set("Authorization", `Bearer ${token}`);
  assert.equal(settings.status, 403);
  assert.equal(settings.body.code, "permission_denied");
});

test("viewer reads but cannot write", async () => {
  const owner = await ownerToken(HOST_A);
  await makeStaff(owner, { name: "Karim", email: "karim@example.com", role: "viewer" });
  const login = await staffToken("karim@example.com");
  const token = login.body.token;

  await changePassword(token);

  const read = await request(state.app).get("/api/admin/reports").set("Host", HOST_A).set("Authorization", `Bearer ${token}`);
  assert.equal(read.status, 200);
  const write = await request(state.app).post("/api/admin/reports").set("Host", HOST_A).set("Authorization", `Bearer ${token}`);
  assert.equal(write.status, 403);
  assert.equal(write.body.code, "permission_denied");

  const staffList = await request(state.app).get("/api/staff").set("Host", HOST_A).set("Authorization", `Bearer ${token}`);
  assert.equal(staffList.status, 403, "a viewer must not see the staff list");
});

test("manager manages staff but cannot mint another manager or touch settings", async () => {
  const owner = await ownerToken(HOST_A);
  await makeStaff(owner, { name: "Mila", email: "mila@example.com", role: "manager" });
  const login = await staffToken("mila@example.com");
  const token = login.body.token;
  await changePassword(token);

  const list = await request(state.app).get("/api/staff").set("Host", HOST_A).set("Authorization", `Bearer ${token}`);
  assert.equal(list.status, 200);
  assert.ok(Array.isArray(list.body));

  const deniedManager = await request(state.app)
    .post("/api/staff")
    .set("Host", HOST_A)
    .set("Authorization", `Bearer ${token}`)
    .send({ name: "Wannabe", email: "wannabe@example.com", role: "manager", password: PASSWORD });
  assert.equal(deniedManager.status, 403);

  const settings = await request(state.app).get("/api/settings").set("Host", HOST_A).set("Authorization", `Bearer ${token}`);
  assert.equal(settings.status, 403, "settings stays owner-only");

  const unmapped = await request(state.app).get("/api/addons").set("Host", HOST_A).set("Authorization", `Bearer ${token}`);
  assert.equal(unmapped.status, 403, "unmapped routes stay owner-only");
  assert.equal(unmapped.body.code, "staff_unmapped");

  // the panel shell reads shop branding before it knows the role
  const shell = await request(state.app).get("/api/settings/site").set("Host", HOST_A).set("Authorization", `Bearer ${token}`);
  assert.equal(shell.status, 200, JSON.stringify(shell.body));
  const shellWrite = await request(state.app).post("/api/settings/site").set("Host", HOST_A).set("Authorization", `Bearer ${token}`);
  assert.equal(shellWrite.status, 403, "shell access is read-only");

  // switching a member off is the same power as demoting one
  const me = list.body.find((r) => r.email === "mila@example.com").id;
  const offManager = await request(state.app)
    .put(`/api/staff/${me}`)
    .set("Host", HOST_A)
    .set("Authorization", `Bearer ${token}`)
    .send({ isActive: false });
  assert.equal(offManager.status, 403, JSON.stringify(offManager.body));

  await makeStaff(owner, { name: "Rina Mgr", email: "rina-mgr@example.com", role: "editor" });
  const rina = (await request(state.app).get("/api/staff").set("Host", HOST_A).set("Authorization", `Bearer ${token}`))
    .body.find((r) => r.email === "rina-mgr@example.com").id;
  const offEditor = await request(state.app)
    .put(`/api/staff/${rina}`)
    .set("Host", HOST_A)
    .set("Authorization", `Bearer ${token}`)
    .send({ isActive: false });
  assert.equal(offEditor.status, 200, JSON.stringify(offEditor.body));
  assert.equal(offEditor.body.isActive, false);

  const ownerOff = await request(state.app)
    .put(`/api/staff/${me}`)
    .set("Host", HOST_A)
    .set("Authorization", `Bearer ${owner}`)
    .send({ isActive: false });
  assert.equal(ownerOff.status, 200, "the owner still controls manager accounts");
});

test("staff seats follow the plan limit", async () => {
  const login = await request(state.app)
    .post("/api/auth/login")
    .set("Host", HOST_C)
    .send({ identifier: "owner-c@example.com", password: PASSWORD });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  const token = login.body.token;

  const first = await request(state.app)
    .post("/api/staff")
    .set("Host", HOST_C)
    .set("Authorization", `Bearer ${token}`)
    .send({ name: "One", email: "seat-one@example.com", role: "viewer", password: PASSWORD });
  assert.equal(first.status, 201, JSON.stringify(first.body));

  const second = await request(state.app)
    .post("/api/staff")
    .set("Host", HOST_C)
    .set("Authorization", `Bearer ${token}`)
    .send({ name: "Two", email: "seat-two@example.com", role: "viewer", password: PASSWORD });
  assert.equal(second.status, 403);
  assert.equal(second.body.code, "PLAN_LIMIT");
});

test("a staff token is useless on another store and for a shopper", async () => {
  const owner = await ownerToken(HOST_A);
  await makeStaff(owner, { name: "Nisha", email: "nisha@example.com", role: "editor" });
  const login = await staffToken("nisha@example.com");
  await changePassword(login.body.token);
  const token = login.body.token;

  const other = await request(state.app).get("/api/products").set("Host", HOST_B).set("Authorization", `Bearer ${token}`);
  assert.equal(other.status, 401, "wrong store must not accept the session");

  const panel = await request(state.app).get("/api/products").set("Host", "amarbazaar.bd").set("Authorization", `Bearer ${token}`);
  assert.ok(panel.status === 400 || panel.status === 401, `panel host refused with ${panel.status}`);
});

test("deactivating a member kills the live session", async () => {
  const owner = await ownerToken(HOST_A);
  const staff = await makeStaff(owner, { name: "Salu", email: "salu@example.com", role: "viewer" });
  const login = await staffToken("salu@example.com");
  await changePassword(login.body.token);

  const before = await request(state.app).get("/api/products").set("Host", HOST_A).set("Authorization", `Bearer ${login.body.token}`);
  assert.equal(before.status, 200);

  const off = await request(state.app)
    .put(`/api/staff/${staff.id}`)
    .set("Host", HOST_A)
    .set("Authorization", `Bearer ${owner}`)
    .send({ isActive: false });
  assert.equal(off.status, 200);

  const after = await request(state.app).get("/api/products").set("Host", HOST_A).set("Authorization", `Bearer ${login.body.token}`);
  assert.equal(after.status, 401);

  const reLogin = await staffToken("salu@example.com", HOST_A, "brandnew1pass");
  assert.equal(reLogin.status, 403);
});

test("a member cannot delete themselves", async () => {
  const owner = await ownerToken(HOST_A);
  const staff = await makeStaff(owner, { name: "Self", email: "self-staff@example.com", role: "manager" });
  const login = await staffToken("self-staff@example.com");
  await changePassword(login.body.token);

  const del = await request(state.app)
    .delete(`/api/staff/${staff.id}`)
    .set("Host", HOST_A)
    .set("Authorization", `Bearer ${login.body.token}`);
  assert.equal(del.status, 400);
});

test("members change their own email, and collisions are refused", async () => {
  const owner = await ownerToken(HOST_A);
  const staff = await makeStaff(owner, { name: "Email", email: "before@example.com", role: "editor" });
  const login = await staffToken("before@example.com");
  await changePassword(login.body.token);
  const token = login.body.token;

  const taken = await request(state.app)
    .patch("/api/auth/profile")
    .set("Host", HOST_A)
    .set("Authorization", `Bearer ${token}`)
    .send({ email: "owner-a@example.com", currentPassword: "brandnew1pass" });
  assert.equal(taken.status, 409, "a platform account already owns that address");

  const noPassword = await request(state.app)
    .patch("/api/auth/profile")
    .set("Host", HOST_A)
    .set("Authorization", `Bearer ${token}`)
    .send({ email: "moved@example.com" });
  assert.equal(noPassword.status, 401, "email change needs the current password");

  const moved = await request(state.app)
    .patch("/api/auth/profile")
    .set("Host", HOST_A)
    .set("Authorization", `Bearer ${token}`)
    .send({ email: "moved@example.com", currentPassword: "brandnew1pass" });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));

  const reLogin = await staffToken("moved@example.com", HOST_A, "brandnew1pass");
  assert.equal(reLogin.status, 200);
});

test("the owner changes their own password and the shop sees the member map", async () => {
  const owner = await ownerToken(HOST_A);
  const changed = await request(state.app)
    .post("/api/auth/change-password")
    .set("Host", HOST_A)
    .set("Authorization", `Bearer ${owner}`)
    .send({ currentPassword: PASSWORD, newPassword: "ownernew1pass" });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));

  const reLogin = await request(state.app)
    .post("/api/auth/login")
    .set("Host", HOST_A)
    .send({ identifier: "owner-a@example.com", password: "ownernew1pass" });
  assert.equal(reLogin.status, 200);

  const current = await request(state.app)
    .get("/api/stores/current")
    .set("Host", HOST_A)
    .set("Authorization", `Bearer ${reLogin.body.token}`);
  assert.equal(current.status, 200);
  assert.equal(current.body.actor.kind, "owner");
  assert.equal(current.body.permissions, null, "owners are not role-limited");

  const member = await staffToken("moved@example.com", HOST_A, "brandnew1pass");
  const asStaff = await request(state.app)
    .get("/api/stores/current")
    .set("Host", HOST_A)
    .set("Authorization", `Bearer ${member.body.token}`);
  assert.equal(asStaff.status, 200);
  assert.equal(asStaff.body.actor.kind, "staff");
  assert.equal(asStaff.body.permissions.products, "write");
  assert.equal(asStaff.body.permissions.settings, "none");
});

test("white-label tenant login accepts a member and keeps the owner rule", async () => {
  const csrfOk = await request(state.app)
    .post("/api/auth/tenant-login")
    .set("Host", HOST_A)
    .send({ identifier: "moved@example.com", password: "brandnew1pass" });
  assert.equal(csrfOk.status, 200, JSON.stringify(csrfOk.body));
  assert.equal(csrfOk.body.user.type, "staff");

  const shopper = await request(state.app)
    .post("/api/auth/tenant-login")
    .set("Host", HOST_A)
    .send({ identifier: "shopper@example.com", password: PASSWORD });
  assert.equal(shopper.status, 401, "a shopper of another store stays out");
});

test("the superadmin is never limited by the staff table", async () => {
  const res = await request(state.app)
    .post("/api/auth/login")
    .set("Host", "localhost")
    .send({ identifier: "root@example.com", password: PASSWORD });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const settings = await request(state.app).get("/api/settings").set("Host", HOST_A).set("Authorization", `Bearer ${res.body.token}`);
  assert.equal(settings.status, 200);
});
