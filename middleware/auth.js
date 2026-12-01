const jwt = require("jsonwebtoken");
const User = require("../models/User");
const { tenantTokenOf, csrfOk } = require("../lib/tenantAdmin");
const { resolveHostStore } = require("../lib/hostStore");
const staffAccess = require("../lib/staffAccess");
const staffModules = require("../lib/staffModules");

/* A staff account that has not replaced its owner-issued temporary password
 * may only reach these paths — everything else in the store waits. */
const PASSWORD_CHANGE_OK = [
  "/api/auth/me",
  "/api/auth/logout",
  "/api/auth/refresh",
  "/api/auth/change-password",
  "/api/auth/profile",
];

function passwordGateOpen(req) {
  const path = String(req.originalUrl || req.url || "").split("?")[0];
  return PASSWORD_CHANGE_OK.some((p) => path === p || path.startsWith(p + "/"));
}

/* Staff tokens are re-read on every request so deactivating or deleting a
 * member takes effect at once, and so a token minted for one shop host can
 * never be replayed against another store. */
async function staffSessionOk(req, payload) {
  const storeId = (req.store && req.store._id) || null;
  if (!storeId || String(storeId) !== String(payload.stf)) {
    return { ok: false, message: "Login kora lagbe" };
  }
  const actor = await staffAccess.actorOf(req, payload);
  if (!actor || actor.kind !== "staff") return { ok: false, message: "Login kora lagbe" };
  if (actor.mustChangePassword && !passwordGateOpen(req)) {
    return {
      ok: false,
      code: "password_change_required",
      message: "প্রথমে নিজের পাসওয়ার্ড নতুন করে সেট করুন",
    };
  }
  return { ok: true, actor };
}

async function auth(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  // panel scripts always send the header, even with an empty localStorage —
  // "Bearer null" must fall through to the cookie session, not 401 on its own
  if (token && token !== "null" && token !== "undefined") {
    try {
      const payload = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ["HS256"] });
      if (payload.stf) {
        const staff = await staffSessionOk(req, payload);
        if (!staff.ok) {
          return res
            .status(staff.code ? 403 : 401)
            .json({ message: staff.message || "Login kora lagbe", code: staff.code });
        }
        req.user = payload;
        req.actor = staff.actor;
        req.sessionSource = "bearer";
        return next();
      }
      req.user = payload;
      req.sessionSource = "bearer";
      return next();
    } catch (err) {
      return res.status(401).json({ message: "Session expire hoyeche, abar login korun" });
    }
  }

  // white-label tenant session: host-only cookie minted by /api/auth/tenant-login.
  // Only tokens carrying `tnt` are accepted here — platform/customer logins
  // keep using the bearer header exactly as before.
  const tenant = tenantTokenOf(req);
  if (!tenant) return res.status(401).json({ message: "Login kora lagbe" });

  // routes that skip tenant resolution still need the host to prove the
  // cookie's store is live (a removed domain must not keep API access)
  const scope = req.store || req.publicStore || (await resolveHostStore(req).catch(() => null));
  if (!scope || String(scope._id) !== String(tenant.tnt)) {
    return res.status(401).json({ message: "Login kora lagbe" });
  }
  if (!csrfOk(req)) {
    return res.status(403).json({ code: "csrf_failed", message: "নিরাপত্তা টোকেন মেলেনি — পেজ রিফ্রেশ করে আবার চেষ্টা করুন" });
  }
  if (tenant.stf) {
    const staff = await staffSessionOk(req, tenant);
    if (!staff.ok) {
      return res
        .status(staff.code ? 403 : 401)
        .json({ message: staff.message || "Login kora lagbe", code: staff.code });
    }
    req.user = tenant;
    req.actor = staff.actor;
    req.sessionSource = "cookie";
    return next();
  }
  req.user = tenant;
  req.sessionSource = "cookie";
  next();
}

// cart-routes e: token thakle user dhoro, na thakle guest hisebe choluk
function optionalAuth(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  if (token) {
    try {
      const payload = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ["HS256"] });
      // a staff session is not a shopper — carts stay keyed to real customer accounts
      if (!payload.stf) req.user = payload;
    } catch {
      /* invalid token → guest cart hisebe cholbe */
    }
  }
  next();
}

async function requireAdmin(req, res, next) {
  // auth already resolved a staff session
  const actor = req.actor || (await staffAccess.actorOf(req));
  if (!actor) return res.status(403).json({ message: "Admin access lagbe" });
  req.actor = actor;
  if (actor.kind !== "staff") return next();

  // A staff preset only reaches paths listed in lib/staffModules.js, and only
  // at the level its role allows. Unmapped paths stay owner-only.
  if (staffModules.isShellRead(req)) return next();
  const key = staffModules.moduleFor(req);
  if (!key) {
    return res.status(403).json({
      code: "staff_unmapped",
      message: "এই অংশটি শুধু দোকানের মালিক ব্যবহার করতে পারবেন",
    });
  }
  const level = staffModules.wantedLevel(req);
  if (staffAccess.can(actor, key, level)) return next();
  return res.status(403).json({
    code: "permission_denied",
    module: key,
    message:
      level === "write"
        ? "এই অংশে লেখার অনুমতি আপনার রোলে নেই (" + actor.role + ")"
        : "এই অংশ দেখার অনুমতি আপনার রোলে নেই (" + actor.role + ")",
  });
}

// sudhu platform er malik (super admin)
async function requireSuperAdmin(req, res, next) {
  const user = await User.findById(req.user.id).select("role");
  if (!user || user.role !== "superadmin") {
    return res.status(403).json({ message: "Super admin access lagbe" });
  }
  next();
}

module.exports = { auth, optionalAuth, requireAdmin, requireSuperAdmin, staffAccess };
