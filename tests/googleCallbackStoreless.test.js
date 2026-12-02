process.env.JWT_SECRET = "google-callback-storeless-test";
process.env.GOOGLE_CLIENT_ID = "test-client-id.apps.googleusercontent.com";
process.env.GOOGLE_CLIENT_SECRET = "test-client-secret";
process.env.APP_URL = "https://platform.test";
process.env.PLATFORM_DOMAIN = "platform.test";
delete process.env.REDIS_URL;

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const request = require("supertest");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");

const Plan = require("../models/Plan");
const Store = require("../models/Store");
const User = require("../models/User");
const Settings = require("../models/Settings");

const state = {};

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use(require("../middleware/tenant"));
  app.use("/api/integrations", require("../routes/integrations"));
  return app;
}

before(async () => {
  state.mongo = await MongoMemoryServer.create();
  await mongoose.connect(state.mongo.getUri("google_callback_storeless"));
  await Promise.all([Plan.init(), Store.init(), User.init(), Settings.init()]);
  const plan = await Plan.create({ name: "Free", slug: "free", price: 0 });
  const owner = await User.create({ name: "Owner", email: "owner@example.com", role: "admin" });
  await Store.create({ name: "Shop", slug: "shop", owner: owner._id, plan: plan._id });
  // saas on + an unmatched host + no token = the platform api domain, where no store resolves
  await Settings.create({ key: "saasEnabled", value: "true" });
  state.app = buildApp();
});

after(async () => {
  await mongoose.disconnect();
  await state.mongo.stop();
});

test("google oauth callback reaches its route on a storeless host", async () => {
  const res = await request(state.app).get("/api/integrations/google/callback").set("Host", "platform.test");
  // the route's own rejection, not tenant resolution's generic store 400
  assert.equal(res.status, 400);
  assert.equal(res.text, "State invalid.");
});

test("the exemption is the exact callback path, not all of /api/integrations", async () => {
  const res = await request(state.app).get("/api/integrations/google/status").set("Host", "platform.test");
  assert.equal(res.status, 400);
  assert.match(res.body.message, /store khulun/);
});
