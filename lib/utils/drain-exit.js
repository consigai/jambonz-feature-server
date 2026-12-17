// CONSIG: SIGTERM-DRAIN. After SIGTERM on a host that is not Kubernetes (ECS), exit once the last call ends.
// app.js's handle() exits at once only when no call is up; with calls up it removed this server from the
// active-fs and fs-service-url sets and then waited for nothing, so the task sat idle until the
// orchestrator's stop timeout killed it. See CONSIG.md SIGTERM-DRAIN.

/**
 * @param {object} opts
 * @param {import('events').EventEmitter & {count: number}} opts.tracker - the session tracker
 * @param {object} opts.logger
 * @param {boolean} [opts.waitForIdle] - false on Kubernetes, where the lifecycle emitter handles scale-in
 * @param {function(number): void} [opts.exit] - defaults to process.exit
 * @returns {boolean} true when it exited at once (no calls)
 */
function exitWhenDrained({tracker, logger, waitForIdle = true, exit = (code) => process.exit(code)}) {
  if (tracker.count === 0) {
    logger.info('no calls in progress, exiting');
    exit(0);
    return true;
  }
  if (!waitForIdle) return false;
  logger.info(`draining: ${tracker.count} calls in progress, exiting when they end`);
  tracker.once('idle', () => {
    logger.info('draining: last call ended, exiting');
    exit(0);
  });
  return false;
}

module.exports = {exitWhenDrained};
