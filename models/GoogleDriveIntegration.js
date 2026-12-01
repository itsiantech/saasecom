const mongoose = require("mongoose");
const { GOOGLE_DRIVE_SCHEMA_VERSION } = require("../lib/googleDriveColumns");

// Prati dokaner Google Drive/Sheets integration. tokensEnc secretBox diye
// encrypt kora OAuth token — select:false + toJSON delete: kono API te
// kokhono ber hobe na.
const integrationSchema = new mongoose.Schema(
  {
    store: { type: mongoose.Schema.Types.ObjectId, ref: "Store", required: true, unique: true },
    email: { type: String, default: "" },
    tokensEnc: { type: String, default: "", select: false },
    sheetId: { type: String, default: "" },
    sheetUrl: { type: String, default: "" },
    ordersSheetGid: { type: Number, default: 0 },
    logSheetGid: { type: Number, default: 0 },
    schemaVersion: { type: Number, default: GOOGLE_DRIVE_SCHEMA_VERSION },
    status: {
      type: String,
      enum: ["active", "needs_reconnect", "needs_attention"],
      default: "active",
    },
    // needs_attention er karon — UI te dekha jay (kon header missing etc.)
    attentionMessage: { type: String, default: "" },
    lastSyncAt: { type: Date, default: null },
    failCount: { type: Number, default: 0 },
    syncEvents: {
      newOrder: { type: Boolean, default: true },
      statusChange: { type: Boolean, default: true },
      payment: { type: Boolean, default: true },
      courier: { type: Boolean, default: true },
    },
    phoneMasking: { type: Boolean, default: false },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true }
);

integrationSchema.set("toJSON", {
  transform: (_doc, ret) => {
    delete ret.tokensEnc;
    return ret;
  },
});

module.exports = mongoose.model("GoogleDriveIntegration", integrationSchema);
