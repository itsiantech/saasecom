/* ==========================================================================
   Staff-as-account migration DOWN
   Run:  node scripts/staff-admin-migrate-down.js --confirm
   Drops only the per-store unique email index. Staff rows, hashes and the
   account fields stay — the owner panel simply stops offering staff logins.
   ========================================================================== */
require("dotenv").config({ quiet: true });
const mongoose = require("mongoose");
const Staff = require("../models/Staff");

const CONFIRM_FLAG = "--confirm";
const EMAIL_INDEX = "store_1_email_1";

(async () => {
  await mongoose.connect(process.env.MONGO_URI);

  const indexes = await Staff.collection.indexes();
  const target = indexes.find((i) => i.name === EMAIL_INDEX);

  if (!process.argv.includes(CONFIRM_FLAG)) {
    console.log(
      JSON.stringify(
        {
          mode: "dry-run",
          collection: Staff.collection.name,
          rows: await Staff.countDocuments({}),
          indexPresent: !!target,
          indexes: indexes.map((i) => i.name),
          confirmWith: `node scripts/staff-admin-migrate-down.js ${CONFIRM_FLAG}`,
        },
        null,
        2
      )
    );
    await mongoose.disconnect();
    return;
  }

  if (target) await Staff.collection.dropIndex(EMAIL_INDEX);

  console.log(
    JSON.stringify(
      {
        mode: "applied",
        indexDropped: target ? EMAIL_INDEX : "not present",
        rowsKept: await Staff.countDocuments({}),
        note: "Staff documents and password hashes were not touched.",
      },
      null,
      2
    )
  );

  await mongoose.disconnect();
})().catch(async (err) => {
  console.error("staff-admin migration down failed:", err.message);
  try {
    await mongoose.disconnect();
  } catch {}
  process.exitCode = 1;
});
