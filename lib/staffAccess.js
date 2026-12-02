/* ==========================================================================
   Staff access — three fixed presets mapped onto the package modules.
   Levels: "write" (read + mutate), "read" (mutating calls are refused),
   "none" (the module is invisible and every call 403s).
   The owner (Store.owner) and the platform superadmin are outside this table:
   they always hold "write".
   ========================================================================== */
const { FEATURES, featuresForStore } = require("./features");
const Staff = require("../models/Staff");
const User = require("../models/User");

// Pseudo-module for the "Staff & admin" screen — never a plan feature key.
const STAFF_MODULE = "staff";

const OWNER_ONLY = [
  "settings",
  "customDomain",
  "whiteLabelAdmin",
  "apiAccess",
  "prioritySupport",
];

const ROLE_POLICY = {
  manager: {
    bn: "ম্যানেজার",
    en: "Manager",
    desc: "দোকান চলার সব কাজ দেখা ও সম্পাদনা, স্টাফও তৈরি করতে পারবে (ম্যানেজার বাদে)",
    default: "write",
    levels: OWNER_ONLY.reduce((out, key) => ({ ...out, [key]: "none" }), { [STAFF_MODULE]: "write" }),
  },
  editor: {
    bn: "এডিটর",
    en: "Editor",
    desc: "পণ্য, অর্ডার, ক্যাটাগরি, ক্যাম্পেইন — লেখা-পড়া; আয়-ব্যয় ও সেটিংস বন্ধ",
    default: "none",
    levels: {
      products: "write",
      categories: "write",
      brands: "write",
      pages: "write",
      orders: "write",
      wholesale: "write",
      partialPayment: "write",
      flashSales: "write",
      coupons: "write",
      productBuilder: "write",
      lensSelector: "write",
      books: "write",
      customers: "read",
      inventory: "read",
      reports: "read",
      analytics: "read",
      supplierPortal: "read",
      installments: "read",
      serverSideTracking: "read",
      googleDriveSync: "read",
      [STAFF_MODULE]: "none",
    },
  },
  viewer: {
    bn: "ভিউয়ার",
    en: "Viewer",
    desc: "শুধু দেখা — কিছুই বদলাতে পারবে না",
    default: "none",
    levels: {
      products: "read",
      categories: "read",
      brands: "read",
      pages: "read",
      orders: "read",
      customers: "read",
      inventory: "read",
      reports: "read",
      accounts: "read",
      analytics: "read",
      books: "read",
      wholesale: "read",
      partialPayment: "read",
      installments: "read",
      flashSales: "read",
      coupons: "read",
      supplierPortal: "read",
      [STAFF_MODULE]: "none",
    },
  },
};

// Unknown or missing role must not inherit anything.
const FAIL_CLOSED = { default: "none", levels: {} };

const ROLE_KEYS = Object.keys(ROLE_POLICY);

function isStaffRole(role) {
  return ROLE_KEYS.includes(String(role || ""));
}

function roleList() {
  return ROLE_KEYS.map((key) => {
    const policy = ROLE_POLICY[key];
    return { key, bn: policy.bn, en: policy.en, desc: policy.desc, modules: modulesFor(key) };
  });
}

function levelFor(role, key) {
  const policy = ROLE_POLICY[String(role || "")] || FAIL_CLOSED;
  const level = (policy.levels || {})[key];
  return level || policy.default;
}

function modulesFor(role) {
  const out = {};
  FEATURES.forEach((def) => {
    out[def.key] = levelFor(role, def.key);
  });
  out[STAFF_MODULE] = levelFor(role, STAFF_MODULE);
  return out;
}

const RANK = { none: 0, read: 1, write: 2 };

function allows(level, wanted) {
  return RANK[level || "none"] >= RANK[wanted === "read" ? "read" : "write"];
}

/* ------------------------------------------------------------------ *
 * Actor — who is calling, and what may they touch in this store.
 * ------------------------------------------------------------------ */
function ownerLevels() {
  const out = {};
  FEATURES.forEach((def) => {
    out[def.key] = "write";
  });
  out[STAFF_MODULE] = "write";
  return out;
}

// req.user is the JWT payload; staff rows are re-read so deactivate/delete
// takes effect on the very next request instead of at token expiry.
async function actorOf(req, payloadOverride) {
  const payload = payloadOverride || (req && req.user);
  if (!payload || !payload.id) return null;

  if (payload.role === "superadmin") {
    const user = await User.findById(payload.id).select("name email role").lean();
    if (!user || user.role !== "superadmin") return null;
    return { kind: "superadmin", id: String(user._id), name: user.name, email: user.email || "", role: user.role, levels: ownerLevels(), staffRow: null };
  }

  if (payload.stf) {
    const staff = await Staff.findById(payload.id)
      .select("store name email role isActive mustChangePassword")
      .lean();
    if (!staff || staff.isActive === false) return null;
    if (req.store && req.store._id && String(req.store._id) !== String(staff.store)) return null;
    return {
      kind: "staff",
      id: String(staff._id),
      staffId: String(staff._id),
      storeId: String(staff.store),
      name: staff.name,
      email: staff.email,
      role: staff.role,
      levels: modulesFor(staff.role),
      mustChangePassword: staff.mustChangePassword === true,
      staffRow: staff,
    };
  }

  // store owner: ownership of the row is the authority, not User.role
  const user = await User.findById(payload.id).select("name email role").lean();
  if (!user) return null;
  const owned = Boolean(req.store && req.store.owner && String(req.store.owner) === String(user._id));
  if (!owned) return null;
  return { kind: "owner", id: String(user._id), name: user.name, email: user.email || "", role: user.role, levels: ownerLevels(), staffRow: null };
}

function can(actor, key, level = "write") {
  if (!actor) return false;
  return allows((actor.levels || {})[key], level);
}

// Only the owner and managers touch staff accounts; a manager may not
// create or edit a manager — that keeps ownership out of staff hands.
function managesStaff(actor) {
  return Boolean(actor && (actor.kind === "owner" || actor.kind === "superadmin" || (actor.kind === "staff" && actor.role === "manager")));
}

function createsManagers(actor) {
  return Boolean(actor && (actor.kind === "owner" || actor.kind === "superadmin"));
}

/* Sidebar probes must answer with booleans, never a 403 — a denied member
 * would otherwise be logged out by the dashboard's 401/403 handling. */
async function accessProbe(req, key, knownActor) {
  const denied = { canView: false, canExport: false, canEdit: false };
  const actor = knownActor === undefined ? await actorOf(req) : knownActor;
  if (!actor) return denied;
  const access = await featuresForStore(req.store);
  if (actor.kind !== "superadmin" && !access.features[key]) return denied;
  const view = can(actor, key, "read");
  return { canView: view, canExport: view, canEdit: can(actor, key, "write") };
}

module.exports = {
  STAFF_MODULE,
  OWNER_ONLY,
  ROLE_KEYS,
  isStaffRole,
  roleList,
  levelFor,
  modulesFor,
  ownerLevels,
  allows,
  actorOf,
  can,
  accessProbe,
  managesStaff,
  createsManagers,
};
