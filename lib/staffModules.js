/* ==========================================================================
   API path → package module, so staff presets are enforced in ONE place
   instead of 30 route files. Longest prefix wins.
   Anything absent here is owner/superadmin-only — a staff token gets 403,
   which keeps a new router safe by default until someone maps it on purpose.
   ========================================================================== */
const PREFIXES = [
  ["/api/product-catalog", "products"],
  ["/api/product-form", "products"],
  ["/api/products", "products"],
  ["/api/admin/overview", "products"],
  ["/api/categories", "categories"],
  ["/api/brands", "brands"],
  ["/api/pages", "pages"],
  ["/api/customers", "customers"],
  ["/api/blacklist", "orders"],
  ["/api/orders", "orders"],
  ["/api/coupons", "coupons"],
  ["/api/promotions", "coupons"],
  ["/api/flash-sales", "flashSales"],
  ["/api/admin/inventory", "inventory"],
  ["/api/admin/accounts", "accounts"],
  ["/api/admin/reports", "reports"],
  ["/api/books", "books"],
  ["/api/specs", "productBuilder"],
  ["/api/builder", "productBuilder"],
  ["/api/admin/lens", "lensSelector"],
  ["/api/wholesale", "wholesale"],
  ["/api/installments", "partialPayment"],
  ["/api/retail-installments", "installments"],
  ["/api/suppliers", "supplierPortal"],
  ["/api/integrations", "googleDriveSync"],
  ["/api/hero-slides", "settings"],
  ["/api/appearance", "settings"],
  ["/api/international", "settings"],
  ["/api/storefront", "settings"],
  ["/api/settings", "settings"],
  ["/api/shop-address", "settings"],
  ["/api/staff", "staff"],
];

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/* The panel shell renders the shop's brand before it knows what the caller may
 * edit, so these read-only paths stay open to any store account. Everything
 * listed returns display text only — no keys, no secrets. */
const SHELL_READS = ["/api/settings/site"];

function pathOf(req) {
  return String(req.originalUrl || req.url || "").split("?")[0];
}

function isShellRead(req) {
  return READ_METHODS.has(String(req.method || "").toUpperCase()) && SHELL_READS.includes(pathOf(req));
}

function moduleFor(req) {
  const path = pathOf(req);
  const hit = PREFIXES.find(([prefix]) => path === prefix || path.startsWith(prefix + "/"));
  return hit ? hit[1] : null;
}

function wantedLevel(req) {
  return READ_METHODS.has(String(req.method || "").toUpperCase()) ? "read" : "write";
}

module.exports = { PREFIXES, SHELL_READS, moduleFor, wantedLevel, isShellRead };
