const mongoose = require("mongoose");

// Per-store sync log — UI te success/failure reason, last sync time
// ar failed count er piche ei records thake.
const logSchema = new mongoose.Schema(
  {
    store: { type: mongoose.Schema.Types.ObjectId, ref: "Store", required: true },
    sheetId: { type: String, default: "" },
    orderId: { type: mongoose.Schema.Types.ObjectId, ref: "Order", default: null },
    kind: { type: String, default: "" },
    action: { type: String, default: "" },
    success: { type: Boolean, default: true },
    message: { type: String, default: "" },
  },
  { timestamps: true }
);

logSchema.index({ store: 1, createdAt: -1 });

module.exports = mongoose.model("GoogleSyncLog", logSchema);
