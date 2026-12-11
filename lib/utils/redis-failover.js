/**
 * CONSIG: VALKEY-FAILOVER (consigai/consig-cdk-jam#155). This whole file is Consig's.
 * Why a separate file: the only upstream edit is two followFailover() calls in
 * lib/utils/install-srf-locals.js. Tests: test/redis-failover (npm run test:redis-failover).
 * Invariant: reconnectOnError may return 2 (reconnect and resend) only for errors that prove the
 * command was not run (READONLY, LOADING). Widening the pattern could apply a write twice.
 * Invariant: resends are bounded in time (RESEND_WINDOW_MS per streak); after that it returns 1.
 */
/**
 * Follow a Valkey/Redis primary failover instead of failing every write (consigai/consig-cdk-jam#155).
 *
 * After an ElastiCache failover the demoted primary is a replica: it answers writes with
 * READONLY and, while it resyncs from the new primary, everything with LOADING. Plain Valkey
 * keeps the old connection open; ElastiCache usually drops it right after the reply. Either
 * way ioredis rejects the command, because @jambonz/realtimedb-helpers creates its clients
 * with reconnectOnError unset. On Oct 31 those rejections crashed sbc-sip-sidecar and api-server.
 *
 * Returning 2 makes ioredis drop the connection, reconnect (re-resolving the primary
 * endpoint, which now names the new primary) and resend the command. Neither error means
 * the command ran, so resending can't apply a write twice.
 *
 * ioredis reads options.reconnectOnError on every error reply, so this can be set on a
 * client that realtimedb-helpers or speech-utils has already created and connected.
 */
const FAILOVER_ERRORS = /^(READONLY|LOADING)\b/;

const reconnectOnError = (err) => (FAILOVER_ERRORS.test(err?.message || '') ? 2 : false);

// CONSIG: VALKEY-FAILOVER. Bound on the resend loop. ioredis resends a command after every 2, with no
// limit of its own, so an endpoint that keeps answering READONLY (a misconfigured or never-promoted
// primary) held every write in a reconnect loop forever. A streak is the run of failover replies on one
// client with no gap longer than STREAK_GAP_MS. Resends are allowed for RESEND_WINDOW_MS from the start
// of the streak, which covers an ElastiCache endpoint DNS switch; after that the client still reconnects
// (1) but the command is rejected, so the error reaches the caller. A quiet gap starts a new streak.
const RESEND_WINDOW_MS = 60000;
const STREAK_GAP_MS = 5000;

function followFailover(client, logger, {resendWindowMs = RESEND_WINDOW_MS, streakGapMs = STREAK_GAP_MS} = {}) {
  let streakStart = 0;
  let lastFailoverError = 0;
  let gaveUp = false;
  client.options.reconnectOnError = (err) => {
    const action = reconnectOnError(err);
    if (!action) return action;
    const now = Date.now();
    if (now - lastFailoverError > streakGapMs) {
      streakStart = now;
      gaveUp = false;
    }
    lastFailoverError = now;
    if (now - streakStart > resendWindowMs) {
      if (!gaveUp) {
        gaveUp = true;
        logger.error({command: err.command?.name, err: err.message, streakMs: now - streakStart},
          'redis: endpoint still not writable after the failover window; reconnecting without resending');
      }
      return 1;
    }
    logger.warn({command: err.command?.name, err: err.message},
      'redis: primary changed, reconnecting and resending the command');
    return action;
  };
  return client;
}

module.exports = {reconnectOnError, followFailover, RESEND_WINDOW_MS, STREAK_GAP_MS};
