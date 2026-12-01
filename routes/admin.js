const express = require("express");
const path = require("path");
const router = express.Router();
const Store = require("../models/Store");
const Subscription = require("../models/Subscription");
const Plan = require("../models/Plan");
const User = require("../models/User");
const Product = require("../models/Product");
const Settings = require("../models/Settings");
const PlatformPayment = require("../models/PlatformPayment");
const { auth, requireSuperAdmin } = require("../middleware/auth");
const { makeImageUpload, singleImage, finalizeImage } = require("../middleware/upload");
const { normalizeTheme, parseTheme } = require("../lib/adminTheme");
const { getBranding, saveBranding } = require("../lib/landingBranding");
const landingContent = require("../lib/landingContent");
const { normalizeDomain, platformDomain, platformTarget } = require("../lib/hostStore");
const { getReservedSlugs, saveReservedSlugs, getSlugCooldownDays, DEFAULT_COOLDOWN_DAYS } = require("../lib/shopAddress");
const sharedShopAddress = require("../public/js/shop-address");
const billing = require("../lib/platformBilling");
const { approvePayment, rejectPayment } = require("../lib/billingApproval");
const { cleanKeys, featuresForStore, featureList, overridesForSelection } = require("../lib/features");
const { syncFeatureEntitlements, createStoreWithSubscription } = require("../lib/storeProvisioning");
const { assertShopName } = require("../lib/shopAddress");
const { writeAudit } = require("../lib/audit");
const { purgeStoreData } = require("../lib/storePurge");
const multer = require("multer");
const Addon = require("../models/Addon");
const addons = require("../lib/addons");

const DAY_MS = 24 * 60 * 60 * 1000;

function graceForSub(sub, policy) {
  const raw = sub && sub.graceDaysOverride;
  const custom = raw !== null && raw !== undefined && Number.isFinite(Number(raw));
  const days = custom ? Number(raw) : Number(policy && policy.defaultGraceDays);
  return Math.max(0, Math.min(90, Math.round(Number.isFinite(days) ? days : 7)));
}

// Store list + modals read this — due date, grace, and the day the ban lands.
function storeBillingView(sub, policy) {
  if (!sub) return null;
  const due = sub.nextBillingDate || sub.endDate || null;
  const grace = graceForSub(sub, policy);
  return {
    status: sub.status,
    dueDate: due,
    graceDays: grace,
    graceIsOverride: sub.graceDaysOverride !== null && sub.graceDaysOverride !== undefined,
    banDate: due ? new Date(new Date(due).getTime() + grace * DAY_MS) : null,
    suspendedAt: sub.billingSuspendedAt || null,
    suspendReason: sub.suspendReason || "",
  };
}

function parseBillingDate(value) {
  if (value === "" || value === null) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

// platform stats (trashed shops stay out of the live count)
router.get("/stats", auth, requireSuperAdmin, async (req, res) => {
  const [stores, trashedStores, users, products] = await Promise.all([
    Store.countDocuments({ deletedAt: null }),
    Store.countDocuments({ deletedAt: { $ne: null } }),
    User.countDocuments(),
    Product.countDocuments(),
  ]);
  res.json({ stores, trashedStores, users, products });
});

// sobgulo plan (super admin management er jonno — active ba inactive sob)
router.get("/plans", auth, requireSuperAdmin, async (req, res) => {
  const plans = await Plan.find().sort({ order: 1, price: 1 });
  res.json(plans);
});

// the feature registry — plan editor and store access UI read the same list
router.get("/features", auth, requireSuperAdmin, (_req, res) => {
  res.json(featureList());
});

// sobgulo store (owner er naam/email + effective feature access soho)
// ?status=trashed → sudhu trash list; default e trashed gulo dekha jay na
router.get("/stores", auth, requireSuperAdmin, async (req, res) => {
  const trashed = String(req.query.status || "").toLowerCase() === "trashed";
  const stores = await Store.find(trashed ? { deletedAt: { $ne: null } } : { deletedAt: null })
    .sort(trashed ? { deletedAt: -1 } : { createdAt: -1 })
    .populate("owner", "name email")
    .populate("plan");
  const policy = await billing.loadSettings();
  const subs = trashed
    ? []
    : await Subscription.find({ store: { $in: stores.map((s) => s._id) } }).lean();
  const byStore = new Map(subs.map((sub) => [String(sub.store), sub]));
  const rows = await Promise.all(
    stores.map(async (store) => {
      const row = store.toObject();
      row.access = await featuresForStore(store, store.plan);
      if (!trashed) row.billing = storeBillingView(byStore.get(String(store._id)), policy);
      return row;
    })
  );
  res.json(rows);
});

// super admin notun dokan khola — owner age theke registered thakte hobe
router.post("/stores", auth, requireSuperAdmin, async (req, res) => {
  try {
    const email = String((req.body && req.body.email) || "").trim().toLowerCase();
    const name = String((req.body && req.body.name) || "").trim();
    if (!email) return res.status(400).json({ message: "মালিকের ইমেইল দিন" });
    if (!name) return res.status(400).json({ message: "দোকানের নাম দিন" });

    const owner = await User.findOne({ email }).select("_id name email");
    if (!owner) {
      return res.status(404).json({ message: "এই ইমেইলে কোনো অ্যাকাউন্ট নেই — মালিককে আগে সাইনআপ করতে বলুন" });
    }

    const planSlug = String((req.body && req.body.planSlug) || "").trim().toLowerCase();
    const plan = planSlug
      ? await Plan.findOne({ slug: planSlug, active: true })
      : await Plan.findOne({ slug: "free", active: true });
    if (!plan) return res.status(404).json({ message: "প্যাকেজ পাওয়া যায়নি" });

    const wanted = String((req.body && req.body.slug) || "").trim();
    const finalSlug = wanted ? await assertShopName(wanted) : "";

    const { store, subscription } = await createStoreWithSubscription({
      ownerId: owner._id,
      name,
      slug: finalSlug,
      plan,
      strictSlug: Boolean(wanted),
    });

    const selected = req.body && req.body.features;
    if (Array.isArray(selected)) {
      const ov = overridesForSelection(plan, selected);
      store.featureOverrides = {
        granted: ov.granted,
        revoked: ov.revoked,
        updatedAt: new Date(),
        updatedBy: req.user.id,
      };
      await store.save();
      await syncFeatureEntitlements(store, plan);
    }

    await writeAudit({
      store: store._id,
      user: req.user.id,
      action: "store.create",
      entity: "Store",
      entityId: store._id,
      newValue: {
        name: store.name,
        slug: store.slug,
        owner: String(owner._id),
        plan: plan.slug,
        features: Array.isArray(selected) ? cleanKeys(selected) : null,
      },
    });

    res.status(201).json({
      store: store.toObject(),
      subscription,
      access: await featuresForStore(store, plan),
    });
  } catch (err) {
    res.status(err.status || 400).json({ message: err.message, code: err.code, reason: err.reason });
  }
});

// kono store er plan bodla — feature entitlement sathe sathe apply hoy
router.put("/stores/:id/plan", auth, requireSuperAdmin, async (req, res) => {
  try {
    const { planSlug } = req.body;
    const plan = await Plan.findOne({ slug: planSlug });
    if (!plan) return res.status(404).json({ message: "Plan pawa jayni" });
    const store = await Store.findById(req.params.id);
    if (!store) return res.status(404).json({ message: "Store pawa jayni" });
    const previous = String(store.plan);
    store.plan = plan._id;
    await store.save();
    const access = await syncFeatureEntitlements(store, plan);
    await writeAudit({
      store: store._id,
      user: req.user.id,
      action: "store.plan.change",
      entity: "Store",
      entityId: store._id,
      oldValue: { plan: previous },
      newValue: { plan: String(plan._id), slug: plan.slug },
    });
    res.json({ ...store.toObject(), access });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

// payment terms per store: due date + grace override (ban date = due + grace)
router.put("/stores/:id/billing", auth, requireSuperAdmin, async (req, res) => {
  try {
    const store = await Store.findById(req.params.id);
    if (!store) return res.status(404).json({ message: "Store pawa jayni" });
    if (store.deletedAt) return res.status(409).json({ message: "ট্র্যাশে থাকা দোকানের বিলিং বদলানো যাবে না" });
    const sub = await Subscription.findOne({ store: store._id });
    if (!sub) return res.status(404).json({ message: "Subscription pawa jayni" });

    const policy = await billing.loadSettings();
    const before = storeBillingView(sub.toObject(), policy);
    const body = req.body || {};

    if ("dueDate" in body) {
      const due = parseBillingDate(body.dueDate);
      if (due === undefined) return res.status(400).json({ message: "সঠিক পেমেন্ট তারিখ দিন" });
      sub.nextBillingDate = due;
    }

    if ("graceDays" in body) {
      if (body.graceDays === "" || body.graceDays === null) {
        sub.graceDaysOverride = null;
      } else {
        const days = Number(body.graceDays);
        if (!Number.isInteger(days) || days < 0 || days > 90) {
          return res.status(400).json({ message: "Grace দিন ০-৯০ এর মধ্যে দিন" });
        }
        sub.graceDaysOverride = days;
      }
    }

    await sub.save();
    await writeAudit({
      store: store._id,
      user: req.user.id,
      action: "store.billing.update",
      entity: "Subscription",
      entityId: sub._id,
      oldValue: { dueDate: before && before.dueDate, graceDays: before && before.graceDays },
      newValue: {
        dueDate: sub.nextBillingDate,
        graceDays: graceForSub(sub.toObject(), policy),
        note: String(body.note || "").trim().slice(0, 300),
      },
    });
    res.json({ billing: storeBillingView(sub.toObject(), policy), message: "পেমেন্টের তারিখ সেভ হয়েছে" });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

// manual ban — payment er jonno account bondho (storefront + owner admin)
router.post("/stores/:id/ban", auth, requireSuperAdmin, async (req, res) => {
  try {
    const store = await Store.findById(req.params.id);
    if (!store) return res.status(404).json({ message: "Store pawa jayni" });
    if (store.deletedAt) return res.status(409).json({ message: "ট্র্যাশে থাকা দোকান ব্যান করা যাবে না" });
    const sub = await Subscription.findOne({ store: store._id });
    if (!sub) return res.status(404).json({ message: "Subscription pawa jayni" });

    const now = new Date();
    sub.status = "suspended";
    sub.billingSuspendedAt = sub.billingSuspendedAt || now;
    sub.suspendReason = "manual";
    sub.suspendedBy = req.user.id;
    await sub.save();
    if (store.status !== "suspended") {
      store.status = "suspended";
      await store.save();
    }

    await writeAudit({
      store: store._id,
      user: req.user.id,
      action: "store.billing.ban",
      entity: "Subscription",
      entityId: sub._id,
      oldValue: { status: "active" },
      newValue: {
        status: "suspended",
        reason: "manual",
        note: String((req.body && req.body.note) || "").trim().slice(0, 300),
      },
    });

    const policy = await billing.loadSettings();
    res.json({
      billing: storeBillingView(sub.toObject(), policy),
      store: { _id: store._id, status: store.status },
      message: "দোকান ব্যান করা হয়েছে",
    });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.post("/stores/:id/unban", auth, requireSuperAdmin, async (req, res) => {
  try {
    const store = await Store.findById(req.params.id);
    if (!store) return res.status(404).json({ message: "Store pawa jayni" });
    const sub = await Subscription.findOne({ store: store._id });
    if (!sub) return res.status(404).json({ message: "Subscription pawa jayni" });

    const previous = { status: sub.status, reason: sub.suspendReason || "" };
    sub.status = "active";
    sub.billingSuspendedAt = null;
    sub.suspendReason = "";
    sub.suspendedBy = null;
    await sub.save();
    if (store.status === "suspended") {
      store.status = "active";
      await store.save();
    }

    await writeAudit({
      store: store._id,
      user: req.user.id,
      action: "store.billing.unban",
      entity: "Subscription",
      entityId: sub._id,
      oldValue: previous,
      newValue: { status: "active", reason: "" },
    });

    const policy = await billing.loadSettings();
    res.json({
      billing: storeBillingView(sub.toObject(), policy),
      store: { _id: store._id, status: store.status },
      message: "দোকান আবার চালু হয়েছে",
    });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

// per-store extra access — granted = plan er baire, revoked = plan e thakleo bondho
router.patch("/stores/:id/features", auth, requireSuperAdmin, async (req, res) => {
  try {
    const store = await Store.findById(req.params.id).populate("plan");
    if (!store) return res.status(404).json({ message: "Store pawa jayni" });
    const granted = cleanKeys(req.body && req.body.granted);
    const revoked = cleanKeys(req.body && req.body.revoked);
    const before = {
      granted: cleanKeys(store.featureOverrides && store.featureOverrides.granted),
      revoked: cleanKeys(store.featureOverrides && store.featureOverrides.revoked),
    };
    store.featureOverrides = {
      granted: granted.filter((key) => !revoked.includes(key)),
      revoked,
      updatedAt: new Date(),
      updatedBy: req.user.id,
    };
    await store.save();
    const access = await syncFeatureEntitlements(store, store.plan);
    await writeAudit({
      store: store._id,
      user: req.user.id,
      action: "store.features.update",
      entity: "Store",
      entityId: store._id,
      oldValue: before,
      newValue: { granted: store.featureOverrides.granted, revoked: store.featureOverrides.revoked },
    });
    res.json(access);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

// trash = soft delete. the address stays reserved and nothing is removed, so
// a restore brings the same shop back with all of its data.
router.post("/stores/:id/trash", auth, requireSuperAdmin, async (req, res) => {
  try {
    const store = await Store.findById(req.params.id);
    if (!store) return res.status(404).json({ message: "Store pawa jayni" });
    if (store.deletedAt) return res.json({ ...store.toObject(), alreadyTrashed: true });
    store.deletedAt = new Date();
    await store.save();
    await writeAudit({
      store: store._id,
      user: req.user.id,
      action: "store.trash",
      entity: "Store",
      entityId: store._id,
      oldValue: { deletedAt: null },
      newValue: { deletedAt: store.deletedAt, name: store.name, slug: store.slug },
    });
    res.json({ ...store.toObject(), alreadyTrashed: false });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.post("/stores/:id/restore", auth, requireSuperAdmin, async (req, res) => {
  try {
    const store = await Store.findById(req.params.id);
    if (!store) return res.status(404).json({ message: "Store pawa jayni" });
    if (!store.deletedAt) return res.json({ ...store.toObject(), alreadyActive: true });
    const trashedAt = store.deletedAt;
    store.deletedAt = null;
    await store.save();
    await writeAudit({
      store: store._id,
      user: req.user.id,
      action: "store.restore",
      entity: "Store",
      entityId: store._id,
      oldValue: { deletedAt: trashedAt },
      newValue: { deletedAt: null, name: store.name, slug: store.slug },
    });
    res.json({ ...store.toObject(), alreadyActive: false });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

// permanent delete — only from trash, and it wipes every tenant collection
router.delete("/stores/:id", auth, requireSuperAdmin, async (req, res) => {
  try {
    const store = await Store.findById(req.params.id).select("name slug deletedAt");
    if (!store) return res.status(404).json({ message: "Store pawa jayni" });
    if (!store.deletedAt) {
      return res.status(409).json({ message: "স্থায়ীভাবে মুছতে আগে দোকানটি ট্র্যাশে দিন", code: "not_trashed" });
    }
    const removed = await purgeStoreData(store._id);
    await Store.deleteOne({ _id: store._id });
    await writeAudit({
      store: store._id,
      user: req.user.id,
      action: "store.purge",
      entity: "Store",
      entityId: store._id,
      oldValue: { name: store.name, slug: store.slug, deletedAt: store.deletedAt },
      newValue: { removed },
    });
    res.json({ purged: true, removed });
  } catch (err) {
    res.status(err.status || 400).json({ message: err.message });
  }
});

// SaaS on/off switch (super admin) — panel er baire keu platform flag parbe na
router.get("/settings/saas", auth, requireSuperAdmin, async (req, res) => {
  if (process.env.APP_MODE === "single") return res.json({ saasEnabled: false });
  if (process.env.APP_MODE === "saas") return res.json({ saasEnabled: true });
  const doc = await Settings.findOne({ key: "saasEnabled" });
  res.json({ saasEnabled: doc ? doc.value === "true" : true });
});

// SaaS on/off switch (super admin)
router.put("/settings/saas", auth, requireSuperAdmin, async (req, res) => {
  const enabled = req.body.enabled ? "true" : "false";
  await Settings.findOneAndUpdate(
    { key: "saasEnabled" },
    { $set: { value: enabled } },
    { upsert: true }
  );
  res.json({ saasEnabled: enabled === "true" });
});

// Google Drive / Sheets integration — OAuth setup status (secret kokhono dekhay na)
router.get("/settings/google-drive", auth, requireSuperAdmin, async (req, res) => {
  const base = String(process.env.APP_URL || "").replace(/\/+$/, "");
  res.json({
    clientIdConfigured: !!process.env.GOOGLE_CLIENT_ID,
    clientSecretConfigured: !!process.env.GOOGLE_CLIENT_SECRET,
    configured: !!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET),
    redirectUri:
      process.env.GOOGLE_REDIRECT_URI || (base ? base + "/api/integrations/google/callback" : ""),
  });
});

// platform addressing: the domain every shop lives under + the reserved names
router.get("/settings/platform", auth, requireSuperAdmin, async (req, res) => {
  try {
    res.json({
      platformDomain: (await platformDomain()) || "",
      platformIp: (await platformTarget()) || "",
      reservedSlugs: await getReservedSlugs(),
      defaultReservedSlugs: sharedShopAddress.DEFAULT_RESERVED,
      slugCooldownDays: await getSlugCooldownDays(),
      defaultCooldownDays: DEFAULT_COOLDOWN_DAYS,
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

router.put("/settings/platform", auth, requireSuperAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    if (body.platformDomain !== undefined) {
      const raw = String(body.platformDomain || "").trim();
      const domain = raw ? normalizeDomain(raw) : "";
      if (raw && !domain) {
        return res.status(400).json({ message: "ডোমেইন ঠিকভাবে লিখুন (যেমন: myshop.com)" });
      }
      await Settings.findOneAndUpdate({ key: "platformDomain" }, { $set: { value: domain } }, { upsert: true });
    }
    if (body.platformIp !== undefined) {
      const ip = String(body.platformIp || "").trim().slice(0, 120);
      await Settings.findOneAndUpdate({ key: "platformIp" }, { $set: { value: ip } }, { upsert: true });
    }
    if (body.reservedSlugs !== undefined) {
      await saveReservedSlugs(body.reservedSlugs);
    }
    if (body.slugCooldownDays !== undefined) {
      const days = Number(body.slugCooldownDays);
      if (!Number.isFinite(days) || days < 0 || days > 365) {
        return res.status(400).json({ message: "কুলডাউন ০–৩৬৫ দিনের মধ্যে হতে হবে" });
      }
      await Settings.findOneAndUpdate(
        { key: "slugChangeCooldownDays" },
        { $set: { value: String(Math.floor(days)) } },
        { upsert: true }
      );
    }
    res.json({
      platformDomain: (await platformDomain()) || "",
      platformIp: (await platformTarget()) || "",
      reservedSlugs: await getReservedSlugs(),
      slugCooldownDays: await getSlugCooldownDays(),
      defaultCooldownDays: DEFAULT_COOLDOWN_DAYS,
    });
  } catch (err) {
    res.status(err.status || 400).json({ message: err.message });
  }
});

// super admin panel er design colors (platform level, kono store er noy)
router.get("/settings/theme", auth, requireSuperAdmin, async (req, res) => {
  const doc = await Settings.findOne({ key: "adminTheme" });
  res.json({ theme: parseTheme(doc ? doc.value : "") });
});

router.put("/settings/theme", auth, requireSuperAdmin, async (req, res) => {
  const theme = normalizeTheme(req.body && req.body.theme);
  await Settings.findOneAndUpdate(
    { key: "adminTheme" },
    { $set: { value: JSON.stringify(theme) } },
    { upsert: true }
  );
  res.json({ theme });
});

/* ------------------------------------------------- landing page branding */

const BRANDING_DIR = path.join(__dirname, "..", "public", "uploads", "branding");
const brandingImage = makeImageUpload({ maxBytes: 20 * 1024 * 1024, allowSvg: true });

router.get("/settings/landing", auth, requireSuperAdmin, async (req, res) => {
  try {
    res.json({ branding: await getBranding() });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

router.put("/settings/landing", auth, requireSuperAdmin, async (req, res) => {
  try {
    const patch = (req.body && req.body.branding) || req.body || {};
    res.json({ branding: await saveBranding(patch) });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

for (const field of ["logo", "favicon"]) {
  router.post(`/settings/landing/${field}`, auth, requireSuperAdmin, singleImage(brandingImage, field), finalizeImage({ dir: BRANDING_DIR, allowSvg: true }), async (req, res) => {
    try {
      if (!req.file) return res.status(400).json({ message: "No file uploaded" });
      const url = "/uploads/branding/" + req.file.filename;
      const branding = await saveBranding({ [field]: url });
      res.json({ [field]: url, branding });
    } catch (err) {
      res.status(400).json({ message: err.message });
    }
  });

  router.delete(`/settings/landing/${field}`, auth, requireSuperAdmin, async (req, res) => {
    try {
      const branding = await saveBranding({ [field]: "" });
      res.json({ [field]: "", branding });
    } catch (err) {
      res.status(400).json({ message: err.message });
    }
  });
}

/* --------------------------------------------- landing page content */

const LANDING_DIR = path.join(__dirname, "..", "public", "uploads", "landing");
const landingAsset = makeImageUpload({ maxBytes: 20 * 1024 * 1024 });

router.get("/settings/landing/content", auth, requireSuperAdmin, async (req, res) => {
  try {
    res.json({ content: await landingContent.getContent() });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

router.put("/settings/landing/content", auth, requireSuperAdmin, async (req, res) => {
  try {
    const patch = (req.body && req.body.content) || req.body || {};
    res.json({ content: await landingContent.saveContent(patch) });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

// one uploader for design screenshots and custom-section images
router.post(
  "/settings/landing/asset",
  auth,
  requireSuperAdmin,
  singleImage(landingAsset, "image"),
  finalizeImage({ dir: LANDING_DIR }),
  async (req, res) => {
    if (!req.file) return res.status(400).json({ message: "No file uploaded" });
    res.json({ url: "/uploads/landing/" + req.file.filename });
  }
);

/* ------------------------------------------------------------ billing */

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// sob platform payment (invoice) — status filter + search
router.get("/billing/payments", auth, requireSuperAdmin, async (req, res) => {
  const status = String(req.query.status || "").trim().toLowerCase();
  const filter = {};
  if (["pending", "approved", "rejected"].includes(status)) filter.status = status;

  const q = String(req.query.q || "").trim();
  if (q) {
    const rx = new RegExp(escapeRegex(q), "i");
    filter.$or = [{ invoiceNo: rx }, { storeName: rx }, { trxid: rx }, { senderNumber: rx }, { paygateId: rx }];
  }

  const [rows, grouped] = await Promise.all([
    PlatformPayment.find(filter)
      .sort({ createdAt: -1 })
      .limit(200)
      .populate("user", "name email phone")
      .populate("plan", "name slug"),
    PlatformPayment.aggregate([{ $group: { _id: "$status", n: { $sum: 1 } } }]),
  ]);

  const counts = { pending: 0, approved: 0, rejected: 0 };
  grouped.forEach((row) => {
    if (counts[row._id] !== undefined) counts[row._id] = row.n;
  });

  res.json({
    counts,
    payments: rows.map((row) => ({
      ...billing.paymentView(row),
      user: row.user
        ? { name: row.user.name || "", email: row.user.email || "", phone: row.user.phone || "" }
        : null,
    })),
  });
});

// approve → store create / plan upgrade (atomic claim bhitore hoy)
router.put("/billing/payments/:id/approve", auth, requireSuperAdmin, async (req, res) => {
  try {
    const out = await approvePayment({
      paymentId: req.params.id,
      adminId: req.user.id,
      features: req.body && req.body.features,
    });
    if (Array.isArray(req.body && req.body.features) && out.store) {
      await writeAudit({
        store: out.store._id,
        user: req.user.id,
        action: "store.features.update",
        entity: "Store",
        entityId: out.store._id,
        newValue: {
          granted: (out.store.featureOverrides && out.store.featureOverrides.granted) || [],
          revoked: (out.store.featureOverrides && out.store.featureOverrides.revoked) || [],
          via: "payment.approve",
        },
      });
    }
    res.json({
      payment: billing.paymentView(out.payment),
      storeSlug: out.store ? out.store.slug : null,
      slugAdjusted: Boolean(out.payment.slugAdjusted),
      message: "পেমেন্ট অনুমোদিত হয়েছে",
    });
  } catch (err) {
    res.status(err.status || 400).json({ message: err.message });
  }
});

router.put("/billing/payments/:id/reject", auth, requireSuperAdmin, async (req, res) => {
  try {
    const row = await rejectPayment({
      paymentId: req.params.id,
      adminId: req.user.id,
      reason: req.body && req.body.reason,
    });
    res.json({ payment: billing.paymentView(row), message: "পেমেন্ট বাতিল হয়েছে" });
  } catch (err) {
    res.status(err.status || 400).json({ message: err.message });
  }
});

// manual payment instruction + API settings (secret key masked)
router.get("/billing/settings", auth, requireSuperAdmin, async (req, res) => {
  const settings = await billing.loadSettings();
  res.json({ settings: billing.maskedSettings(settings) });
});

router.put("/billing/settings", auth, requireSuperAdmin, async (req, res) => {
  try {
    const incoming = (req.body && req.body.settings) || req.body || {};
    const settings = await billing.saveSettings(incoming);
    res.json({ settings: billing.maskedSettings(settings) });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

/* ------------------------------------------------- add-ons / plugins */

const zipUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: addons.MAX_ZIP_BYTES, files: 1 },
  fileFilter: (_req, file, cb) => {
    const type = String(file.mimetype || "").toLowerCase();
    if (["application/zip", "application/x-zip-compressed", "application/octet-stream"].includes(type)) {
      return cb(null, true);
    }
    const err = new Error("শুধু .zip ফাইল আপলোড করা যাবে");
    err.status = 400;
    cb(err);
  },
});

function uploadZip(req, res, next) {
  zipUpload.single("zip")(req, res, (err) => {
    if (!err) return next();
    if (err.code === "LIMIT_FILE_SIZE") {
      return res.status(400).json({ message: "zip সর্বোচ্চ ২০MB হতে পারে" });
    }
    return res.status(err.status || 400).json({ message: err.message });
  });
}

router.get("/addons", auth, requireSuperAdmin, async (_req, res) => {
  const rows = await Addon.find().sort({ createdAt: -1 });
  const out = await Promise.all(
    rows.map(async (a) =>
      addons.adminView(a, await Store.countDocuments({ deletedAt: null, disabledAddons: { $ne: a.key } }))
    )
  );
  res.json(out);
});

// same key abar upload korle package replace hoy (version update)
router.post("/addons/upload", auth, requireSuperAdmin, uploadZip, async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ message: "zip ফাইল দিন" });
    const inspected = addons.inspectZip(req.file.buffer);
    const existed = await Addon.findOne({ key: inspected.manifest.key });
    const addon = await addons.installAddon(req.file.buffer, req.user.id, inspected);
    await writeAudit({
      user: req.user.id,
      action: existed ? "addon.update" : "addon.upload",
      entity: "Addon",
      entityId: addon._id,
      oldValue: existed ? { version: existed.version, fileCount: existed.fileCount } : undefined,
      newValue: { key: addon.key, name: addon.name, version: addon.version, fileCount: addon.fileCount },
    });
    res.status(existed ? 200 : 201).json(addons.adminView(addon));
  } catch (err) {
    res.status(err.status || 400).json({ message: err.message });
  }
});

router.patch("/addons/:id", auth, requireSuperAdmin, async (req, res) => {
  try {
    const addon = await Addon.findById(req.params.id);
    if (!addon) return res.status(404).json({ message: "অ্যাড-অন পাওয়া যায়নি" });
    const before = { name: addon.name, nameEn: addon.nameEn, description: addon.description, status: addon.status };
    const body = req.body || {};
    if (body.name !== undefined) {
      const name = String(body.name || "").trim();
      if (!name || name.length > 80) return res.status(400).json({ message: "নাম ১–৮০ অক্ষরের মধ্যে দিন" });
      addon.name = name;
    }
    if (body.nameEn !== undefined) addon.nameEn = String(body.nameEn || "").trim().slice(0, 80);
    if (body.description !== undefined) addon.description = String(body.description || "").trim().slice(0, 300);
    if (body.status !== undefined) {
      if (!["active", "disabled"].includes(body.status)) {
        return res.status(400).json({ message: "status হবে active অথবা disabled" });
      }
      addon.status = body.status;
    }
    await addon.save();
    await writeAudit({
      user: req.user.id,
      action: "addon.update",
      entity: "Addon",
      entityId: addon._id,
      oldValue: before,
      newValue: { name: addon.name, nameEn: addon.nameEn, description: addon.description, status: addon.status },
    });
    res.json(addons.adminView(addon));
  } catch (err) {
    res.status(err.status || 400).json({ message: err.message });
  }
});

router.delete("/addons/:id", auth, requireSuperAdmin, async (req, res) => {
  try {
    const addon = await Addon.findById(req.params.id);
    if (!addon) return res.status(404).json({ message: "অ্যাড-অন পাওয়া যায়নি" });
    await addons.removeAddonFiles(addon.key);
    await Addon.deleteOne({ _id: addon._id });
    // store gulor off-list theke key shoriye dao — orphan key rakha jabe na
    await Store.updateMany({ disabledAddons: addon.key }, { $pull: { disabledAddons: addon.key } });
    await writeAudit({
      user: req.user.id,
      action: "addon.delete",
      entity: "Addon",
      entityId: addon._id,
      oldValue: { key: addon.key, name: addon.name, version: addon.version },
    });
    res.json({ deleted: true });
  } catch (err) {
    res.status(err.status || 400).json({ message: err.message });
  }
});

// per-store add-on control: disabled list-e je key gulo ache shegulo ei dokane dekhabe na
router.patch("/stores/:id/addons", auth, requireSuperAdmin, async (req, res) => {
  try {
    const store = await Store.findById(req.params.id);
    if (!store) return res.status(404).json({ message: "Store pawa jayni" });
    const wanted = Array.from(new Set((Array.isArray(req.body && req.body.disabled) ? req.body.disabled : []).map((k) => String(k || ""))));
    const known = await Addon.find({ key: { $in: wanted } }).select("key");
    const disabled = known.map((a) => a.key);
    const before = store.disabledAddons || [];
    store.disabledAddons = disabled;
    await store.save();
    await writeAudit({
      store: store._id,
      user: req.user.id,
      action: "store.addons.update",
      entity: "Store",
      entityId: store._id,
      oldValue: { disabledAddons: before },
      newValue: { disabledAddons: disabled },
    });
    res.json({ disabledAddons: disabled });
  } catch (err) {
    res.status(err.status || 400).json({ message: err.message });
  }
});

module.exports = router;
