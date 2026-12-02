require("dotenv").config();
const path = require("path");
const express = require("express");
const cors = require("cors");

const mongoose = require("mongoose");
const Store = require("./models/Store");

const app = express();
app.use(cors());
// NID uploads are base64 JSON; the default 100kb cap would reject them (20MB file ≈ 27MB base64).
app.use("/api/public/installments/documents", express.json({ limit: "30mb" }));
// rawBody kept for HMAC-verified webhooks
app.use(express.json({ verify: (req, _res, buf) => { req.rawBody = buf; } }));

// Liveness probe for the deploy pipeline — mounted before tenant resolution so any host can hit it.
app.get("/api/health", (req, res) => {
  res.json({ status: "ok", db: mongoose.connection.readyState === 1 ? "up" : "down" });
});

// live shop-address check — onboarding has no store yet, so this must skip tenant resolution
app.use("/api", require("./routes/shopAddress"));

// PayGate posts signed payment events here from its own host — no shop host, so
// it must be mounted before tenant resolution rejects host-less requests.
app.use("/api/webhooks", require("./routes/paygateWebhook"));

// public storefront resolves its own store by slug, so it mounts before tenant middleware
app.use("/api/storefront", require("./routes/storefront"));
app.use("/api/public", require("./routes/publicApi"));

app.use(require("./middleware/tenant"));
app.use("/api/products", require("./routes/products"));
app.use("/api/auth", require("./routes/auth"));
app.use("/api/stores", require("./routes/stores"));
app.use("/api/plans", require("./routes/plans"));
app.use("/api/admin", require("./routes/admin"));
app.use("/api/subscriptions", require("./routes/subscriptions"));
// Mounted before /api/billing so the PayGate paths win regardless of what the
// manual-billing router grows later.
app.use("/api/billing/paygate", require("./routes/billingPaygate"));
app.use("/api/billing", require("./routes/billing"));
app.use("/api/orders", require("./routes/orders"));
app.use("/api/customers", require("./routes/customers"));
app.use("/api/blacklist", require("./routes/blacklist"));
// Isolated module: a supplier load failure must never stop the app from booting.
try {
  app.use("/api/suppliers", require("./routes/suppliers"));
} catch (err) {
  console.error("Suppliers module mount failed:", err.message);
}
// Isolated module: reports must never stop the app from booting.
try {
  app.use("/api/admin/reports", require("./routes/reports"));
} catch (err) {
  console.error("Reports module mount failed:", err.message);
}
// Isolated module: inventory must never stop the app from booting.
try {
  app.use("/api/admin/inventory", require("./routes/inventory"));
} catch (err) {
  console.error("Inventory module mount failed:", err.message);
}
// Isolated module: accounts must never stop the app from booting.
try {
  app.use("/api/admin/accounts", require("./routes/accounts"));
} catch (err) {
  console.error("Accounts module mount failed:", err.message);
}
// Isolated module: dashboard overview aggregate.
try {
  app.use("/api/admin/overview", require("./routes/overview"));
} catch (err) {
  console.error("Overview module mount failed:", err.message);
}
app.use("/api/staff", require("./routes/staff"));
app.use("/api/plans", require("./routes/plans"));
app.use("/api/admin", require("./routes/admin"));
app.use("/api/categories", require("./routes/categories"));
app.use("/api/brands", require("./routes/brands"));
app.use("/api/pages", require("./routes/pages"));
app.use("/api/product-form", require("./routes/productForm"));
// Isolated module: lens selector admin must never stop the app from booting.
try {
  app.use("/api/admin/lens", require("./routes/lensAdmin"));
} catch (err) {
  console.error("Lens selector module mount failed:", err.message);
}
// Isolated module: product builder specs must never stop the app from booting.
try {
  app.use("/api/specs", require("./routes/specs"));
} catch (err) {
  console.error("Specs module mount failed:", err.message);
}
// admin side of the product builder (templates, sandbox, saved builds)
try {
  app.use("/api/builder", require("./routes/builder"));
} catch (err) {
  console.error("Builder module mount failed:", err.message);
}
app.use("/api/settings", require("./routes/settings"));
// Isolated module: Google Drive/Sheets integration must never stop the app from booting.
try {
  app.use("/api/integrations", require("./routes/integrations"));
} catch (err) {
  console.error("Google integrations module mount failed:", err.message);
}
app.use("/api/appearance", require("./routes/appearance"));
app.use("/api/cart", require("./routes/cart"));
app.use("/api/international", require("./routes/international"));
app.use("/api/wholesale", require("./routes/wholesale"));
app.use("/api/installments", require("./routes/installments"));
// retail cash + EMI back office (settings, review queue, schedule, payments)
app.use("/api/retail-installments", require("./routes/retailInstallments"));
app.use("/api/product-catalog", require("./routes/productCatalog"));
app.use("/api/promotions", require("./routes/promotions"));
app.use("/api/flash-sales", require("./routes/flashSales"));
app.use("/api/coupons", require("./routes/coupons"));
app.use("/api/hero-slides", require("./routes/heroSlides"));
app.use("/api/addons", require("./routes/addons"));
// Isolated module: book / ebook back office must never stop the app from booting.
try {
  app.use("/api/books", require("./routes/books"));
} catch (err) {
  console.error("Books module mount failed:", err.message);
}
// ---- tenant host (amar-dokan.platform.com ba dokan.com) — ekhane storefront ar store panel cholbe
const { resolveHostStore } = require("./lib/hostStore");
const { storefrontUrl } = require("./lib/storefrontUrl");
const { featuresForStore } = require("./lib/features");
const { hostKind } = require("./lib/hostKind");

// white-label login is the only page a shop host may serve from the panel
const PLATFORM_ONLY_PAGES = new Set(["/admin.html", "/admin-login.html", "/index.html", "/setup.html", "/plan-checkout.html"]);

function sendTenantAdmin(res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; img-src 'self' data: https:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
  );
  res.sendFile(path.join(__dirname, "public", "tenant-admin.html"));
}

// store er frontend = Next.js themed site (Store Settings → Appearance er published theme)
async function toStorefront(res, req, store) {
  const target = await storefrontUrl(store);
  const here = req.protocol + "://" + req.get("host");
  if (target.replace(/\/$/, "") === here.replace(/\/$/, "")) return false; // loop hobe na
  res.redirect(302, target);
  return true;
}

app.use(require("./middleware/hostGate"));

app.use(async (req, res, next) => {
  if (req.method !== "GET" && req.method !== "HEAD") return next();
  try {
    const store = await resolveHostStore(req);
    if (!store) return next();
    if (req.path === "/admin.html") {
      // additive entry point: shop owners get their own login here; the
      // platform superadmin panel stays on api.<platform>/admin.html
      const access = await featuresForStore(store);
      if (!access.features.whiteLabelAdmin) {
        return res.status(404).send("এই ঠিকানায় অ্যাডমিন প্যানেল নেই");
      }
      return sendTenantAdmin(res);
    }
    if (PLATFORM_ONLY_PAGES.has(req.path)) return res.status(404).send("এই ঠিকানায় প্ল্যাটফর্ম পেজ নেই — দোকান ম্যানেজ করতে ড্যাশবোর্ড ব্যবহার করুন।");
    if (req.path === "/") {
      if (await toStorefront(res, req, store)) return;
      return res.sendFile(path.join(__dirname, "public", "shop.html"));
    }
    next();
  } catch (err) {
    next(err);
  }
});

// purano /?store=slug link ekhon /slug e jay, jate shared link ভাঙে না
app.use((req, res, next) => {
  const slug = String(req.query.store || "").trim().toLowerCase();
  if (req.path === "/" && /^[a-z0-9][a-z0-9-]{0,62}$/.test(slug)) return res.redirect(302, "/" + slug);
  next();
});

// Add-on pages are untrusted uploads: every file carries a sandbox CSP, so
// even a directly opened page runs with an opaque origin (no cookies/storage).
app.use(
  "/addons",
  (_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src *; frame-ancestors 'self'; sandbox allow-scripts allow-forms allow-popups allow-modals"
    );
    next();
  },
  express.static(path.join(__dirname, "storage", "addons"), {
    index: false,
    redirect: false,
    dotfiles: "deny",
    fallthrough: false,
  }),
  // central handler fs-errors ke multer bhabe 400 dey — ekhane nijer 404
  (err, _req, res, _next) => {
    const missing = err.code === "ENOENT" || err.status === 404;
    res.status(missing ? 404 : err.status || 500).json({ message: missing ? "ফাইল পাওয়া যায়নি" : err.message });
  }
);

// Uploaded files are untrusted: never let a browser sniff them into HTML/JS,
// and sandbox anything that is opened directly.
app.use("/uploads", (_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox"
  );
  next();
});

// the tenant login template is only served through /admin.html on a shop host
app.get("/tenant-admin.html", (_req, res) => {
  res.status(404).send("Not found");
});

// an unresolved shop host (typo subdomain, unverified custom domain) must not
// fall through to the platform superadmin panel
app.get("/admin.html", async (req, res, next) => {
  try {
    const kind = await hostKind(req);
    if (kind === "store" || kind === "unknown") return res.status(404).send("Not found");
    next();
  } catch (err) {
    next(err);
  }
});

// TinyMCE comes from npm but runs in the panel. Serving it under /js/ reuses
// the one prefix the shop-host nginx already routes to Express, so no nginx
// rule is needed for white-label admin panels.
app.use(
  "/js/vendor/tinymce",
  express.static(path.join(__dirname, "node_modules/tinymce"), { maxAge: "7d", index: false })
);

app.use(express.static("public"));

// Store er folder address: /demo-store → shudhu redirect to the themed Next storefront
const RESERVED = new Set(["api", "css", "js", "uploads", "node_modules"]);
app.use(async (req, res, next) => {
  if (req.method !== "GET") return next();
  try {
    const slug = decodeURIComponent(req.path.slice(1)).toLowerCase();
    if (RESERVED.has(slug) || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(slug)) return next();
    const store = await Store.findOne({ slug });
    if (!store) return next();
    if (await toStorefront(res, req, store)) return;
    res.sendFile(path.join(__dirname, "public", "shop.html"));
  } catch (err) {
    next(err);
  }
});

// Central error handler — catches multer (file type / size) and any thrown errors.
app.use((err, req, res, next) => {
  const isMulter = err && (err.name === "MulterError" || /image|file/i.test(err.message || ""));
  if (isMulter) {
    const msg = err.code === "LIMIT_FILE_SIZE" ? "File 20MB er beshi hote parbe na" : err.message;
    return res.status(400).json({ message: msg });
  }
  res.status(err.status || 500).json({ message: err.message || "Server error" });
});

const PORT = process.env.PORT || 3000;
mongoose
  .connect(process.env.MONGO_URI)
  .then(() => console.log("MongoDB connected"))
  .catch((err) => console.log("MongoDB error:", err.message));
app.listen(PORT, () => console.log(`Server running on port ${PORT}`));

// Daily installment reminders/overdue pass; also exposed via POST /api/installments/admin/run-scheduler.
const { startInstallmentScheduler } = require("./services/installmentScheduler");
mongoose.connection.once("open", () => startInstallmentScheduler());

// Nightly report reconciliation (02:30 Asia/Dhaka, last 3 completed days).
const { startReportScheduler } = require("./services/reportScheduler");
mongoose.connection.once("open", () => startReportScheduler());

// SaaS billing reminders (09:00 Asia/Dhaka) — enqueues only; REDIS_URL na
// thakle queue chara inline pathay. Standalone worker: npm run worker.
const { startBillingCron } = require("./src/jobs/billingCron");
mongoose.connection.once("open", () => startBillingCron());