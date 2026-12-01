const mongoose = require("mongoose");

// Kon order sheet er kon row e ache — eta chara status change e
// kon row update korbo seta jana jabe na. Row delete/reorder hole
// engine ekhane mapping repair kore.
const recordSchema = new mongoose.Schema(
  {
    store: { type: mongoose.Schema.Types.ObjectId, ref: "Store", required: true },
    sheetId: { type: String, required: true },
    orderId: { type: mongoose.Schema.Types.ObjectId, ref: "Order", required: true },
    // 1-based sheet row (row 2 = prothom data row)
    rowIndex: { type: Number, required: true },
    lastSyncedVersion: { type: String, default: "" },
  },
  { timestamps: true }
);

recordSchema.index({ sheetId: 1, orderId: 1 }, { unique: true });
recordSchema.index({ store: 1, orderId: 1 });

module.exports = mongoose.model("GoogleSheetSyncRecord", recordSchema);
