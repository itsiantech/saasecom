/* Storefront menu — a 3-level tree of storefront pages, CMS pages, categories
 * and book-module publishers. Stored as JSON in Settings (key: storefront_menu).
 * Only type + ref are persisted; labels and links are resolved from the live
 * page list, Page/Category/Publisher collections on every read, so a renamed
 * category, page or publisher stays correct. */

const PAGES = [
  { ref: "home", label: "Home", bn: "হোম", path: "/" },
  { ref: "shop", label: "Shop", bn: "শপ", path: "/shop" },
  { ref: "cart", label: "Cart", bn: "কার্ট", path: "/cart" },
  { ref: "checkout", label: "Checkout", bn: "চেকআউট", path: "/checkout" },
  { ref: "account", label: "Account", bn: "আমার অ্যাকাউন্ট", path: "/account" },
  { ref: "track-order", label: "Track order", bn: "অর্ডার ট্র্যাক", path: "/track-order" },
  { ref: "wishlist", label: "Wishlist", bn: "উইশলিস্ট", path: "/wishlist" },
  { ref: "contact", label: "Contact", bn: "যোগাযোগ", path: "/contact" },
  // book module only — publishers index (books are hidden while the module is off)
  { ref: "publishers", label: "Publishers", bn: "প্রকাশনী", path: "/publishers" },
];

const PAGE_BY_REF = new Map(PAGES.map((page) => [page.ref, page]));
const MENU_TYPES = new Set(["page", "cms", "category", "publisher"]);
const MAX_DEPTH = 3;
const MAX_ITEMS = 120;
const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
const OBJECT_ID_RE = /^[a-f0-9]{24}$/i;
// a CMS page slug (slugify output: latin or Bengali letters, digits, - and _)
const SLUG_RE = /^[0-9a-z\u0980-\u09ff][0-9a-z\u0980-\u09ff_-]{0,99}$/i;

function parseMenu(value) {
  if (Array.isArray(value)) return value;
  const raw = String(value == null ? "" : value).trim();
  if (!raw || raw.length > 64 * 1024) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

// Persisted shape: { id, type: "page"|"cms"|"category"|"publisher", ref, children }.
// Unknown pages, foreign categories/publishers/pages, duplicates and anything
// past level 3 are dropped.
function normalizeMenu(value, options = {}) {
  const allowed = options.allowedCategoryIds
    ? new Set(options.allowedCategoryIds.map(String))
    : null;
  const allowedPublishers = options.allowedPublisherIds
    ? new Set(options.allowedPublisherIds.map(String))
    : null;
  const allowedPages = options.allowedPageSlugs
    ? new Set(options.allowedPageSlugs.map((slug) => String(slug || "").toLowerCase()))
    : null;
  const seenRefs = new Set();
  const seenIds = new Set();
  let count = 0;
  let nextId = 1;

  function nextGeneratedId() {
    let id = "m" + nextId++;
    while (seenIds.has(id)) id = "m" + nextId++;
    return id;
  }

  function walk(rows, depth) {
    if (!Array.isArray(rows) || depth >= MAX_DEPTH) return [];
    const out = [];
    rows.forEach((row) => {
      if (!row || typeof row !== "object" || count >= MAX_ITEMS) return;
      const type = MENU_TYPES.has(row.type) ? row.type : null;
      if (!type) return;
      let ref = String(row.ref || "").trim().slice(0, 64);
      if (!ref) return;
      if (type === "page" && !PAGE_BY_REF.has(ref)) return;
      if (type === "category") {
        if (!OBJECT_ID_RE.test(ref) && !(allowed && allowed.has(ref))) return;
        if (allowed && !allowed.has(ref)) return;
      }
      if (type === "publisher") {
        if (!OBJECT_ID_RE.test(ref)) return;
        if (allowedPublishers && !allowedPublishers.has(ref)) return;
      }
      if (type === "cms") {
        ref = ref.toLowerCase();
        if (!SLUG_RE.test(ref)) return;
        if (allowedPages && !allowedPages.has(ref)) return;
      }
      const refKey = type + ":" + ref;
      if (seenRefs.has(refKey)) return;
      seenRefs.add(refKey);
      count += 1;

      let id = String(row.id || "").trim();
      if (!ID_RE.test(id) || seenIds.has(id)) id = nextGeneratedId();
      seenIds.add(id);

      out.push({ id, type, ref, children: walk(row.children, depth + 1) });
    });
    return out;
  }

  return walk(parseMenu(value), 0);
}

// Display tree: page/category/publisher names, links and Bengali/English labels.
function decorateMenu(nodes, options = {}) {
  const categories = options.categories || [];
  const byId = new Map(categories.map((row) => [String(row._id || row.id), row]));
  const publishers = options.publishers || [];
  const publisherById = new Map(publishers.map((row) => [String(row._id || row.id), row]));
  // CMS pages are looked up by slug, so a rename or trash drops the item
  const pages = options.pages || [];
  const pageBySlug = new Map(
    pages.map((row) => [String(row.slug || "").toLowerCase(), row])
  );
  const bengali = options.language === "bn";
  const booksActive = options.booksActive !== false;

  function walk(rows) {
    const out = [];
    (Array.isArray(rows) ? rows : []).forEach((row) => {
      let label = "";
      let path = "";
      if (row.type === "page") {
        const page = PAGE_BY_REF.get(row.ref);
        if (!page) return;
        // the publishers index 404s while the book module is off
        if (page.ref === "publishers" && !booksActive) return;
        label = bengali ? page.bn : page.label;
        path = page.path;
      } else if (row.type === "cms") {
        const page = pageBySlug.get(String(row.ref || "").toLowerCase());
        // no row = trashed, unpublished, or the pages module is off
        if (!page) return;
        label = String(page.title || "").trim() || "Untitled";
        path = "/page/" + encodeURIComponent(page.slug || row.ref);
      } else if (row.type === "category") {
        const category = byId.get(String(row.ref));
        if (!category) return;
        label = String(category.name || "").trim() || "Untitled";
        path = "/shop?category=" + encodeURIComponent(category.slug || String(category._id || row.ref));
      } else if (row.type === "publisher") {
        const publisher = publisherById.get(String(row.ref));
        if (!publisher) return;
        label = String(publisher.name || publisher.nameBn || "").trim() || "Untitled";
        path = "/publisher/" + encodeURIComponent(publisher.slug || String(publisher._id || row.ref));
      } else {
        return;
      }
      out.push({
        id: row.id,
        type: row.type,
        ref: row.ref,
        label,
        path,
        children: walk(row.children),
      });
    });
    return out;
  }

  return walk(nodes);
}

function buildMenu(value, options = {}) {
  return decorateMenu(normalizeMenu(value, options), options);
}

module.exports = {
  PAGES,
  MAX_DEPTH,
  MAX_ITEMS,
  parseMenu,
  normalizeMenu,
  decorateMenu,
  buildMenu,
};