const mongoose = require("mongoose");

// Store-scoped CMS page. Same status/trash shape as Brand so the list tabs,
// bulk bar and restore/permanent paths behave identically across the panel.
const pageSchema = new mongoose.Schema(
  {
    title: { type: String, default: "", trim: true }, // NOT mandatory — UI shows "শিরোনামহীন"
    slug: { type: String, default: "", trim: true, lowercase: true },
    description: { type: String, default: "", trim: true, maxlength: 500 },
    image: { type: String, default: "" }, // "/uploads/xxxx.png" featured image
    body: { type: String, default: "" }, // rich HTML, sanitized on every write
    status: { type: String, enum: ["draft", "published", "trashed"], default: "draft" },
    deletedAt: { type: Date, default: null },
    previousStatus: { type: String, enum: ["draft", "published", null], default: null },
    metaTitle: { type: String, default: "", trim: true, maxlength: 120 },
    metaDescription: { type: String, default: "", trim: true, maxlength: 300 },
    noIndex: { type: Boolean, default: false },
  },
  { timestamps: true }
);

pageSchema.plugin(require("../lib/tenantPlugin"));

pageSchema.index({ store: 1, slug: 1 });
pageSchema.index({ store: 1, status: 1 });
pageSchema.index({ store: 1, createdAt: -1 });

module.exports = mongoose.model("Page", pageSchema);
