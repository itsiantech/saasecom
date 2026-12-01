const express = require("express");
const router = express.Router();
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { OAuth2Client } = require("google-auth-library");
const User = require("../models/User");
const Staff = require("../models/Staff");
const Store = require("../models/Store");
const { auth } = require("../middleware/auth");
const staffAccess = require("../lib/staffAccess");
const { writeAudit } = require("../lib/audit");
const { getStoreId } = require("../lib/tenantContext");
const { hostKind } = require("../lib/hostKind");
const { requestOtp, verifyOtp } = require("../lib/otp");
const { rateLimit } = require("../lib/rateLimit");
const { passwordIssue } = require("../lib/passwordPolicy");
const { featuresForStore } = require("../lib/features");
const { tenantStoreFor, issueTenantSession, clearTenantSession } = require("../lib/tenantAdmin");

const MAX_FAILED_LOGINS = 5;
const LOCK_MS = 15 * 60 * 1000;
// Expired tokens can still be swapped for a fresh 7-day one for this long
const REFRESH_GRACE_MS = 30 * 24 * 60 * 60 * 1000;

const identifierOf = (req) => {
  const body = req.body || {};
  return body.identifier || body.email || body.phone || "";
};

const ipBurstLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 80,
  keyPrefix: "auth-ip",
});

const loginLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  keyPrefix: "auth-login",
  keyOf: identifierOf,
});

// white-label login: host + identifier, so one store's lockout never
// follows the owner to another domain
const tenantLoginLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  keyPrefix: "auth-tenant-login",
  keyOf: (req) => String(req.hostname || "") + "|" + identifierOf(req),
});

const registerLimit = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 10,
  keyPrefix: "auth-register",
});

const otpLimit = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 5,
  keyPrefix: "auth-otp",
  keyOf: (req) => (req.body || {}).phone || "",
});

function signToken(user) {
  return jwt.sign({ id: user._id, role: user.role }, process.env.JWT_SECRET, {
    expiresIn: "7d",
  });
}

const PHONE_RE = /^01[3-9]\d{8}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function normalizePhone(value) {
  let s = String(value || "").replace(/[^\d+]/g, "");
  if (s.startsWith("+880")) s = "0" + s.slice(4);
  return s;
}

function publicUser(user) {
  return {
    id: user._id,
    name: user.name,
    email: user.email || "",
    phone: user.phone || "",
    role: user.role,
  };
}

function signStaffToken(staff, storeId) {
  return jwt.sign(
    { id: staff._id, role: staff.role, stf: String(storeId) },
    process.env.JWT_SECRET,
    { expiresIn: "7d" }
  );
}

function publicStaff(staff) {
  return {
    id: staff._id,
    name: staff.name,
    email: staff.email || "",
    phone: "",
    role: staff.role,
    type: "staff",
    mustChangePassword: staff.mustChangePassword === true,
    modules: staffAccess.modulesFor(staff.role),
  };
}

/* Staff sign-in: email + password, scoped to ONE store. Mirrors the User
 * lockout so a guessed password cannot be brute-forced past the rate limit. */
async function staffCredentials(storeId, body) {
  const identifier = String(body.identifier || body.email || "").trim().toLowerCase();
  const password = String(body.password || "");
  if (!identifier.includes("@") || !password) return {};

  const staff = await Staff.findOne({ store: storeId, email: identifier })
    .select("+password")
    .lean();
  if (!staff || !staff.password) return {};

  const now = new Date();
  if (staff.lockedUntil && staff.lockedUntil > now) {
    return { lockedUntil: staff.lockedUntil };
  }
  const clear = async () =>
    Staff.updateOne(
      { _id: staff._id },
      { $set: { failedLoginAttempts: 0, lockedUntil: null } }
    );
  if (staff.lockedUntil) await clear();

  if (await bcrypt.compare(password, staff.password)) {
    if (Number(staff.failedLoginAttempts) > 0) await clear();
    await Staff.updateOne({ _id: staff._id }, { $set: { lastLoginAt: now } });
    return { staff };
  }

  const attempts = Number(staff.failedLoginAttempts || 0) + 1;
  const lock = attempts >= MAX_FAILED_LOGINS ? new Date(now.getTime() + LOCK_MS) : null;
  await Staff.updateOne(
    { _id: staff._id },
    { $set: { failedLoginAttempts: lock ? 0 : attempts, lockedUntil: lock } }
  );
  return {};
}

/* The dashboard needs to know whose screen it is: a platform account, the
 * shop's owner, or a staff member with a role-scoped module map. */
async function mePayload(req) {
  if (req.user && req.user.stf) {
    const staff = await Staff.findById(req.user.id).lean();
    if (!staff || staff.isActive === false) return null;
    return publicStaff(staff);
  }
  const user = await User.findById(req.user.id);
  if (!user) return null;
  const out = { ...publicUser(user), mustChangePassword: false };
  if (user.role === "superadmin") {
    out.type = "superadmin";
    out.modules = staffAccess.ownerLevels();
    return out;
  }
  const owned = Boolean(
    req.store && req.store.owner && String(req.store.owner) === String(user._id)
  );
  out.type = owned ? "owner" : "customer";
  if (owned) out.modules = staffAccess.ownerLevels();
  return out;
}

// api.* is the platform host — only the superadmin account may exist/log in there
async function onPanelHost(req) {
  return (await hostKind(req)) === "panel";
}

// frontend e google button dekhano jabe kina
router.get("/config", (req, res) => {
  res.json({ googleClientId: process.env.GOOGLE_CLIENT_ID || null });
});

// register — email ba phone (jekono ekta), password always required
router.post("/register", registerLimit, async (req, res) => {
  try {
    if (await onPanelHost(req)) {
      return res.status(403).json({ message: "এই ঠিকানায় নতুন অ্যাকাউন্ট খোলা যায় না — নিজের দোকানের সাইটে যান" });
    }
    const name = String(req.body.name || "").trim();
    const email = String(req.body.email || "").trim().toLowerCase() || null;
    const phone = normalizePhone(req.body.phone) || null;
    const password = String(req.body.password || "");

    if (!name || !password) {
      return res.status(400).json({ message: "Name ar password lagbe" });
    }
    const weakPassword = passwordIssue(password);
    if (weakPassword) return res.status(400).json({ message: weakPassword });
    if (!email && !phone) {
      return res.status(400).json({ message: "Email ba phone number er ekta lagbe" });
    }
    if (email && !EMAIL_RE.test(email)) {
      return res.status(400).json({ message: "Email valid na" });
    }
    if (phone && !PHONE_RE.test(phone)) {
      return res.status(400).json({ message: "Phone number valid Bangladesh number hote hobe (01XXXXXXXXX)" });
    }

    const or = [];
    if (email) or.push({ email });
    if (phone) or.push({ phone });
    const exists = await User.findOne({ $or: or });
    if (exists) return res.status(409).json({ message: "Ei email/phone diye age theke account ache" });

    const hash = await bcrypt.hash(password, 10);
    const isFirst = (await User.countDocuments()) === 0;
    const user = await User.create({
      name,
      email: email || undefined,
      phone: phone || undefined,
      password: hash,
      role: isFirst ? "admin" : "customer",
    });
    res.status(201).json({ token: signToken(user), user: publicUser(user) });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

// email ba phone (server nije detect kore) + password check.
// Returns { user } on success, { lockedUntil } while locked, {} on bad credentials.
async function credentialsUser(body) {
  const identifier = String(body.identifier || body.email || body.phone || "").trim();
  const password = String(body.password || "");
  if (!identifier || !password) return {};

  let user = null;
  if (identifier.includes("@")) {
    user = await User.findOne({ email: identifier.toLowerCase() });
  } else {
    const phone = normalizePhone(identifier);
    if (!PHONE_RE.test(phone)) return {};
    user = await User.findOne({ phone });
  }

  if (!user || !user.password) return {};

  const now = new Date();
  if (user.lockedUntil && user.lockedUntil > now) {
    return { lockedUntil: user.lockedUntil };
  }
  if (user.lockedUntil) {
    // lock expired — fresh slate
    await User.updateOne({ _id: user._id }, { $set: { failedLoginAttempts: 0, lockedUntil: null } });
    user.failedLoginAttempts = 0;
    user.lockedUntil = null;
  }

  const ok = await bcrypt.compare(password, user.password);
  if (ok) {
    if (Number(user.failedLoginAttempts) > 0) {
      await User.updateOne({ _id: user._id }, { $set: { failedLoginAttempts: 0, lockedUntil: null } });
    }
    return { user };
  }

  const attempts = Number(user.failedLoginAttempts || 0) + 1;
  const lock = attempts >= MAX_FAILED_LOGINS ? new Date(now.getTime() + LOCK_MS) : null;
  await User.updateOne(
    { _id: user._id },
    { $set: { failedLoginAttempts: lock ? 0 : attempts, lockedUntil: lock } }
  );
  return {};
}

function lockedMessage(until) {
  const minutes = Math.max(1, Math.ceil((new Date(until).getTime() - Date.now()) / 60000));
  return `Onek bar bhul password — ${minutes} minute por abar cheshta korun`;
}

// login — store owner/staff/customer entry (shop subdomain or local dev)
router.post("/login", ipBurstLimit, loginLimit, async (req, res) => {
  try {
    const result = await credentialsUser(req.body || {});
    if (!result.user) {
      if (result.lockedUntil) return res.status(429).json({ message: lockedMessage(result.lockedUntil) });
      // No shopper/owner account matched — this shop's staff may still be valid.
      const storeId = req.store && req.store._id;
      if (storeId && (await hostKind(req)) !== "panel") {
        const staffResult = await staffCredentials(storeId, req.body || {});
        if (staffResult.staff) {
          const staff = staffResult.staff;
          if (staff.isActive === false) {
            return res.status(403).json({ message: "এই স্টাফ অ্যাকাউন্টটি বন্ধ করা আছে" });
          }
          return res.json({
            token: signStaffToken(staff, storeId),
            user: publicStaff(staff),
          });
        }
        if (staffResult.lockedUntil) {
          return res.status(429).json({ message: lockedMessage(staffResult.lockedUntil) });
        }
      }
      return res.status(401).json({ message: "Email/phone ba password vul hoyeche" });
    }
    const user = result.user;
    const kind = await hostKind(req);
    // superadmin has its own entry point and must not use a shop host
    if (kind === "store" && user.role === "superadmin") {
      return res.status(403).json({ message: "সুপার অ্যাডমিন লগইন প্ল্যাটফর্মের ঠিকানা (api) থেকে করুন" });
    }
    // api host is superadmin-only — owners/customers log in on their shop host
    if (kind === "panel" && user.role !== "superadmin") {
      return res.status(403).json({ message: "এই ঠিকানায় শুধু প্ল্যাটফর্ম অ্যাডমিন লগইন করে" });
    }
    res.json({ token: signToken(user), user: publicUser(user) });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// platform login — api/platform host, superadmin account only
router.post("/platform-login", ipBurstLimit, loginLimit, async (req, res) => {
  try {
    if ((await hostKind(req)) === "store") {
      return res.status(403).json({ message: "প্ল্যাটফর্ম লগইন দোকানের ঠিকানায় চলে না" });
    }
    const result = await credentialsUser(req.body || {});
    if (!result.user && result.lockedUntil) {
      return res.status(429).json({ message: lockedMessage(result.lockedUntil) });
    }
    const user = result.user;
    if (!user || user.role !== "superadmin") {
      return res.status(401).json({ message: "শুধু প্ল্যাটফর্ম অ্যাডমিন অ্যাকাউন্ট দিয়ে লগইন করুন" });
    }
    res.json({ token: signToken(user), user: publicUser(user) });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// white-label tenant login — store owner only, resolved strictly from Host.
// Ownership is the real authority (same rule as requireAdmin): a self-serve
// owner who registered after the first account still carries role "customer".
// Every failure is the same generic 401: another store's owner, a customer
// or the superadmin must not learn that the account exists here.
router.post("/tenant-login", ipBurstLimit, tenantLoginLimit, async (req, res) => {
  try {
    const store = await tenantStoreFor(req);
    if (!store) return res.status(404).json({ message: "এই ঠিকানায় কোনো দোকান নেই" });

    const access = await featuresForStore(store);
    if (!access.features.whiteLabelAdmin) {
      return res.status(403).json({ code: "feature_locked", message: "এই সুবিধাটি আপনার প্যাকেজে নেই" });
    }

    const result = await credentialsUser(req.body || {});
    if (!result.user) {
      if (result.lockedUntil) return res.status(429).json({ message: lockedMessage(result.lockedUntil) });
      // Not an owner account — try this store's staff before giving the
      // same generic answer a wrong password gets.
      const staffResult = await staffCredentials(store._id, req.body || {});
      if (!staffResult.staff) {
        if (staffResult.lockedUntil) {
          return res.status(429).json({ message: lockedMessage(staffResult.lockedUntil) });
        }
        return res.status(401).json({ message: "লগইন তথ্য সঠিক নয়" });
      }
      const staff = staffResult.staff;
      if (staff.isActive === false) {
        return res.status(403).json({ message: "এই স্টাফ অ্যাকাউন্টটি বন্ধ করা আছে" });
      }
      issueTenantSession(req, res, staff, store, { staff: true });
      res.set("Cache-Control", "no-store");
      return res.json({
        ok: true,
        user: publicStaff(staff),
        suspended: store.status === "suspended",
      });
    }

    const user = result.user;
    const isOwner =
      user.role !== "superadmin" && store.owner && String(store.owner) === String(user._id);
    if (!isOwner) return res.status(401).json({ message: "লগইন তথ্য সঠিক নয়" });

    issueTenantSession(req, res, user, store);
    res.set("Cache-Control", "no-store");
    res.json({ ok: true, user: publicUser(user), suspended: store.status === "suspended" });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

router.post("/tenant-logout", (req, res) => {
  clearTenantSession(res);
  res.json({ ok: true });
});

// google login — frontend theke ID token ashe, verify kore login/register
router.post("/google", ipBurstLimit, async (req, res) => {
  try {
    if (!process.env.GOOGLE_CLIENT_ID) {
      return res.status(501).json({
        message: "Google login ekhono set up hoyni (GOOGLE_CLIENT_ID missing)",
      });
    }
    const { credential } = req.body;
    if (!credential) return res.status(400).json({ message: "Google credential lagbe" });

    const client = new OAuth2Client(process.env.GOOGLE_CLIENT_ID);
    const ticket = await client.verifyIdToken({
      idToken: credential,
      audience: process.env.GOOGLE_CLIENT_ID,
    });
    const payload = ticket.getPayload();
    const email = payload.email.toLowerCase();
    const isFirst = (await User.countDocuments()) === 0;

    let user = await User.findOne({ $or: [{ googleId: payload.sub }, { email }] });
    if (!user) {
      user = await User.create({
        name: payload.name || email.split("@")[0],
        email,
        googleId: payload.sub,
        role: isFirst ? "admin" : "customer",
      });
    } else if (!user.googleId) {
      user.googleId = payload.sub;
      await user.save();
    }
    res.json({ token: signToken(user), user: publicUser(user) });
  } catch (err) {
    res.status(401).json({ message: "Google verification fail: " + err.message });
  }
});

// silent refresh — panel token expire hoye gele redirect na kore notun token dey
router.post("/refresh", ipBurstLimit, async (req, res) => {
  try {
    const header = String(req.get("authorization") || "");
    const raw = header.toLowerCase().startsWith("bearer ")
      ? header.slice(7).trim()
      : String((req.body || {}).token || "").trim();
    if (!raw) return res.status(401).json({ message: "Session shesh — abar login korun" });

    let payload;
    try {
      payload = jwt.verify(raw, process.env.JWT_SECRET, { ignoreExpiration: true });
    } catch {
      return res.status(401).json({ message: "Session shesh — abar login korun" });
    }
    const expiresAt = Number(payload.exp || 0) * 1000;
    if (!payload.id || !expiresAt || Date.now() - expiresAt > REFRESH_GRACE_MS) {
      return res.status(401).json({ message: "Session shesh — abar login korun" });
    }

    const user = await User.findById(payload.id);
    if (!user && payload.stf) {
      // staff session: re-mint against the same store, same re-read rules
      const staff = await Staff.findById(payload.id).lean();
      if (!staff || staff.isActive === false) {
        return res.status(401).json({ message: "Session shesh — abar login korun" });
      }
      return res.json({ token: signStaffToken(staff, staff.store), user: publicStaff(staff) });
    }
    if (!user) return res.status(401).json({ message: "Session shesh — abar login korun" });

    const kind = await hostKind(req);
    if (kind === "store" && user.role === "superadmin") {
      return res.status(403).json({ message: "সুপার অ্যাডমিন লগইন প্ল্যাটফর্মের ঠিকানা (api) থেকে করুন" });
    }
    if (kind === "panel" && user.role !== "superadmin") {
      return res.status(403).json({ message: "এই ঠিকানায় শুধু প্ল্যাটফর্ম অ্যাডমিন লগইন করে" });
    }

    res.json({ token: signToken(user), user: publicUser(user) });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// login kora user er info
router.get("/me", auth, async (req, res) => {
  const me = await mePayload(req);
  if (!me) return res.status(404).json({ message: "User pawa jayni" });
  res.json(me);
});

/* ------------------------------------------------------------------ *
 * Own credentials — every admin (owner or staff) changes their own
 * password and email here. Nobody else's row is reachable: the lookup is
 * always by the id in the caller's own session.
 * ------------------------------------------------------------------ */
router.post("/change-password", ipBurstLimit, auth, async (req, res) => {
  try {
    const current = String((req.body || {}).currentPassword || "");
    const next = String((req.body || {}).newPassword || "");
    const issue = passwordIssue(next);
    if (issue) return res.status(400).json({ message: issue });
    if (req.user.stf) {
      const staff = await Staff.findById(req.user.id).select("+password");
      if (!staff || staff.isActive === false) {
        return res.status(404).json({ message: "স্টাফ অ্যাকাউন্ট পাওয়া যায়নি" });
      }
      if (!staff.password || !(await bcrypt.compare(current, staff.password))) {
        return res.status(401).json({ message: "বর্তমান পাসওয়ার্ডটি সঠিক নয়" });
      }
      staff.password = await bcrypt.hash(next, 10);
      staff.mustChangePassword = false;
      staff.failedLoginAttempts = 0;
      staff.lockedUntil = null;
      await staff.save();
      await writeAudit({
        store: staff.store,
        user: staff._id,
        action: "staff.password_change",
        entity: "Staff",
        entityId: staff._id,
      });
      return res.json({ ok: true, message: "পাসওয়ার্ড বদলে গেছে" });
    }

    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ message: "User pawa jayni" });
    // a Google-only account has no hash yet — first password needs no "current"
    if (user.password && !(await bcrypt.compare(current, user.password))) {
      return res.status(401).json({ message: "বর্তমান পাসওয়ার্ডটি সঠিক নয়" });
    }
    user.password = await bcrypt.hash(next, 10);
    user.failedLoginAttempts = 0;
    user.lockedUntil = null;
    await user.save();
    await writeAudit({ user: user._id, action: "auth.password_change", entity: "User", entityId: user._id });
    res.json({ ok: true, message: "পাসওয়ার্ড বদলে গেছে" });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.patch("/profile", ipBurstLimit, auth, async (req, res) => {
  try {
    const body = req.body || {};
    const name = body.name === undefined ? undefined : String(body.name).trim();
    const email = body.email === undefined ? undefined : String(body.email).trim().toLowerCase();
    const current = String(body.currentPassword || "");

    if (name !== undefined && !name) return res.status(400).json({ message: "Name ফাঁকা রাখা যাবে না" });
    if (email && !EMAIL_RE.test(email)) return res.status(400).json({ message: "Email valid না" });

    if (req.user.stf) {
      const staff = await Staff.findById(req.user.id).select("+password");
      if (!staff || staff.isActive === false) {
        return res.status(404).json({ message: "স্টাফ অ্যাকাউন্ট পাওয়া যায়নি" });
      }
      if (email && email !== staff.email) {
        if (!staff.password || !(await bcrypt.compare(current, staff.password))) {
          return res.status(401).json({ message: "Email বদলাতে বর্তমান পাসওয়ার্ড দিন" });
        }
        if (await User.exists({ email })) {
          return res.status(409).json({ message: "এই email দিয়ে প্ল্যাটফর্মে অ্যাকাউন্ট আছে" });
        }
        if (await Staff.exists({ store: staff.store, email })) {
          return res.status(409).json({ message: "এই দোকানে এই email আগে থেকেই আছে" });
        }
        staff.email = email;
      }
      if (name !== undefined) staff.name = name;
      await staff.save();
      return res.json({ ok: true, user: publicStaff(staff) });
    }

    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ message: "User pawa jayni" });
    if (email && email !== user.email) {
      if (user.password && !(await bcrypt.compare(current, user.password))) {
        return res.status(401).json({ message: "Email বদলাতে বর্তমান পাসওয়ার্ড দিন" });
      }
      if (await User.exists({ email })) {
        return res.status(409).json({ message: "Ei email diye age theke account ache" });
      }
      // a staff row holding this email would be shadowed at login — keep both
      // addresses usable by refusing the collision up front
      const ownedStores = await Store.find({ owner: user._id }).select("_id").lean();
      if (
        ownedStores.length &&
        (await Staff.exists({ store: { $in: ownedStores.map((s) => s._id) }, email }))
      ) {
        return res.status(409).json({ message: "এই email টি আপনার কোনো দোকানের স্টাফ অ্যাকাউন্টে আছে" });
      }
      user.email = email;
    }
    if (name !== undefined) user.name = name;
    await user.save();
    res.json({ ok: true, user: publicUser(user) });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

/* ------------------------------------------------------------------ *
 * Phone OTP login — SMS config Settings > Phone / SMS theke ashe
 * ------------------------------------------------------------------ */
function storeOf(req) {
  return (req.store && req.store._id) || getStoreId();
}

router.post("/otp/request", ipBurstLimit, otpLimit, async (req, res) => {
  const storeId = storeOf(req);
  if (!storeId) return res.status(400).json({ message: "Prothome store select korun" });

  const phone = normalizePhone(req.body.phone);
  if (!PHONE_RE.test(phone)) {
    return res.status(400).json({ message: "Phone number valid na (01XXXXXXXXX)" });
  }

  const result = await requestOtp(storeId, phone, "login");
  if (!result.ok) return res.status(400).json({ message: result.message });
  // Enumeration avoid: phone exist koruk ba na, same response
  res.json({ ok: true, message: "OTP pathano hoyeche", minutes: result.minutes });
});

router.post("/otp/verify", ipBurstLimit, otpLimit, async (req, res) => {
  const storeId = storeOf(req);
  if (!storeId) return res.status(400).json({ message: "Prothome store select korun" });

  const phone = normalizePhone(req.body.phone);
  const code = String(req.body.code || "").trim();
  if (!PHONE_RE.test(phone) || !code) {
    return res.status(400).json({ message: "Phone ar OTP din" });
  }

  const verified = await verifyOtp(storeId, phone, code, "login");
  if (!verified.ok) return res.status(401).json({ message: verified.message });

  const user = await User.findOne({ phone });
  if (!user) return res.status(404).json({ message: "Ei phone diye account nei — age register korun" });

  res.json({ token: signToken(user), user: publicUser(user) });
});

module.exports = router;
