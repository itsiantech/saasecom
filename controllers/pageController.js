const mongoose = require("mongoose");
const Page = require("../models/Page");
const { getStoreId } = require("../lib/tenantContext");
const { escapeRegex, slugify, uniqueSlug, removeImageFile } = require("../lib/categoryHelpers");
const { sanitizeRichText } = require("../lib/richText");

// The page body is written in TinyMCE, so alignment (inline styles) and video
// embeds have to survive — both are re-validated, never passed through raw.
const BODY_OPTS = { allowStyle: true, allowEmbed: true };

function storeIdOf(req) {
  if (req.store && req.store._id) return req.store._id;
  return getStoreId();
}

function textOf(value, max) {
  return String(value == null ? "" : value).trim().slice(0, max);
}

async function loadOr404(storeId, id) {
  if (!mongoose.isValidObjectId(id)) return null;
  return Page.findOne({ _id: id, store: storeId });
}

/* ------------------------------------------------------------------ *
 * GET /api/pages?status=&search=
 * ------------------------------------------------------------------ */
async function list(req, res) {
  const storeId = storeIdOf(req);
  if (!storeId) return res.status(400).json({ message: "Store pawa jayni" });

  const { status, search } = req.query;
  const filter = { store: storeId };
  if (status && ["draft", "published", "trashed"].includes(status)) filter.status = status;
  if (search) {
    const rx = new RegExp(escapeRegex(search), "i");
    filter.$or = [{ title: rx }, { slug: rx }];
  }

  // Body is huge and the list never shows it — keep the payload small.
  const pages = await Page.find(filter).sort({ createdAt: -1 }).select("-body").lean();

  const countsAgg = await Page.aggregate([
    { $match: { store: storeId } },
    { $group: { _id: "$status", count: { $sum: 1 } } },
  ]);
  const counts = { all: 0, draft: 0, published: 0, trashed: 0 };
  countsAgg.forEach((c) => {
    counts[c._id] = c.count;
    counts.all += c.count;
  });

  res.json({ pages, counts });
}

/* ------------------------------------------------------------------ *
 * GET /api/pages/:id
 * ------------------------------------------------------------------ */
async function getOne(req, res) {
  const storeId = storeIdOf(req);
  const page = await Page.findOne({ _id: req.params.id, store: storeId }).lean();
  if (!page) return res.status(404).json({ message: "Page pawa jayni" });
  res.json({ page });
}

/* ------------------------------------------------------------------ *
 * POST /api/pages
 * ------------------------------------------------------------------ */
async function create(req, res) {
  const storeId = storeIdOf(req);
  if (!storeId) return res.status(400).json({ message: "Store pawa jayni" });

  const body = req.body || {};
  const title = textOf(body.title, 200);
  const status = body.status === "published" ? "published" : "draft";
  const slug = await uniqueSlug(Page, slugify(body.slug || title), storeId, null, "page");

  const page = await Page.create({
    store: storeId,
    title,
    slug,
    description: textOf(body.description, 500),
    image: req.file ? "/uploads/" + req.file.filename : "",
    body: sanitizeRichText(body.body, BODY_OPTS),
    status,
    metaTitle: textOf(body.metaTitle, 120),
    metaDescription: textOf(body.metaDescription, 300),
    noIndex: body.noIndex === "true" || body.noIndex === true,
  });

  res.status(201).json({ page });
}

/* ------------------------------------------------------------------ *
 * PUT /api/pages/:id
 * ------------------------------------------------------------------ */
async function update(req, res) {
  const storeId = storeIdOf(req);
  const page = await loadOr404(storeId, req.params.id);
  if (!page) return res.status(404).json({ message: "Page pawa jayni" });

  const body = req.body || {};

  if (body.title !== undefined) page.title = textOf(body.title, 200);
  if (body.description !== undefined) page.description = textOf(body.description, 500);
  if (body.body !== undefined) page.body = sanitizeRichText(body.body, BODY_OPTS);
  if (body.metaTitle !== undefined) page.metaTitle = textOf(body.metaTitle, 120);
  if (body.metaDescription !== undefined) page.metaDescription = textOf(body.metaDescription, 300);
  if (body.noIndex !== undefined) page.noIndex = body.noIndex === "true" || body.noIndex === true;

  if (body.slug !== undefined) {
    page.slug = await uniqueSlug(Page, slugify(body.slug) || slugify(page.title), storeId, page._id, "page");
  }

  if (body.status === "published" || body.status === "draft" || body.status === "trashed") {
    if (body.status === "trashed") {
      if (page.status !== "trashed") page.previousStatus = page.status;
      page.deletedAt = new Date();
    } else {
      page.deletedAt = null;
      page.previousStatus = null;
    }
    page.status = body.status;
  }

  if (req.file) {
    removeImageFile(page.image);
    page.image = "/uploads/" + req.file.filename;
  } else if (body.imageRemove === "true") {
    removeImageFile(page.image);
    page.image = "";
  }

  await page.save();
  res.json({ page });
}

/* ------------------------------------------------------------------ *
 * POST /api/pages/bulk   { action, ids }
 * ------------------------------------------------------------------ */
async function bulk(req, res) {
  const storeId = storeIdOf(req);
  const { action, ids } = req.body || {};
  const listIds = (Array.isArray(ids) ? ids : []).filter((id) => mongoose.isValidObjectId(id));
  if (!listIds.length) return res.status(400).json({ message: "Kono valid id nei" });

  const scoped = { store: storeId, _id: { $in: listIds } };

  switch (action) {
    case "trash": {
      const docs = await Page.find({ ...scoped, status: { $ne: "trashed" } }).select("_id status").lean();
      const now = new Date();
      await Page.bulkWrite(
        docs.map((d) => ({
          updateOne: {
            filter: { _id: d._id, store: storeId },
            update: { $set: { status: "trashed", deletedAt: now, previousStatus: d.status } },
          },
        }))
      );
      return res.json({ ok: true, affected: docs.length });
    }
    case "restore": {
      const docs = await Page.find({ ...scoped, status: "trashed" }).select("_id previousStatus").lean();
      await Page.bulkWrite(
        docs.map((d) => ({
          updateOne: {
            filter: { _id: d._id, store: storeId },
            update: {
              $set: {
                status: d.previousStatus === "published" ? "published" : "draft",
                previousStatus: null,
                deletedAt: null,
              },
            },
          },
        }))
      );
      return res.json({ ok: true, affected: docs.length });
    }
    case "publish":
    case "draft": {
      const target = action === "publish" ? "published" : "draft";
      const r = await Page.updateMany(
        { ...scoped, status: { $ne: "trashed" } },
        { $set: { status: target, previousStatus: null, deletedAt: null } }
      );
      return res.json({ ok: true, affected: r.modifiedCount });
    }
    case "permanent": {
      const docs = await Page.find(scoped).select("_id image").lean();
      docs.forEach((d) => removeImageFile(d.image));
      await Page.deleteMany(scoped);
      return res.json({ ok: true, affected: docs.length });
    }
    default:
      return res.status(400).json({ message: "Valid action lagbe (trash|restore|publish|draft|permanent)" });
  }
}

/* ------------------------------------------------------------------ *
 * DELETE /api/pages/:id · PATCH /api/pages/:id/restore · DELETE /api/pages/:id/permanent
 * ------------------------------------------------------------------ */
async function softDelete(req, res) {
  const storeId = storeIdOf(req);
  const page = await loadOr404(storeId, req.params.id);
  if (!page) return res.status(404).json({ message: "Page pawa jayni" });
  if (page.status !== "trashed") page.previousStatus = page.status;
  page.status = "trashed";
  page.deletedAt = new Date();
  await page.save();
  res.json({ ok: true });
}

async function restore(req, res) {
  const storeId = storeIdOf(req);
  const page = await loadOr404(storeId, req.params.id);
  if (!page) return res.status(404).json({ message: "Page pawa jayni" });
  page.status = page.previousStatus === "published" ? "published" : "draft";
  page.previousStatus = null;
  page.deletedAt = null;
  await page.save();
  res.json({ page });
}

async function permanentDelete(req, res) {
  const storeId = storeIdOf(req);
  const page = await loadOr404(storeId, req.params.id);
  if (!page) return res.status(404).json({ message: "Page pawa jayni" });
  removeImageFile(page.image);
  await Page.deleteOne({ _id: page._id, store: storeId });
  res.json({ ok: true });
}

/* ------------------------------------------------------------------ *
 * POST /api/pages/upload — the editor's image/video pickers post here.
 * Same file rules as the cover image; only the URL comes back.
 * ------------------------------------------------------------------ */
async function upload(req, res) {
  if (!req.file) return res.status(400).json({ message: "Image file lagbe" });
  res.json({ location: "/uploads/" + req.file.filename });
}

module.exports = { list, getOne, create, update, bulk, softDelete, restore, permanentDelete, upload };
