const mongoose = require("mongoose");

// Prati order-event er jonno ekta record — idempotency er mool. Ekই
// {store, orderId, kind, version} kokhono duibar queue hobe na.
const eventSchema = new mongoose.Schema(
  {
    store: { type: mongoose.Schema.Types.ObjectId, ref: "Store", required: true },
    orderId: { type: mongoose.Schema.Types.ObjectId, ref: "Order", required: true },
    kind: {
      type: String,
      enum: ["newOrder", "statusChange", "payment", "courier", "retry"],
      required: true,
    },
    // order er current state theke — same state er duplicate event filter hoy
    version: { type: String, required: true },
    status: {
      type: String,
      enum: ["pending", "processing", "done", "failed"],
      default: "pending",
    },
    attempts: { type: Number, default: 0 },
    lastError: { type: String, default: "" },
  },
  { timestamps: true }
);

eventSchema.index({ store: 1, orderId: 1, kind: 1, version: 1 }, { unique: true });
eventSchema.index({ store: 1, status: 1, createdAt: -1 });

module.exports = mongoose.model("GoogleSheetSyncEvent", eventSchema);
