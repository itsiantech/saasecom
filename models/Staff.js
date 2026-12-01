const mongoose = require("mongoose");

/* Staff = a real login account for one store. The owner (Store.owner → User)
 * creates them, and each one signs in on the shop's own address.
 * `password` is select:false so no list/get route can leak the hash. */
const staffSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    email: { type: String, required: true, lowercase: true, trim: true },
    password: { type: String, default: null, select: false },
    // same brute-force lockout the User accounts get
    failedLoginAttempts: { type: Number, default: 0, min: 0 },
    lockedUntil: { type: Date, default: null },
    role: { type: String, enum: ["manager", "editor", "viewer"], default: "viewer" },
    // reserved for a future custom-role UI; the 3 presets decide access today
    permissions: [{ type: String }],
    isActive: { type: Boolean, default: true },
    // owner hands out a temporary password; first login forces a new one
    mustChangePassword: { type: Boolean, default: true },
    lastLoginAt: { type: Date, default: null },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true }
);

// Same person may be staff on two stores, but never twice on one.
staffSchema.index({ store: 1, email: 1 }, { unique: true });

staffSchema.plugin(require("../lib/tenantPlugin"));
staffSchema.plugin(require("../lib/planLimitPlugin"));

module.exports = mongoose.model("Staff", staffSchema);
