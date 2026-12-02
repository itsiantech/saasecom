const express = require("express");
const router = express.Router();
const publicStore = require("../middleware/publicStore");
const catalog = require("../controllers/publicCatalogController");
const shop = require("../controllers/publicShopController");
const settings = require("../controllers/settingsController");
const appearance = require("../controllers/appearanceController");
const landingBranding = require("../lib/landingBranding");
const landingContent = require("../lib/landingContent");
const { renamedAddress } = require("../lib/shopAddress");
const tenantAdmin = require("../lib/tenantAdmin");
const { auth, optionalAuth } = require("../middleware/auth");

/* ------------------------------------------------------------------ *
 * /api/public/* — read API for the Next.js storefront.
 * Mounted BEFORE middleware/tenant (server.js); middleware/publicStore
 * decides the store from host / x-store-domain / x-store-slug / ?store=
 * only — never from the JWT, so a logged-in shopper cannot read another
 * store's catalog by accident.
 * ------------------------------------------------------------------ */

// platform branding is host-independent — must answer before publicStore,
// which 404s on the platform host (there is no shop there).
router.get("/branding", async (_req, res) => {
  try {
    res.set("Cache-Control", "no-store");
    res.json({ branding: await landingBranding.getBranding() });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// landing page content (text, images, section visibility) edited by the owner
router.get("/landing", async (_req, res) => {
  try {
    res.set("Cache-Control", "no-store");
    res.json({ content: await landingContent.getContent() });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// an old shop address (renamed within the last 90 days) → its current site.
// The Next proxy asks before rendering so old links get a real 301.
router.get("/address-redirect", async (req, res) => {
  res.set("Cache-Control", "no-store");
  const host = String(req.query.host || "").trim().toLowerCase().slice(0, 300);
  if (!host) return res.json({ redirect: null });
  try {
    res.json({ redirect: await renamedAddress(host) });
  } catch {
    res.json({ redirect: null });
  }
});

// tenant admin login page data — host only, and it must answer while the
// store is suspended so the owner still sees the notice and the login form.
router.get("/tenant-meta", async (req, res) => {
  try {
    res.set("Cache-Control", "no-store");
    const store = await tenantAdmin.tenantStoreFor(req);
    if (!store) return res.status(404).json({ message: "Ei thikanay kono dokan nei" });
    const meta = await tenantAdmin.tenantMeta(store);
    if (!meta.whiteLabelAdmin) {
      return res.status(403).json({ code: "feature_locked", message: "এই সুবিধাটি আপনার প্যাকেজে নেই" });
    }
    res.json(meta);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

router.use(publicStore);

router.get("/store", catalog.getStoreInfo);
router.get("/home", catalog.listHome);
router.get("/categories", catalog.listCategories);
router.get("/brands", catalog.listBrands);
router.get("/attributes", catalog.listAttributes);
router.get("/products", catalog.listProducts);
router.get("/products/suggestions", catalog.suggestions);
router.get("/products/:slug", catalog.getProduct);
router.get("/products/:slug/reviews", shop.listReviews);
router.post("/products/:slug/reviews", optionalAuth, shop.createReview);
// book module (plan + owner switch); all four answer 404 while it is off
router.get("/authors", catalog.listAuthors);
router.get("/authors/:slug", catalog.getAuthor);
router.get("/publishers", catalog.listPublishers);
router.get("/publishers/:slug", catalog.getPublisher);
router.get("/genres", catalog.listBookGenres);
router.get("/hero-slides", catalog.listHeroSlides);
router.get("/flash-sales", catalog.listFlashSales);
// CMS pages (module "pages"); both 404 while the store has it off
router.use("/pages", require("./publicPages"));
// published theme + tokens for the storefront; ?preview=<token> serves the draft
router.get("/appearance", appearance.publicAppearance);

// checkout config for the storefront (fields, payment options, shipping areas).
// optionalAuth so a logged-in shopper gets their saved address as prefill.
router.get("/checkout", optionalAuth, settings.checkoutGet);
// live shipping options for a district/cart context (area, weight, international…)
router.post("/shipping-quote", settings.shippingQuote);

router.get("/orders/track", shop.trackOrder);
// account: the logged-in customer's own order history
router.get("/orders", auth, shop.listMyOrders);
router.get("/orders/:number", auth, shop.getMyOrder);

router.get("/wishlist", auth, shop.getWishlist);
router.post("/wishlist", auth, shop.toggleWishlist);

// product builder (plan feature productBuilder); 404s when the store has it off
router.use("/builder", require("./publicBuilder"));

// retail cash + EMI offers (plan feature installments); 404s when off
router.use("/installments", require("./publicInstallments"));

module.exports = router;
