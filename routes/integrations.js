const crypto = require("crypto");
const express = require("express");
const router = express.Router();

const { auth, requireAdmin } = require("../middleware/auth");
const { requireFeature } = require("../lib/features");
const { writeAudit } = require("../lib/audit");
const { platformDomain } = require("../lib/hostStore");
const Store = require("../models/Store");
const User = require("../models/User");
const GoogleOAuthState = require("../models/GoogleOAuthState");
const GoogleDriveIntegration = require("../models/GoogleDriveIntegration");
const GoogleSyncLog = require("../models/GoogleSyncLog");
const googleDrive = require("../services/googleDrive");
const googleSheetsSync = require("../services/googleSheetsSync");
const { GOOGLE_DRIVE_SCHEMA_VERSION } = require("../lib/googleDriveColumns");

const STATE_TTL_MS = 15 * 60 * 1000;
const guard = requireFeature("googleDriveSync");

// returnTo shudhu platform er nijer host ba ei dokaner active domain holei
// accept hobe — onno host e token/state fire jabe na
async function allowedReturnHosts(store) {
  const main = await platformDomain();
  const hosts = new Set();
  if (main) {
    hosts.add(main);
    hosts.add("www." + main);
    if (store.slug) hosts.add(store.slug + "." + main);
    if (store.subdomain && store.subdomain !== store.slug) hosts.add(store.subdomain + "." + main);
  }
  if (store.customDomain && store.customDomainStatus === "verified") {
    hosts.add(String(store.customDomain).toLowerCase());
  }
  return hosts;
}

function normalizeReturnTo(raw, hosts) {
  if (!raw) return "";
  let url;
  try {
    url = new URL(String(raw));
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (!hosts.has(url.hostname.toLowerCase())) return null;
  return url.origin + url.pathname + url.search;
}

function addParams(dest, params) {
  const sep = dest.includes("?") ? "&" : "?";
  return dest + sep + new URLSearchParams(params).toString();
}

// OAuth start — store owner er Google account e consent e neya hoy
router.get("/google/connect", auth, requireAdmin, guard, async (req, res) => {
  try {
    if (!req.store) return res.status(400).json({ message: "Store pawa jayni" });
    if (!googleDrive.isConfigured()) {
      return res.status(503).json({
        code: "google_not_configured",
        message: "Google OAuth সেটআপ করা নেই — প্ল্যাটফর্ম অ্যাডমিনকে জানান",
      });
    }
    const hosts = await allowedReturnHosts(req.store);
    const returnTo = normalizeReturnTo(req.query.returnTo, hosts);
    if (req.query.returnTo && !returnTo) {
      return res.status(400).json({ message: "ফেরার ঠিকানাটি এই দোকানের ডোমেইনের নয়" });
    }
    const state = crypto.randomBytes(24).toString("hex");
    const nonce = crypto.randomBytes(12).toString("hex");
    await GoogleOAuthState.create({
      state,
      nonce,
      storeId: req.store._id,
      userId: req.user.id,
      returnTo,
    });
    res.json({ url: googleDrive.authUrl(state + "." + nonce) });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Google theke redirect — platform domain e fixed URI, kono auth middleware nei
router.get("/google/callback", async (req, res) => {
  const fail = (msg) => res.status(400).send(msg);

  const raw = String(req.query.state || "");
  const dot = raw.indexOf(".");
  const state = dot > 0 ? raw.slice(0, dot) : "";
  const nonce = dot > 0 ? raw.slice(dot + 1) : "";

  if (req.query.error) {
    const record = state ? await GoogleOAuthState.findOne({ state }).catch(() => null) : null;
    if (record && record.returnTo) return res.redirect(303, addParams(record.returnTo, { google: "denied" }));
    return fail("Google authorization deny hoyeche.");
  }
  if (!/^[0-9a-f]{48}$/.test(state) || !/^[0-9a-f]{24}$/.test(nonce)) return fail("State invalid.");

  const record = await GoogleOAuthState.findOne({ state }).catch(() => null);
  if (!record || record.nonce !== nonce) return fail("State meleni.");
  if (record.usedAt) return fail("State agei use hoye geche.");
  if (Date.now() - new Date(record.createdAt).getTime() > STATE_TTL_MS) return fail("State expire hoyeche.");

  // single-use: atomic mark — double callback second time reject hobe
  const marked = await GoogleOAuthState.findOneAndUpdate(
    { _id: record._id, usedAt: null },
    { $set: { usedAt: new Date() } }
  );
  if (!marked) return fail("State agei use hoye geche.");

  const [store, user] = await Promise.all([
    Store.findOne({ _id: record.storeId, deletedAt: null }),
    User.findById(record.userId),
  ]);
  if (!store || !user) return fail("Dokan ba user pawa jayni.");

  let tokens;
  try {
    tokens = await googleDrive.tokensFromCode(String(req.query.code || ""));
  } catch (err) {
    return res.redirect(303, addParams(record.returnTo || "/dashboard.html", { google: "error" }));
  }
  const client = googleDrive.oauthClient(tokens);
  let email = "";
  try {
    email = await googleDrive.emailOf(client);
  } catch (err) {
    return res.redirect(303, addParams(record.returnTo || "/dashboard.html", { google: "error" }));
  }
  if (!email) {
    return res.redirect(303, addParams(record.returnTo || "/dashboard.html", { google: "error" }));
  }

  const tokensEnc = googleDrive.encryptTokens(tokens);
  const patch = { email, tokensEnc, status: "active", createdBy: record.userId };
  let integration = (await GoogleDriveIntegration.findOne({ store: store._id }))
    ? await GoogleDriveIntegration.findOneAndUpdate(
        { store: store._id },
        { $set: patch },
        { new: true }
      )
    : await GoogleDriveIntegration.create({ store: store._id, ...patch });

  try {
    const keepSheet = integration.sheetId && (await googleDrive.sheetAccessible(client, integration.sheetId));
    if (!keepSheet) {
      const created = await googleDrive.createStoreSpreadsheet(client, store.name);
      integration = await GoogleDriveIntegration.findOneAndUpdate(
        { _id: integration._id },
        {
          $set: {
            sheetId: created.sheetId,
            sheetUrl: created.sheetUrl,
            ordersSheetGid: created.ordersGid,
            logSheetGid: created.logGid,
            schemaVersion: GOOGLE_DRIVE_SCHEMA_VERSION,
            status: "active",
          },
        },
        { new: true }
      );
    }
  } catch (err) {
    // token + connection thakleo sheet banano fele — UI te attention dekhano hobe
    integration = await GoogleDriveIntegration.findOneAndUpdate(
      { _id: integration._id },
      { $set: { status: "needs_attention" } },
      { new: true }
    );
  }

  await writeAudit({
    store: store._id,
    user: record.userId,
    action: "integration.google.connect",
    entity: "GoogleDriveIntegration",
    entityId: store._id,
    newValue: { email, sheetId: integration.sheetId },
  });

  res.redirect(303, addParams(record.returnTo || "/dashboard.html", { google: "ok" }));
});

router.get("/google/status", auth, requireAdmin, guard, async (req, res) => {
  try {
    if (!req.store) return res.status(400).json({ message: "Store pawa jayni" });
    const integration = await GoogleDriveIntegration.findOne({ store: req.store._id });
    res.json(googleDrive.publicPayload(integration));
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

router.post("/google/disconnect", auth, requireAdmin, guard, async (req, res) => {
  try {
    if (!req.store) return res.status(400).json({ message: "Store pawa jayni" });
    const integration = await GoogleDriveIntegration.findOne({ store: req.store._id }).select("+tokensEnc");
    if (!integration) return res.json({ ok: true });
    const email = integration.email;
    try {
      await googleDrive.revokeToken(integration);
    } catch (err) {
      // revoke fail holeo record delete hobe — Google account settings thekeo access cut kora jay
    }
    await GoogleDriveIntegration.deleteOne({ _id: integration._id });
    await writeAudit({
      store: req.store._id,
      user: req.user.id,
      action: "integration.google.disconnect",
      entity: "GoogleDriveIntegration",
      entityId: req.store._id,
      oldValue: { email },
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// sync log (last 100)
router.get("/google/log", auth, requireAdmin, guard, async (req, res) => {
  try {
    if (!req.store) return res.status(400).json({ message: "Store pawa jayni" });
    const rows = await GoogleSyncLog.find({ store: req.store._id })
      .sort({ createdAt: -1 })
      .limit(100)
      .lean();
    res.json({ log: rows });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// failed/pending events + stale rows abar queue e
router.post("/google/retry", auth, requireAdmin, guard, async (req, res) => {
  try {
    if (!req.store) return res.status(400).json({ message: "Store pawa jayni" });
    const result = await googleSheetsSync.retryStore(req.store._id);
    await writeAudit({
      store: req.store._id,
      user: req.user.id,
      action: "integration.google.retry",
      entity: "GoogleDriveIntegration",
      entityId: req.store._id,
      newValue: result,
    });
    res.json({ ok: true, ...result });
  } catch (err) {
    const status = err && err.name === "GoogleSyncError" && err.status ? err.status : 500;
    res.status(status).json({ message: err.message });
  }
});

// missing/renamed header restore — onno data touch hoy na
router.post("/google/repair-headers", auth, requireAdmin, guard, async (req, res) => {
  try {
    if (!req.store) return res.status(400).json({ message: "Store pawa jayni" });
    const result = await googleSheetsSync.repairHeaders(req.store._id);
    await writeAudit({
      store: req.store._id,
      user: req.user.id,
      action: "integration.google.repair_headers",
      entity: "GoogleDriveIntegration",
      entityId: req.store._id,
      newValue: result,
    });
    res.json({ ok: true, ...result });
  } catch (err) {
    const status = err && err.name === "GoogleSyncError" && err.status ? err.status : 500;
    res.status(status).json({ message: err.message });
  }
});

// sync event toggles + phone masking — fixed columns, kono picker nei
router.patch("/google/settings", auth, requireAdmin, guard, async (req, res) => {
  try {
    if (!req.store) return res.status(400).json({ message: "Store pawa jayni" });
    const integration = await GoogleDriveIntegration.findOne({ store: req.store._id });
    if (!integration) {
      return res.status(400).json({ message: "Google connect kora nei — Integrations theke Connect korun" });
    }
    const body = req.body || {};
    const patch = {};
    const allowed = ["newOrder", "statusChange", "payment", "courier"];

    if (body.syncEvents !== undefined) {
      if (!body.syncEvents || typeof body.syncEvents !== "object" || Array.isArray(body.syncEvents)) {
        return res.status(400).json({ message: "syncEvents thik nei" });
      }
      const events = { ...(integration.syncEvents || {}) };
      for (const key of allowed) {
        if (body.syncEvents[key] === undefined) continue;
        if (typeof body.syncEvents[key] !== "boolean") {
          return res.status(400).json({ message: "syncEvents er value boolean hote hobe" });
        }
        events[key] = body.syncEvents[key];
      }
      patch.syncEvents = events;
    }
    if (body.phoneMasking !== undefined) {
      if (typeof body.phoneMasking !== "boolean") {
        return res.status(400).json({ message: "phoneMasking boolean hote hobe" });
      }
      patch.phoneMasking = body.phoneMasking;
    }
    if (!Object.keys(patch).length) return res.status(400).json({ message: "Kichhu change kora hoyni" });

    // Mongoose nested path er getter live object dey — audit er jonno snapshot copy
    const before = {
      syncEvents: { ...(integration.syncEvents || {}) },
      phoneMasking: !!integration.phoneMasking,
    };
    Object.assign(integration, patch);
    await integration.save();
    await writeAudit({
      store: req.store._id,
      user: req.user.id,
      action: "integration.google.settings",
      entity: "GoogleDriveIntegration",
      entityId: req.store._id,
      oldValue: before,
      newValue: { syncEvents: integration.syncEvents, phoneMasking: !!integration.phoneMasking },
    });
    res.json(googleDrive.publicPayload(integration));
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Sheet e ekta test row — real append path, kono record bane na
router.post("/google/test-row", auth, requireAdmin, guard, async (req, res) => {
  try {
    if (!req.store) return res.status(400).json({ message: "Store pawa jayni" });
    const result = await googleSheetsSync.testRow(req.store._id);
    await writeAudit({
      store: req.store._id,
      user: req.user.id,
      action: "integration.google.test_row",
      entity: "GoogleDriveIntegration",
      entityId: req.store._id,
      newValue: result,
    });
    res.json(result);
  } catch (err) {
    const status = err && err.name === "GoogleSyncError" && err.status ? err.status : 500;
    res.status(status).json({ message: err.message });
  }
});

// Purono order export — date range er order gulo batch e queue te
router.post("/google/export", auth, requireAdmin, guard, async (req, res) => {
  try {
    if (!req.store) return res.status(400).json({ message: "Store pawa jayni" });
    const result = await googleSheetsSync.exportOrders(req.store._id, req.body || {});
    await writeAudit({
      store: req.store._id,
      user: req.user.id,
      action: "integration.google.export",
      entity: "GoogleDriveIntegration",
      entityId: req.store._id,
      newValue: {
        from: (req.body && req.body.from) || "",
        to: (req.body && req.body.to) || "",
        ...result,
      },
    });
    res.json({ ok: true, ...result });
  } catch (err) {
    const status = err && err.name === "GoogleSyncError" && err.status ? err.status : 500;
    res.status(status).json({ message: err.message });
  }
});

module.exports = router;
