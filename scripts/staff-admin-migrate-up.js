/* ==========================================================================
   Staff-as-account migration UP
   Run:  node scripts/staff-admin-migrate-up.js
   Idempotent. Adds the new fields, then the per-store unique email index.
   Nothing is deleted; existing staff rows keep name/email/role/permissions and
   simply cannot log in until an owner sets a password for them.
   ========================================================================== */
require("dotenv").config({ quiet: true });
const mongoose = require("mongoose");
const Staff = require("../models/Staff");

const EMAIL_INDEX = "store_1_email_1";

(async () => {
  await mongoose.connect(process.env.MONGO_URI);

  // 1. rows written before the account fields existed have no isActive at all —
  //    a missing flag must not silently lock a real person out
  const patched = await Staff.updateMany(
    { isActive: { $exists: false } },
    { $set: { isActive: true } }
  );

  // 2. unique email needs duplicate-free data first
  const dupes = await Staff.aggregate([
    { $group: { _id: { store: "$store", email: "$email" }, count: { $sum: 1 }, ids: { $push: "$_id" } } },
    { $match: { count: { $gt: 1 } } },
    { $limit: 50 },
  ]).toArray();

  const withoutPassword = await Staff.countDocuments({ password: null });

  // 3. indexes (skipped while duplicates exist, so the run does not hard-fail)
  let indexes = ["skipped: duplicates present"];
  if (!dupes.length) {
    indexes = await Staff.createIndexes();
  }

  console.log(
    JSON.stringify(
      {
        collection: Staff.collection.name,
        rows: await Staff.countDocuments({}),
        defaultedActiveFlags: patched.modifiedCount,
        withoutPassword,
        duplicateEmails: dupes.map((d) => ({
          store: String(d._id.store),
          email: d._id.email,
          count: d.count,
          ids: d.ids.map(String),
        })),
        indexes,
        note: dupes.length
          ? `Fix ${dupes.length} duplicate email row(s), then run again to create ${EMAIL_INDEX}.`
          : `Staff rows without a password cannot log in until the owner resets it.`,
      },
      null,
      2
    )
  );

  await mongoose.disconnect();
})().catch(async (err) => {
  console.error("staff-admin migration up failed:", err.message);
  try {
    await mongoose.disconnect();
  } catch {}
  process.exitCode = 1;
});
