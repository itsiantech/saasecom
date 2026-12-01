const express = require("express");
const router = express.Router();
const bcrypt = require("bcryptjs");
const Staff = require("../models/Staff");
const User = require("../models/User");
const { auth, requireAdmin } = require("../middleware/auth");
const requireTenant = require("../middleware/requireTenant");
const staffAccess = require("../lib/staffAccess");
const { writeAudit } = require("../lib/audit");
const { passwordIssue } = require("../lib/passwordPolicy");

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// staff rows are login accounts — only the owner and managers may see them
const guard = [requireTenant, auth, requireAdmin];
const manageGuard = [...guard, manageOnly];

function manageOnly(req, res, next) {
  if (staffAccess.managesStaff(req.actor)) return next();
  return res.status(403).json({ message: "স্টাফ অ্যাকাউন্ট শুধু মালিক ও ম্যানেজার দেখতে পারে" });
}

function publicStaffRow(staff) {
  return {
    id: staff._id,
    name: staff.name,
    email: staff.email,
    role: staff.role,
    isActive: staff.isActive !== false,
    mustChangePassword: staff.mustChangePassword === true,
    lastLoginAt: staff.lastLoginAt || null,
    createdAt: staff.createdAt,
  };
}

// the presets are fixed: the UI reads them, it cannot write them
router.get("/roles", guard, async (req, res) => {
  res.json({
    roles: staffAccess.roleList(),
    canCreateManagers: staffAccess.createsManagers(req.actor),
    actorKind: req.actor ? req.actor.kind : null,
  });
});

router.get("/", manageGuard, async (req, res) => {
  const staff = await Staff.find().sort({ createdAt: -1 });
  res.json(staff.map(publicStaffRow));
});

router.get("/:id", manageGuard, async (req, res) => {
  try {
    const staff = await Staff.findById(req.params.id);
    if (!staff) return res.status(404).json({ message: "Staff pawa jayni" });
    res.json(publicStaffRow(staff));
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

// notun staff add kora — owner/manager sets a temporary password
router.post("/", manageGuard, async (req, res) => {
  try {
    const body = req.body || {};
    const name = String(body.name || "").trim();
    const email = String(body.email || "").trim().toLowerCase();
    const role = String(body.role || "viewer");
    const password = String(body.password || "");

    if (!name) return res.status(400).json({ message: "Name lagbe" });
    if (!EMAIL_RE.test(email)) return res.status(400).json({ message: "Email valid na" });
    if (!staffAccess.isStaffRole(role)) return res.status(400).json({ message: "Role thik na" });
    const weak = passwordIssue(password);
    if (weak) return res.status(400).json({ message: weak });

    // a shopper/owner with the same address would win at login, so refuse it
    if (await User.exists({ email })) {
      return res.status(409).json({ message: "এই email দিয়ে প্ল্যাটফর্মে অ্যাকাউন্ট আছে" });
    }
    if (await Staff.exists({ store: req.storeId, email })) {
      return res.status(409).json({ message: "এই দোকানে এই email দিয়ে স্টাফ আগে থেকেই আছে" });
    }
    // a manager may hand out editor/viewer, never another manager
    if (role === "manager" && !staffAccess.createsManagers(req.actor)) {
      return res.status(403).json({ message: "ম্যানেজার শুধু দোকানের মালিকই বানাতে পারবেন" });
    }

    const staff = await Staff.create({
      name,
      email,
      role,
      password: await bcrypt.hash(password, 10),
      isActive: true,
      mustChangePassword: true,
      createdBy: req.actor ? req.actor.id : null,
    });

    await writeAudit({
      store: req.storeId,
      user: req.actor && req.actor.id,
      action: "staff.create",
      entity: "Staff",
      entityId: staff._id,
      newValue: { name, email, role },
    });
    res.status(201).json(publicStaffRow(staff));
  } catch (err) {
    if (err && err.code === 11000) {
      return res.status(409).json({ message: "এই দোকানে এই email দিয়ে স্টাফ আগে থেকেই আছে" });
    }
    res.status(err.status || 400).json({ message: err.message, code: err.code });
  }
});

// staff update kora (owner/manager only) — password never travels here
router.put("/:id", manageGuard, async (req, res) => {
  try {
    const staff = await Staff.findById(req.params.id);
    if (!staff) return res.status(404).json({ message: "Staff pawa jayni" });

    const body = req.body || {};
    const before = { name: staff.name, email: staff.email, role: staff.role, isActive: staff.isActive };

    if (body.name !== undefined) {
      const name = String(body.name).trim();
      if (!name) return res.status(400).json({ message: "Name ফাঁকা রাখা যাবে না" });
      staff.name = name;
    }
    if (body.email !== undefined) {
      const email = String(body.email).trim().toLowerCase();
      if (!EMAIL_RE.test(email)) return res.status(400).json({ message: "Email valid na" });
      if (email !== staff.email) {
        if (await User.exists({ email })) {
          return res.status(409).json({ message: "এই email দিয়ে প্ল্যাটফর্মে অ্যাকাউন্ট আছে" });
        }
        if (await Staff.exists({ store: staff.store, email })) {
          return res.status(409).json({ message: "এই দোকানে এই email দিয়ে স্টাফ আগে থেকেই আছে" });
        }
        staff.email = email;
      }
    }
    if (body.role !== undefined && body.role !== staff.role) {
      if (!staffAccess.isStaffRole(body.role)) return res.status(400).json({ message: "Role thik na" });
      const touchesManager = staff.role === "manager" || body.role === "manager";
      if (touchesManager && !staffAccess.createsManagers(req.actor)) {
        return res.status(403).json({ message: "ম্যানেজার রোল শুধু দোকানের মালিক বদলাতে পারবেন" });
      }
      staff.role = body.role;
    }
    if (body.isActive !== undefined && Boolean(body.isActive) !== staff.isActive) {
      // switching a manager off is the same power as demoting one
      if (staff.role === "manager" && !staffAccess.createsManagers(req.actor)) {
        return res.status(403).json({ message: "ম্যানেজারের অ্যাকাউন্ট বন্ধ/চালু শুধু মালিক পারবেন" });
      }
      staff.isActive = Boolean(body.isActive);
    }

    await staff.save();
    await writeAudit({
      store: req.storeId,
      user: req.actor && req.actor.id,
      action: "staff.update",
      entity: "Staff",
      entityId: staff._id,
      oldValue: before,
      newValue: { name: staff.name, email: staff.email, role: staff.role, isActive: staff.isActive },
    });
    res.json(publicStaffRow(staff));
  } catch (err) {
    if (err && err.code === 11000) {
      return res.status(409).json({ message: "এই দোকানে এই email দিয়ে স্টাফ আগে থেকেই আছে" });
    }
    res.status(err.status || 400).json({ message: err.message });
  }
});

/* Owner/manager hands out a new temporary password — used when a member
 * forgets it. The member is forced to replace it on the next login. */
router.put("/:id/password", manageGuard, async (req, res) => {
  try {
    const staff = await Staff.findById(req.params.id);
    if (!staff) return res.status(404).json({ message: "Staff pawa jayni" });
    if (staff.role === "manager" && !staffAccess.createsManagers(req.actor)) {
      return res.status(403).json({ message: "ম্যানেজারের পাসওয়ার্ড শুধু মালিক রিসেট করতে পারবেন" });
    }
    const password = String((req.body || {}).password || "");
    const weak = passwordIssue(password);
    if (weak) return res.status(400).json({ message: weak });

    staff.password = await bcrypt.hash(password, 10);
    staff.mustChangePassword = true;
    staff.failedLoginAttempts = 0;
    staff.lockedUntil = null;
    await staff.save();

    await writeAudit({
      store: req.storeId,
      user: req.actor && req.actor.id,
      action: "staff.password_reset",
      entity: "Staff",
      entityId: staff._id,
    });
    res.json({ ok: true, message: "নতুন পাসওয়ার্ড সেট হয়েছে — লগইনের পর সেটি বদলাতে হবে" });
  } catch (err) {
    res.status(err.status || 400).json({ message: err.message });
  }
});

router.delete("/:id", manageGuard, async (req, res) => {
  try {
    const staff = await Staff.findById(req.params.id);
    if (!staff) return res.status(404).json({ message: "Staff pawa jayni" });
    if (req.actor && req.actor.kind === "staff" && String(req.actor.id) === String(staff._id)) {
      return res.status(400).json({ message: "নিজের অ্যাকাউন্ট নিজে মুছে ফেলা যাবে না — মালিককে বলুন" });
    }
    if (staff.role === "manager" && !staffAccess.createsManagers(req.actor)) {
      return res.status(403).json({ message: "ম্যানেজার শুধু দোকানের মালিকই মুছতে পারবেন" });
    }

    await Staff.deleteOne({ _id: staff._id });
    await writeAudit({
      store: req.storeId,
      user: req.actor && req.actor.id,
      action: "staff.delete",
      entity: "Staff",
      entityId: staff._id,
      oldValue: { name: staff.name, email: staff.email, role: staff.role },
    });
    res.json({ message: "Staff delete hoyeche" });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

module.exports = router;
