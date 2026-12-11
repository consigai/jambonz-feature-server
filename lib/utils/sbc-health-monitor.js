/**
 * CONSIG: SBC-HEALTH. This whole file is Consig's (it does not exist upstream).
 *
 * Purpose: count failed OPTIONS pings per SBC and, after N in a row, remove the SBC from the shared
 * `<clusterId>:active-sip` redis set. Upstream's pinger never gives up on an SBC, so a crashed SBC
 * stayed in the set indefinitely (see docs/SBC_HEALTH_MONITORING.md).
 *
 * Why a separate file: lib/utils/sbc-pinger.js only calls beforePing / onPingResponse / onPingError /
 * getSbcsToRemove / removeUnhealthySbc, so the upstream diff there stays small.
 * Called by: lib/utils/sbc-pinger.js only. Settings come from SBC_* in lib/config.js.
 * Tests: test/sbc-health-monitoring.test.js (not listed in test/index.js; run it directly with node).
 *
 * Invariants:
 * - With preventLastSbcRemoval (the pinger passes true) the last SBC is never removed, also when several
 *   removals run at once (`removing` counts the ones in flight).
 * - Removal is two steps: the redis set first, then the caller's local array. A redis error leaves
 *   both unchanged.
 * - This module only removes. A success clears the failure counter; it does not re-add an SBC to the
 *   set. A removed SBC returns when it registers again (the doc's "Limited Re-registration" section).
 *   The doc's "Auto-Recovery" wording is stronger than the code.
 * - A failure count above 1000 is the internal flag meaning "remove on the next pass".
 */
const debug = require('debug')('jambonz:sbc-health-monitor');

/**
 * External SBC Health Monitoring Module
 *
 * This module provides health tracking and automatic cleanup for SBCs
 * without requiring major changes to the existing sbc-pinger implementation.
 */
class SbcHealthMonitor {
  constructor(logger, config = {}) {
    this.logger = logger || { info: () => {}, warn: () => {}, error: () => {} };

    // Configuration with safe defaults
    this.enabled = config.enabled !== false; // Default to enabled
    this.maxFailedPings = parseInt(config.maxFailedPings) || 3;
    this.timeoutMs = parseInt(config.timeoutMs) || 5000;
    this.preventLastSbcRemoval = config.preventLastSbcRemoval !== false; // Default to safe
    this.clusterId = config.clusterId || 'default';

    // Internal state
    this.healthTracker = new Map(); // SBC -> failure count
    this.pendingTimeouts = new Map(); // SBC -> timeout handle
    this.lastPing = new Map(); // SBC -> timeout handle of the latest ping, its token (SBC-HEALTH-ROUND)
    this.removing = new Set(); // SBCs whose removal is in flight (see removeUnhealthySbc)

    this.logger.info({
      enabled: this.enabled,
      maxFailedPings: this.maxFailedPings,
      timeoutMs: this.timeoutMs,
      preventLastSbcRemoval: this.preventLastSbcRemoval
    }, 'SBC Health Monitor initialized');
  }

  /**
   * Called before sending OPTIONS ping to an SBC
   * Sets up timeout handling for the ping
   */
  beforePing(sbc) {
    if (!this.enabled) return null;

    // CONSIG: SBC-HEALTH-ROUND. With OPTIONS_PING_INTERVAL < SBC_PING_TIMEOUT_MS the previous ping's
    // timeout is still armed here. It used to be cleared without counting, so a silent SBC was never
    // counted as failed. A ping not answered by the next ping now counts as one timeout.
    if (this.pendingTimeouts.has(sbc)) {
      this.clearTimeout(sbc);
      this.handleFailedPing(sbc, 'timeout');
    }

    // Set up timeout for this ping. The handle is also the ping's token: a reply or timeout affects
    // only its own ping (see onPingResponse).
    const timeoutHandle = setTimeout(() => {
      if (this.pendingTimeouts.get(sbc) !== timeoutHandle) return;
      this.pendingTimeouts.delete(sbc);
      this.handleFailedPing(sbc, 'timeout');
      // Timeout failures will be picked up by getSbcsToRemove()
    }, this.timeoutMs);

    this.pendingTimeouts.set(sbc, timeoutHandle);
    this.lastPing.set(sbc, timeoutHandle);

    return timeoutHandle;
  }

  /**
   * Send one OPTIONS ping to an SBC and track its answer.
   *
   * CONSIG: SBC-HEALTH. Uses srf.request's callback form on purpose. drachtio-srf parses every message
   * in a TCP chunk in one synchronous loop: when the drachtio server's "request sent" reply and the
   * SBC's 200 OK arrive in the same chunk (a ~1 ms RTT on a LAN), the 'response' event fires right after
   * the send callback. With `await srf.request()` the listener was attached a microtask later, so that
   * 200 OK was dropped and the timer counted a healthy SBC as a timeout. The callback runs in the same
   * tick as the send reply, so the timer and the listener are in place before the response is emitted.
   *
   * @param {object} srf drachtio Srf
   * @param {string} sbc host:port
   * @param {object} headers extra SIP headers for the OPTIONS request
   * @returns {Promise<object|undefined>} the sent request, or undefined when sending failed
   */
  sendPing(srf, sbc, headers) {
    return new Promise((resolve) => {
      const onError = (err) => {
        this.logger.error(err, `Error sending OPTIONS to ${sbc}`);
        this.onPingError(sbc, err);
        resolve();
      };
      try {
        srf.request(`sip:${sbc}`, {method: 'OPTIONS', headers}, (err, req) => {
          if (err) return onError(err);
          const token = this.beforePing(sbc);
          req.on('response', (res) => {
            debug(`received ${res.status} from SBC ${sbc}`);
            this.onPingResponse(sbc, res.status, token);
          });
          resolve(req);
        });
      } catch (err) {
        onError(err);
      }
    });
  }

  /**
   * Called when OPTIONS ping gets a response
   * Clears timeout and handles success/failure
   *
   * @param {string} sbc host:port
   * @param {number} statusCode SIP status
   * @param {object} [token] what beforePing returned for this ping (CONSIG: SBC-HEALTH-ROUND). A reply to
   *   an older ping than the latest is ignored, so it cannot clear the next ping's timeout. Without a token
   *   the reply is taken as the latest ping's, as before.
   */
  onPingResponse(sbc, statusCode, token) {
    if (!this.enabled) return;

    if (token && this.lastPing.get(sbc) !== token) {
      debug(`ignoring late ${statusCode} from SBC ${sbc} for an earlier ping`);
      return;
    }

    this.clearTimeout(sbc);

    if (statusCode >= 200 && statusCode < 300) {
      this.handleSuccessfulPing(sbc);
    } else {
      this.handleFailedPing(sbc, `status_${statusCode}`);
    }
  }

  /**
   * Called when OPTIONS ping encounters an error
   */
  onPingError(sbc, error) {
    if (!this.enabled) return;

    this.clearTimeout(sbc);
    this.handleFailedPing(sbc, error.message || 'unknown_error');
  }

  /**
   * Handle successful ping - reset failure counter
   */
  handleSuccessfulPing(sbc) {
    if (this.healthTracker.has(sbc)) {
      const prevFailures = this.healthTracker.get(sbc);
      this.healthTracker.delete(sbc);

      if (prevFailures > 0) {
        this.logger.info(`SBC ${sbc} back online after ${prevFailures} failed pings`);
      }
    }
  }

  /**
   * Handle failed ping - increment counter and check threshold
   */
  handleFailedPing(sbc, reason) {
    // CONSIG: SBC-HEALTH-CAP. An SBC already flagged for removal (count > 1000) that is kept, e.g. as the
    // last SBC, stays at the threshold: the count no longer grows to "failed ping 1004/3". Still logged.
    const prev = this.healthTracker.get(sbc) || 0;
    const failedCount = prev > 1000 ? this.maxFailedPings : prev + 1;
    this.healthTracker.set(sbc, failedCount);

    this.logger.warn(`SBC ${sbc} failed ping ${failedCount}/${this.maxFailedPings} (reason: ${reason})`);

    if (failedCount >= this.maxFailedPings) {
      // Mark for removal but don't emit immediately
      this.healthTracker.set(sbc, failedCount + 1000); // Flag as needing removal
      return { shouldRemove: true, failedCount, reason };
    }

    return { shouldRemove: false, failedCount, reason };
  }

  /**
   * Get list of SBCs that should be removed due to health failures
   */
  getSbcsToRemove() {
    const toRemove = [];
    for (const [sbc, failures] of this.healthTracker.entries()) {
      if (failures > 1000) { // Flagged for removal
        toRemove.push(sbc);
      }
    }
    return toRemove;
  }

  /**
   * Remove unhealthy SBC with safety checks
   */
  async removeUnhealthySbc(sbc, sbcList, removeFromSetFn) {
    if (!this.enabled) return { removed: false, reason: 'disabled' };

    // A removal of this SBC is already in flight (a slow redis call outlasted a ping round).
    if (this.removing.has(sbc)) return { removed: false, reason: 'removal_in_progress' };

    // Safety check: never remove the last SBC.
    // The pinger starts these removals without awaiting them, so SBCs whose removal is still in flight
    // count as gone: with all SBCs flagged at once, each call saw the full list and all were removed.
    const inFlight = sbcList.filter((s) => this.removing.has(s)).length;
    if (this.preventLastSbcRemoval && sbcList.length - inFlight <= 1) {
      this.logger.warn(`SBC ${sbc} is unhealthy but not removing as it's the last SBC. ` +
        'This may cause call routing issues but prevents total system failure.');
      return { removed: false, reason: 'last_sbc_protection' };
    }

    this.removing.add(sbc);
    try {
      const setName = `${this.clusterId}:active-sip`;

      // Remove from Redis
      await removeFromSetFn(setName, sbc);

      // Clear our tracking
      this.healthTracker.delete(sbc);
      this.clearTimeout(sbc);
      this.lastPing.delete(sbc);

      // Remove from local array
      const index = sbcList.indexOf(sbc);
      if (index > -1) {
        sbcList.splice(index, 1);
        this.logger.error(`Removed unhealthy SBC ${sbc} from active-sip set after ${this.maxFailedPings} failed pings`);
        this.logger.info(`Updated local SBC list, removed ${sbc}. Active SBCs: ${sbcList.length}`);
      }

      // Alert if getting low on SBCs
      if (sbcList.length <= 1) {
        this.logger.warn('WARNING: Only 1 SBC remaining! Consider investigating SBC health issues.');
      }

      return { removed: true, reason: 'health_check_failure' };

    } catch (err) {
      this.logger.error({ err, sbc }, 'Failed to remove unhealthy SBC from Redis set');
      return { removed: false, reason: 'removal_error', error: err };
    } finally {
      this.removing.delete(sbc);
    }
  }

  /**
   * Clear timeout for an SBC
   */
  clearTimeout(sbc) {
    const timeoutHandle = this.pendingTimeouts.get(sbc);
    if (timeoutHandle) {
      clearTimeout(timeoutHandle);
      this.pendingTimeouts.delete(sbc);
    }
  }

  /**
   * Get health status for all tracked SBCs
   */
  getHealthStatus() {
    const status = {};
    for (const [sbc, failures] of this.healthTracker.entries()) {
      status[sbc] = {
        failures,
        healthy: failures < this.maxFailedPings,
        pendingTimeout: this.pendingTimeouts.has(sbc)
      };
    }
    return status;
  }

  /**
   * Clean up all timeouts (for shutdown)
   */
  cleanup() {
    for (const timeoutHandle of this.pendingTimeouts.values()) {
      clearTimeout(timeoutHandle);
    }
    this.pendingTimeouts.clear();
    this.lastPing.clear();
    this.healthTracker.clear();
    this.logger.info('SBC Health Monitor cleaned up');
  }
}

module.exports = SbcHealthMonitor;
