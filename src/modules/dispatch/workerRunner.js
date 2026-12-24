const { Worker } = require('bullmq');
const { dispatchOrder, expireOffer, startDispatchSweeper } = require('./service');

/**
 * Start the BullMQ dispatch worker + stranded-order sweeper.
 * Shared by both src/worker.js (standalone) and src/server.js (when RUN_WORKER_INLINE=true).
 */
function startDispatchWorker({
  pool,
  redis,
  queueConnection,
  dispatchQueue,
  queueName,
  offerTtlSeconds = 30,
  concurrency = 1,
  drainDelay = 10,
}) {
  const worker = new Worker(
    queueName,
    async (job) => {
      if (job.name === 'dispatch-order') {
        return dispatchOrder({
          pool,
          redis,
          dispatchQueue,
          orderId: job.data.orderId,
          offerTtlSeconds,
        });
      }

      if (job.name === 'expire-offer') {
        return expireOffer({
          pool,
          dispatchQueue,
          offerId: job.data.offerId,
          orderId: job.data.orderId,
        });
      }

      console.log(
        JSON.stringify({
          level: 'warn',
          component: 'dispatch-worker',
          jobId: job.id,
          name: job.name,
          message: 'Unknown dispatch job name',
        }),
      );
      return { skipped: true };
    },
    {
      connection: queueConnection,
      concurrency,
      // Longer drainDelay reduces idle Redis polling commands on free/metered tiers.
      drainDelay,
    },
  );

  const stopSweeper = startDispatchSweeper({ pool, dispatchQueue });

  worker.on('failed', (job, err) => {
    console.error(
      JSON.stringify({
        level: 'error',
        component: 'dispatch-worker',
        jobId: job?.id,
        name: job?.name,
        message: err.message,
      }),
    );
  });

  console.log(
    JSON.stringify({
      level: 'info',
      component: 'dispatch-worker',
      queue: queueName,
      message: 'Dispatch worker started',
    }),
  );

  async function stop() {
    stopSweeper();
    await worker.close();
  }

  return { worker, stop };
}

module.exports = { startDispatchWorker };
