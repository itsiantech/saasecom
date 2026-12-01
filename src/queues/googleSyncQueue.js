/* ==========================================================================
   Google Sheets sync queue.
   - BullMQ queue "google-sheets-sync" over REDIS_URL
   - retries: 3 attempts, exponential backoff 5s
   - limiter 40 jobs/min (Google per-user quota 60/min er niche)
   - concurrency 1: per-store serialization engine e ache, ekta worker
     process thakle race scenario minimum thake
   - no REDIS_URL (local dev / tests) → setImmediate inline, order flow
     kokhono block hoy na
   - circular require: engine ↔ queue shudhu runtime e ekjon arekjon ke
     require kore (function er bhitore), top-level na
   ========================================================================== */
const { Queue, Worker } = require("bullmq");
const IORedis = require("ioredis");

const QUEUE_NAME = "google-sheets-sync";

const JOB_OPTIONS = {
  attempts: 3,
  backoff: { type: "exponential", delay: 5000 },
  removeOnComplete: { age: 24 * 60 * 60, count: 1000 },
  removeOnFail: { age: 7 * 24 * 60 * 60, count: 1000 },
};

let queue = null;
let worker = null;
let connection = null;

function redisUrl() {
  return String(process.env.REDIS_URL || "").trim();
}

function queueEnabled() {
  return Boolean(redisUrl());
}

function getConnection() {
  if (connection) return connection;
  connection = new IORedis(redisUrl(), {
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
  });
  connection.on("error", (err) => console.error("google sync queue redis:", err.message));
  return connection;
}

function getQueue() {
  if (!queueEnabled()) return null;
  if (!queue) {
    queue = new Queue(QUEUE_NAME, {
      connection: getConnection(),
      defaultJobOptions: JOB_OPTIONS,
    });
  }
  return queue;
}

function engine() {
  return require("../../services/googleSheetsSync");
}

/* BullMQ rejects any custom jobId whose colon-count isn't exactly 2 (classes/job.js),
 * and store/event ids are opaque hex, so the separator has to be something else. */
function syncJobId(payload) {
  return ["gds", payload.storeId, payload.eventId, Date.now().toString(36)].join("-");
}

async function enqueueGoogleSync(payload) {
  if (!queueEnabled()) {
    setImmediate(() => {
      engine()
        .processInline(payload)
        .catch((err) => console.error("google sync inline:", err.message));
    });
    return { inline: true };
  }
  const jobId = syncJobId(payload);
  await getQueue().add("sync", payload, { ...JOB_OPTIONS, jobId });
  return { queued: true, jobId };
}

async function processJob(job) {
  const payload = (job && job.data) || {};
  if (!payload.eventId) throw new Error("google sync: eventId nei");
  return engine().processGoogleSyncEvent(payload);
}

function startGoogleSyncWorker() {
  if (worker) return worker;
  if (!queueEnabled()) return null;

  worker = new Worker(QUEUE_NAME, processJob, {
    connection: getConnection(),
    concurrency: Number(process.env.GOOGLE_SYNC_CONCURRENCY) || 1,
    limiter: {
      max: Number(process.env.GOOGLE_SYNC_LIMITER_MAX) || 40,
      duration: 60000,
    },
  });

  worker.on("error", (err) => console.error("google sync worker error:", err.message));
  worker.on("failed", async (job, err) => {
    console.error("google sync job failed:", job && job.id, err && err.message);
    const eventId = job && job.data && job.data.eventId;
    if (!eventId) return;
    const attempts = (job.attemptsMade || 0) + 1;
    const max = (job.opts && job.opts.attempts) || 1;
    // shudhu final attempt e event failed + failCount — majhkhane BullMQ retry korbe
    if (attempts >= max) {
      try {
        await engine().markEventFailed(eventId, err);
      } catch (e) {
        console.error("google sync failure update:", e.message);
      }
    }
  });

  return worker;
}

async function closeGoogleSyncQueue() {
  try {
    if (worker) await worker.close();
  } catch {
    /* already closed */
  }
  try {
    if (queue) await queue.close();
  } catch {
    /* already closed */
  }
  try {
    if (connection) await connection.quit();
  } catch {
    /* already closed */
  }
  worker = null;
  queue = null;
  connection = null;
}

module.exports = {
  QUEUE_NAME,
  JOB_OPTIONS,
  queueEnabled,
  getQueue,
  getConnection,
  syncJobId,
  enqueueGoogleSync,
  processJob,
  startGoogleSyncWorker,
  closeGoogleSyncQueue,
};
