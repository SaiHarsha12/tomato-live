const { Queue } = require('bullmq');

/**
 * Create the BullMQ dispatch queue.
 * Jobs are only processed by src/worker.js, never inside an HTTP request handler.
 */
function createDispatchQueue({ queueName, connection }) {
  return new Queue(queueName, {
    connection,
    defaultJobOptions: {
      attempts: 3,
      backoff: { type: 'exponential', delay: 1000 },
      // Keep completed/failed history bounded so Redis memory stays small (important on free tiers).
      removeOnComplete: { count: 100, age: 3600 },
      removeOnFail: { count: 50, age: 86_400 },
    },
  });
}

module.exports = { createDispatchQueue };
