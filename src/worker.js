/* ==========================================================================
   Standalone BullMQ worker for SaaS billing mail + Google Sheets sync.
   Run it next to the API:  npm run worker   (pm2: rashacart-billing-worker)
   ========================================================================== */
require("dotenv").config();
const mongoose = require("mongoose");
const { startEmailWorker, closeEmailQueue, QUEUE_NAME } = require("./queues/emailQueue");
const {
  startGoogleSyncWorker,
  closeGoogleSyncQueue,
  QUEUE_NAME: GOOGLE_SYNC_QUEUE_NAME,
} = require("./queues/googleSyncQueue");

if (!process.env.REDIS_URL) {
  console.error("REDIS_URL nei — standalone worker cholbe na.");
  process.exit(1);
}
if (!process.env.MONGO_URI) {
  console.error("MONGO_URI nei — worker database e connect hote parbe na.");
  process.exit(1);
}

async function shutdown(signal) {
  console.log(`worker: ${signal} — bondho hocche...`);
  try {
    await closeEmailQueue();
    await closeGoogleSyncQueue();
  } finally {
    await mongoose.connection.close().catch(() => {});
    process.exit(0);
  }
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

mongoose
  .connect(process.env.MONGO_URI)
  .then(() => {
    startEmailWorker();
    startGoogleSyncWorker();
    console.log(
      `worker: queue "${QUEUE_NAME}" (billing mail) + "${GOOGLE_SYNC_QUEUE_NAME}" (Google Sheets sync) chalu`
    );
  })
  .catch((err) => {
    console.error("worker mongo error:", err.message);
    process.exit(1);
  });
