process.env.JWT_SECRET = "pages-cms-secret";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const request = require("supertest");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");

const { tenantStorage } = require("../lib/tenantContext");
const Page = require("../models/Page");
const Plan = require("../models/Plan");
const Store = require("../models/Store");
const User = require("../models/User");
const Staff = require("../models/Staff");
const Settings = require("../models/Settings");
const SiteSetting = require("../models/SiteSetting");
const Appearance = require("../models/Appearance");

const state = {};

function tokenFor(user) {
  return "Bearer " + jwt.sign({ id: String(user._id), role: "admin" }, process.env.JWT_SECRET, { expiresIn: "1h" });
}

function staffToken(staff, storeId) {
  return "Bearer " + jwt.sign({ id: String(staff._id), stf: String(storeId), role: "staff" }, process.env.JWT_SECRET, {
    expiresIn: "1h",
  });
}

function as(slug, token) {
  return (method, url) => {
    const req = request(state.app)[method](url).set("x-store-slug", slug);
    if (token) req.set("Authorization", token);
    return req;
  };
}

before(async () => {
  state.mongo = await MongoMemoryServer.create();
  await mongoose.connect(state.mongo.getUri("pages_cms"));
  await Promise.all([
    Page.init(), Plan.init(), Store.init(), User.init(), Staff.init(), Settings.init(), SiteSetting.init(), Appearance.init(),
  ]);

  const plan = await Plan.create({ name: "Free", slug: "free", price: 0, limits: { products: 0, orders: 0 } });
  // pages deliberately switched off on this package
  const leanPlan = await Plan.create({
    name: "Basic", slug: "basic", price: 0, features: { pages: false }, limits: { products: 0, orders: 0 },
  });

  state.owner = await User.create({ name: "Owner", email: "pages-owner@example.com", role: "admin" });
  state.store = await Store.create({ name: "Shop A", slug: "shop-a", owner: state.owner._id, plan: plan._id, language: "bn" });
  state.storeB = await Store.create({ name: "Shop B", slug: "shop-b", owner: state.owner._id, plan: plan._id });
  state.storeOff = await Store.create({
    name: "Shop Off", slug: "shop-off", owner: state.owner._id, plan: leanPlan._id,
  });
  state.token = tokenFor(state.owner);

  state.viewer = await Staff.create({
    store: state.store._id, name: "View", email: "view@example.com", role: "viewer",
    password: null, mustChangePassword: false, isActive: true,
  });

  state.app = express();
  state.app.use(express.json({ limit: "2mb" }));
  state.app.use(async (req, res, next) => {
    try {
      const slug = String(req.headers["x-store-slug"] || req.query.store || "").trim().toLowerCase();
      const store = slug ? await Store.findOne({ slug }) : null;
      if (!store) return res.status(404).json({ message: "no store" });
      tenantStorage.run({ storeId: store._id }, () => {
        req.store = store;
        next();
      });
    } catch (err) {
      next(err);
    }
  });
  state.app.use("/api/pages", require("../routes/pages"));
  state.app.use("/api/settings", require("../routes/settings"));
  state.app.use("/api/public", require("../routes/publicApi"));
  state.app.use((err, req, res, next) => {
    res.status(err.status || 500).json({ message: err.message || "Server error", code: err.code });
  });
}, { timeout: 300000 });

after(async () => {
  await mongoose.disconnect();
  if (state.mongo) await state.mongo.stop();
});

/* ------------------------------------------------------------------ *
 * Panel CRUD
 * ------------------------------------------------------------------ */
test("create derives a unique slug, lists with counts, and filters by status + search", async () => {
  const a = await as("shop-a", state.token)("post", "/api/pages").send({ title: "About Us", body: "<p>hi</p>" });
  assert.equal(a.status, 201, a.body.message);
  assert.equal(a.body.page.slug, "about-us");
  assert.equal(a.body.page.status, "draft");

  const b = await as("shop-a", state.token)("post", "/api/pages").send({ title: "About Us" });
  assert.equal(b.body.page.slug, "about-us-2", "duplicate slug gets -2");

  const c = await as("shop-a", state.token)("post", "/api/pages").send({
    title: "Return Policy", slug: "RETURNS", status: "published", description: "How returns work",
  });
  assert.equal(c.body.page.slug, "returns", "slug is lowercased");
  assert.equal(c.body.page.status, "published");

  const all = await as("shop-a", state.token)("get", "/api/pages");
  assert.equal(all.status, 200);
  assert.equal(all.body.pages.length, 3);
  assert.deepEqual(all.body.counts, { all: 3, draft: 2, published: 1, trashed: 0 });
  assert.equal(all.body.pages[0].body, undefined, "list must not carry the body");

  const published = await as("shop-a", state.token)("get", "/api/pages?status=published");
  assert.equal(published.body.pages.length, 1);
  assert.equal(published.body.pages[0].slug, "returns");

  const found = await as("shop-a", state.token)("get", "/api/pages?search=about");
  assert.equal(found.body.pages.length, 2);

  state.pageIds = [a.body.page._id, b.body.page._id, c.body.page._id];
});

test("body keeps editor formatting and YouTube, drops scripts and handlers", async () => {
  const res = await as("shop-a", state.token)("post", "/api/pages").send({
    title: "Rich",
    body: [
      '<h2 style="text-align:center">শিরোনাম</h2>',
      '<p style="color:red;background:url(javascript:1)">x</p>',
      '<iframe src="https://www.youtube.com/embed/abc123" allow="autoplay"></iframe>',
      '<iframe src="https://evil.example/embed"></iframe>',
      '<script>alert(1)</script>',
      '<img src="https://cdn.example/a.png" alt="a" onerror="alert(1)">',
      '<a href="javascript:alert(1)">click</a>',
    ].join(""),
  });
  assert.equal(res.status, 201);
  const body = res.body.page.body;

  assert.match(body, /style="text-align:center"/, "alignment survives");
  assert.match(body, /শিরোনাম/, "bengali text survives");
  assert.match(body, /<iframe src="https:\/\/www\.youtube\.com\/embed\/abc123"/, "youtube embed survives");
  assert.doesNotMatch(body, /evil\.example/, "unknown iframe host dropped");
  assert.doesNotMatch(body, /<script/, "script dropped");
  assert.doesNotMatch(body, /onerror/, "event handler dropped");
  assert.doesNotMatch(body, /javascript:/, "javascript url dropped");
  assert.doesNotMatch(body, /javascript:/, "javascript url dropped");
  assert.doesNotMatch(body, /background:/, "background is not an allowed style prop");

  state.richId = res.body.page._id;
});

test("update changes fields, moves status, and can clear the slug collision", async () => {
  const id = state.pageIds[0];
  const res = await as("shop-a", state.token)("put", "/api/pages/" + id).send({
    title: "About the shop", status: "published", metaTitle: "About", noIndex: "true",
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.page.status, "published");
  assert.equal(res.body.page.metaTitle, "About");
  assert.equal(res.body.page.noIndex, true);
  assert.equal(res.body.page.slug, "about-us", "slug untouched when not sent");

  const renamed = await as("shop-a", state.token)("put", "/api/pages/" + id).send({ slug: "About Us" });
  assert.match(renamed.body.page.slug, /^about-us/, "slug re-derived from the title");

  const missing = await as("shop-a", state.token)("put", "/api/pages/" + state.storeB._id).send({ title: "x" });
  assert.equal(missing.status, 404, "another store's id is not a page here");
});

test("bulk trash → restore → publish → permanent delete", async () => {
  const ids = state.pageIds;

  const trashed = await as("shop-a", state.token)("post", "/api/pages/bulk").send({ action: "trash", ids: [ids[1], ids[2]] });
  assert.equal(trashed.status, 200);
  assert.equal(trashed.body.affected, 2);
  const counts = (await as("shop-a", state.token)("get", "/api/pages")).body.counts;
  assert.deepEqual(counts, { all: 4, draft: 1, published: 1, trashed: 2 });

  const restored = await as("shop-a", state.token)("post", "/api/pages/bulk").send({ action: "restore", ids: [ids[1], ids[2]] });
  assert.equal(restored.body.affected, 2);
  const back = await as("shop-a", state.token)("get", "/api/pages");
  const byId = new Map(back.body.pages.map((row) => [row._id, row.status]));
  assert.equal(byId.get(ids[1]), "draft", "draft comes back as draft");
  assert.equal(byId.get(ids[2]), "published", "published comes back as published");

  const drafted = await as("shop-a", state.token)("post", "/api/pages/bulk").send({ action: "draft", ids: [ids[2]] });
  assert.equal(drafted.body.affected, 1);
  const published = await as("shop-a", state.token)("post", "/api/pages/bulk").send({ action: "publish", ids: [ids[1], ids[2]] });
  assert.equal(published.body.affected, 2);
  const pubIds = (await as("shop-a", state.token)("get", "/api/pages?status=published")).body.pages.map((row) => row._id);
  assert.ok(pubIds.includes(ids[2]), "publish stores the status, not the action name");

  const bogus = await as("shop-a", state.token)("post", "/api/pages/bulk").send({ action: "explode", ids });
  assert.equal(bogus.status, 400);
  const empty = await as("shop-a", state.token)("post", "/api/pages/bulk").send({ action: "trash", ids: ["not-an-id"] });
  assert.equal(empty.status, 400);

  const gone = await as("shop-a", state.token)("post", "/api/pages/bulk").send({ action: "permanent", ids: [ids[1]] });
  assert.equal(gone.body.affected, 1);
  assert.equal(await Page.countDocuments({ _id: ids[1] }), 0, "hard delete removes the row");

  state.singleDeleteId = ids[2];
});

test("single trash keeps the row, permanent delete removes it", async () => {
  const id = state.singleDeleteId;
  const soft = await as("shop-a", state.token)("delete", "/api/pages/" + id);
  assert.equal(soft.status, 200, JSON.stringify(soft.body));
  const row = await Page.findById(id).lean();
  assert.equal(row.status, "trashed");
  assert.ok(row.deletedAt, "deletedAt stamped");

  const restored = await as("shop-a", state.token)("patch", "/api/pages/" + id + "/restore");
  assert.equal(restored.body.page.status, "published", "previousStatus restored");

  await as("shop-a", state.token)("delete", "/api/pages/" + id);
  const hard = await as("shop-a", state.token)("delete", "/api/pages/" + id + "/permanent");
  assert.equal(hard.status, 200);
  assert.equal(await Page.countDocuments({ _id: id }), 0);
});

test("pages never cross stores", async () => {
  const created = await as("shop-b", state.token)("post", "/api/pages").send({ title: "Shop B only", status: "published" });
  assert.equal(created.status, 201);
  const id = created.body.page._id;

  const peek = await as("shop-a", state.token)("get", "/api/pages/" + id);
  assert.equal(peek.status, 404);
  const list = await as("shop-a", state.token)("get", "/api/pages");
  assert.equal(list.body.pages.some((row) => row._id === id), false);
  const publicRead = await request(state.app).get("/api/public/pages/shop-b-only").set("x-store-slug", "shop-a");
  assert.equal(publicRead.status, 404);

  state.storeBPageId = id;
});

/* ------------------------------------------------------------------ *
 * Public reads
 * ------------------------------------------------------------------ */
test("public list + page read only expose published rows of that store", async () => {
  const keep = await as("shop-a", state.token)("post", "/api/pages").send({
    title: "Shipping", slug: "shipping", status: "published", noIndex: "true",
    body: '<p style="text-align:center">Dhaka 2-3 days</p><script>bad()</script>',
  });
  assert.equal(keep.status, 201);
  const draft = await as("shop-a", state.token)("post", "/api/pages").send({ title: "Internal note" });
  assert.equal(draft.status, 201);

  const list = await request(state.app).get("/api/public/pages").set("x-store-slug", "shop-a");
  assert.equal(list.status, 200);
  const slugs = list.body.pages.map((row) => row.slug);
  assert.ok(slugs.includes("shipping"), "published page listed");
  assert.equal(slugs.includes("internal-note"), false, "draft not listed");
  assert.ok(slugs.length < (await Page.countDocuments({ store: state.store._id })), "only published rows");
  assert.equal(list.body.pages[0].body, undefined, "public list never carries the body");
  // the storefront sitemap skips a row only if noIndex travels with it
  assert.equal(list.body.pages.find((row) => row.slug === "shipping").noIndex, true);
  assert.match(list.headers["cache-control"] || "", /no-store/);

  const one = await request(state.app).get("/api/public/pages/shipping").set("x-store-slug", "shop-a");
  assert.equal(one.status, 200);
  assert.equal(one.body.page.title, "Shipping");
  assert.match(one.body.page.body, /style="text-align:center"/);
  assert.doesNotMatch(one.body.page.body, /bad\(\)/, "body re-sanitized on read");
  // the page route reads noIndex from this response to emit the robots meta tag
  assert.equal(one.body.page.noIndex, true);

  const hidden = await request(state.app).get("/api/public/pages/internal-note").set("x-store-slug", "shop-a");
  assert.equal(hidden.status, 404, "draft is invisible");
  const unknown = await request(state.app).get("/api/public/pages/nothing-here").set("x-store-slug", "shop-a");
  assert.equal(unknown.status, 404);
});

test("public pages answer 404 while the module is off, panel too with 403", async () => {
  const created = await as("shop-off", state.token)("post", "/api/pages").send({ title: "Locked page" });
  assert.equal(created.status, 403);
  assert.equal(created.body.code, "feature_locked");

  await Page.create({ store: state.storeOff._id, title: "Legacy", slug: "legacy", status: "published", body: "<p>x</p>" });
  const list = await request(state.app).get("/api/public/pages").set("x-store-slug", "shop-off");
  assert.equal(list.status, 404);
  const one = await request(state.app).get("/api/public/pages/legacy").set("x-store-slug", "shop-off");
  assert.equal(one.status, 404);
});

test("login and role gates on the panel router", async () => {
  const anon = await request(state.app).get("/api/pages").set("x-store-slug", "shop-a");
  assert.equal(anon.status, 401);

  const shopper = await User.create({ name: "Shopper", email: "shopper-pages@example.com", role: "customer" });
  const stranger = await as("shop-a", tokenFor(shopper))("get", "/api/pages");
  assert.equal(stranger.status, 403, "not the owner, not staff");

  const staff = staffToken(state.viewer, state.store._id);
  const read = await as("shop-a", staff)("get", "/api/pages");
  assert.equal(read.status, 200, "viewer may read the list");

  const write = await as("shop-a", staff)("post", "/api/pages").send({ title: "Nope" });
  assert.equal(write.status, 403);
  assert.equal(write.body.code, "permission_denied");

  const other = staffToken(state.viewer, state.storeB._id);
  const replay = await as("shop-b", other)("get", "/api/pages");
  assert.equal(replay.status, 401, "a staff token minted for shop-a cannot open shop-b");
});

/* ------------------------------------------------------------------ *
 * Storefront menu integration
 * ------------------------------------------------------------------ */
test("menu builder can pin a CMS page and the public menu resolves it", async () => {
  const page = await as("shop-a", state.token)("post", "/api/pages").send({
    title: "Warranty", slug: "warranty", status: "published",
  });
  assert.equal(page.status, 201);

  const menu = [
    { id: "home", type: "page", ref: "home", children: [] },
    { id: "w", type: "cms", ref: "warranty", children: [] },
    { id: "ghost", type: "cms", ref: "deleted-page", children: [] },
    { id: "bad", type: "cms", ref: "bad slug!", children: [] },
  ];
  const saved = await as("shop-a", state.token)("put", "/api/settings").send({ settings: { storefront_menu: menu } });
  assert.equal(saved.status, 200, saved.body.message);
  const stored = JSON.parse(saved.body.settings.storefront_menu);
  assert.deepEqual(stored.map((row) => row.type + ":" + row.ref), ["page:home", "cms:warranty"]);

  const meta = await as("shop-a", state.token)("get", "/api/settings");
  assert.equal(meta.status, 200);
  assert.ok(meta.body.menuPages.some((row) => row.slug === "warranty"));
  const menuItem = meta.body.menu.find((row) => row.type === "cms");
  assert.equal(menuItem.path, "/page/warranty");
  assert.equal(menuItem.label, "Warranty");

  const pub = await request(state.app).get("/api/public/store").set("x-store-slug", "shop-a");
  assert.equal(pub.status, 200);
  const nav = pub.body.menu.find((row) => row.type === "cms");
  assert.equal(nav.path, "/page/warranty");
  assert.equal(nav.label, "Warranty");

  // a draft page keeps its slot in the builder but never reaches the nav
  const draft = await as("shop-a", state.token)("post", "/api/pages").send({ title: "Soon", slug: "soon", status: "draft" });
  await as("shop-a", state.token)("put", "/api/settings").send({
    settings: { storefront_menu: [...menu.slice(0, 2), { id: "s", type: "cms", ref: "soon", children: [] }] },
  });
  const pub2 = await request(state.app).get("/api/public/store").set("x-store-slug", "shop-a");
  assert.deepEqual(pub2.body.menu.map((row) => row.type + ":" + row.ref), ["page:home", "cms:warranty"]);
  const meta2 = await as("shop-a", state.token)("get", "/api/settings");
  assert.ok(meta2.body.menuPages.some((row) => row.slug === "soon" && row.status === "draft"));

  // trashing the page drops it from the nav without touching the saved menu
  await as("shop-a", state.token)("delete", "/api/pages/" + draft.body.page._id);
  await as("shop-a", state.token)("delete", "/api/pages/" + page.body.page._id);
  const pub3 = await request(state.app).get("/api/public/store").set("x-store-slug", "shop-a");
  assert.deepEqual(pub3.body.menu.map((row) => row.type), ["page"]);
});

test("storefront nav drops cms items while the pages module is off", async () => {
  await Page.create({ store: state.storeOff._id, title: "Legacy", slug: "legacy", status: "published" });
  const saved = await as("shop-off", state.token)("put", "/api/settings").send({
    settings: { storefront_menu: [{ id: "l", type: "cms", ref: "legacy", children: [] }] },
  });
  assert.equal(saved.status, 200, saved.body.message);
  assert.deepEqual(JSON.parse(saved.body.settings.storefront_menu).map((row) => row.ref), ["legacy"]);

  const pub = await request(state.app).get("/api/public/store").set("x-store-slug", "shop-off");
  assert.equal(pub.status, 200);
  assert.equal(pub.body.features.pages, false);
  assert.equal((pub.body.menu || []).some((row) => row.type === "cms"), false, "locked module hides the nav item");

  const admin = await as("shop-off", state.token)("get", "/api/settings");
  assert.equal(admin.status, 200);
  assert.deepEqual(admin.body.menuPages, [], "no Pages tab content while locked");
});

/* ------------------------------------------------------------------ *
 * lib level: role + plan wiring
 * ------------------------------------------------------------------ */
test("pages module is wired into plans, staff presets and the path map", () => {
  const { FEATURES } = require("../lib/features");
  const staffModules = require("../lib/staffModules");
  const staffAccess = require("../lib/staffAccess");

  const row = FEATURES.find((f) => f.key === "pages");
  assert.ok(row, "registered as a feature");
  assert.equal(row.group, "core");
  assert.equal(row.legacy, true, "existing plans keep it on");

  assert.equal(staffModules.moduleFor({ originalUrl: "/api/pages/abc", method: "GET" }), "pages");
  assert.equal(staffModules.wantedLevel({ method: "GET" }), "read");
  assert.equal(staffModules.wantedLevel({ method: "POST" }), "write");

  assert.equal(staffAccess.modulesFor("editor").pages, "write");
  assert.equal(staffAccess.modulesFor("viewer").pages, "read");
  const viewer = { kind: "staff", levels: staffAccess.modulesFor("viewer") };
  assert.equal(staffAccess.can(viewer, "pages", "read"), true);
  assert.equal(staffAccess.can(viewer, "pages", "write"), false);
});
