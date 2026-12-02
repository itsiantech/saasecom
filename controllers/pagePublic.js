const Page = require("../models/Page");
const { featuresForStore } = require("../lib/features");
const { sanitizeRichText } = require("../lib/richText");

const BODY_OPTS = { allowStyle: true, allowEmbed: true };

/* ------------------------------------------------------------------ *
 * Public read side of the Pages module.
 * Mounted inside /api/public (middleware/publicStore, NOT middleware/
 * tenant), so the store comes only from req.publicStore — host resolved,
 * never from the shopper's login. Drafts and trashed pages never appear.
 * ------------------------------------------------------------------ */

// off means 404, exactly like the storefront never shipped the module.
async function pageGate(req, res, next) {
  try {
    const access = await featuresForStore(req.publicStore);
    if (!access.features.pages) {
      return res.status(404).json({ message: "Pawa jayni" });
    }
    next();
  } catch (err) {
    next(err);
  }
}

async function listPublished(req, res) {
  try {
    const store = req.publicStore;
    res.set("Cache-Control", "no-store");
    const pages = await Page.find({ store: store._id, status: "published" })
      .sort({ createdAt: -1 })
      // noIndex travels with the row so the storefront sitemap can skip it
      .select("title slug description image updatedAt noIndex")
      .lean();
    res.json({ pages });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
}

async function getPage(req, res) {
  try {
    const store = req.publicStore;
    const slug = String(req.params.slug || "").trim().toLowerCase().slice(0, 200);
    if (!slug) return res.status(404).json({ message: "Pawa jayni" });

    const page = await Page.findOne({ store: store._id, slug, status: "published" }).lean();
    if (!page) return res.status(404).json({ message: "Pawa jayni" });

    res.set("Cache-Control", "no-store");
    // stored body is already sanitized; re-run it so a value written before
    // the allow-list existed can never reach the browser unfiltered.
    res.json({ page: { ...page, body: sanitizeRichText(page.body, BODY_OPTS) } });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
}

module.exports = { pageGate, listPublished, getPage };
