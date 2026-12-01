const mongoose = require("mongoose");

// OAuth connect er temporary state — storeId + user er sathe bound,
// 15 minute por TTL diye nijei muche jay, callback e ekbar use hoi.
const stateSchema = new mongoose.Schema(
  {
    state: { type: String, required: true, unique: true },
    nonce: { type: String, required: true },
    storeId: { type: mongoose.Schema.Types.ObjectId, ref: "Store", required: true },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    returnTo: { type: String, default: "" },
    usedAt: { type: Date, default: null },
    createdAt: { type: Date, default: Date.now, expires: 900 },
  },
  { timestamps: false }
);

module.exports = mongoose.model("GoogleOAuthState", stateSchema);
