const test = require('tape');
const sinon = require('sinon');
const SbcHealthMonitor = require('../lib/utils/sbc-health-monitor');

// =============================================================================
// Standalone SBC Health Monitor Tests
// =============================================================================

test('SBC Health Monitor - basic functionality', (t) => {
  const logger = {
    info: () => {},
    warn: () => {},
    error: () => {}
  };

  const monitor = new SbcHealthMonitor(logger, {
    enabled: true,
    maxFailedPings: 2,
    timeoutMs: 100,
    preventLastSbcRemoval: true
  });

  // Test successful ping
  monitor.beforePing('192.168.1.100:5060');
  monitor.onPingResponse('192.168.1.100:5060', 200);
  
  let status = monitor.getHealthStatus();
  t.equals(Object.keys(status).length, 0, 'No failures recorded for successful ping');

  // Test failed ping
  monitor.beforePing('192.168.1.100:5060');
  monitor.onPingError('192.168.1.100:5060', new Error('timeout'));
  
  status = monitor.getHealthStatus();
  t.equals(status['192.168.1.100:5060'].failures, 1, 'One failure recorded');
  t.equals(status['192.168.1.100:5060'].healthy, true, 'Still healthy after one failure');

  // Second failure should mark for removal
  monitor.beforePing('192.168.1.100:5060');
  monitor.onPingError('192.168.1.100:5060', new Error('timeout'));
  
  const toRemove = monitor.getSbcsToRemove();
  t.equals(toRemove.length, 1, 'SBC marked for removal after max failures');
  t.equals(toRemove[0], '192.168.1.100:5060', 'Correct SBC marked for removal');

  monitor.cleanup();
  t.end();
});

test('SBC Health Monitor - last SBC protection', async (t) => {
  const logger = {
    info: () => {},
    warn: () => {},
    error: () => {}
  };

  const monitor = new SbcHealthMonitor(logger, {
    enabled: true,
    maxFailedPings: 1,
    preventLastSbcRemoval: true
  });

  const sbcList = ['192.168.1.100:5060']; // Only one SBC
  const mockRemoveFromSet = async () => {};

  const result = await monitor.removeUnhealthySbc('192.168.1.100:5060', sbcList, mockRemoveFromSet);
  
  t.equals(result.removed, false, 'Last SBC not removed');
  t.equals(result.reason, 'last_sbc_protection', 'Correct reason for not removing');
  t.equals(sbcList.length, 1, 'SBC list unchanged');

  monitor.cleanup();
  t.end();
});

test('SBC Health Monitor - recovery after failures', (t) => {
  const logger = {
    info: () => {},
    warn: () => {},
    error: () => {}
  };

  const monitor = new SbcHealthMonitor(logger, {
    enabled: true,
    maxFailedPings: 3,
    timeoutMs: 100
  });

  const sbc = '192.168.1.100:5060';

  // Record two failures
  monitor.onPingError(sbc, new Error('timeout'));
  monitor.onPingError(sbc, new Error('timeout'));
  
  let status = monitor.getHealthStatus();
  t.equals(status[sbc].failures, 2, 'Two failures recorded');

  // Successful ping should reset counter
  monitor.onPingResponse(sbc, 200);
  
  status = monitor.getHealthStatus();
  t.equals(Object.keys(status).length, 0, 'Failures cleared after successful ping');

  monitor.cleanup();
  t.end();
});

test('SBC Health Monitor - disabled mode', (t) => {
  const logger = {
    info: () => {},
    warn: () => {},
    error: () => {}
  };

  const monitor = new SbcHealthMonitor(logger, {
    enabled: false
  });

  // Should not track anything when disabled
  monitor.onPingError('192.168.1.100:5060', new Error('timeout'));
  monitor.onPingError('192.168.1.100:5060', new Error('timeout'));
  
  const status = monitor.getHealthStatus();
  t.equals(Object.keys(status).length, 0, 'No tracking when disabled');
  
  const toRemove = monitor.getSbcsToRemove();
  t.equals(toRemove.length, 0, 'No SBCs marked for removal when disabled');

  monitor.cleanup();
  t.end();
});

test('SBC Health Monitor - timeout handling', (t) => {
  const logger = {
    info: () => {},
    warn: () => {},
    error: () => {}
  };

  const monitor = new SbcHealthMonitor(logger, {
    enabled: true,
    maxFailedPings: 2,
    timeoutMs: 50
  });

  const sbc = '192.168.1.100:5060';

  // Start ping and let it timeout
  monitor.beforePing(sbc);
  
  // Wait for timeout + buffer
  setTimeout(() => {
    const status = monitor.getHealthStatus();
    t.equals(status[sbc].failures, 1, 'Timeout recorded as failure');
    t.equals(status[sbc].lastFailureReason, 'timeout', 'Timeout reason recorded');
    
    monitor.cleanup();
    t.end();
  }, 100);
});

test('SBC Health Monitor - multiple SBC removal safety', async (t) => {
  const logger = {
    info: () => {},
    warn: () => {},
    error: () => {}
  };

  const monitor = new SbcHealthMonitor(logger, {
    enabled: true,
    maxFailedPings: 1,
    preventLastSbcRemoval: true
  });

  const sbcList = ['192.168.1.100:5060', '192.168.1.101:5060'];
  const mockRemoveFromSet = sinon.stub().resolves();

  // Remove first SBC - should succeed
  const result1 = await monitor.removeUnhealthySbc('192.168.1.100:5060', sbcList, mockRemoveFromSet);
  t.equals(result1.removed, true, 'First SBC removed successfully');
  t.equals(sbcList.length, 1, 'One SBC remaining in list');

  // Try to remove last SBC - should be protected
  const result2 = await monitor.removeUnhealthySbc('192.168.1.101:5060', sbcList, mockRemoveFromSet);
  t.equals(result2.removed, false, 'Last SBC protected from removal');
  t.equals(result2.reason, 'last_sbc_protection', 'Correct protection reason');
  t.equals(sbcList.length, 1, 'Last SBC still in list');

  monitor.cleanup();
  t.end();
});

// =============================================================================
// Integration Tests with SBC Pinger
// =============================================================================

const mockConfig = {
  JAMBONES_SBCS: null,
  K8S: false,
  K8S_SBC_SIP_SERVICE_NAME: null,
  AWS_SNS_TOPIC_ARN: null,
  OPTIONS_PING_INTERVAL: 60000,
  AWS_REGION: null,
  NODE_ENV: 'test',
  JAMBONES_CLUSTER_ID: 'test',
  SBC_MAX_FAILED_PINGS: '3',
  SBC_HEALTH_CHECK_ENABLED: true,
  SBC_PING_TIMEOUT_MS: '1000'
};

const createMockSrf = () => ({
  request: sinon.stub(),
  locals: {
    dbHelpers: {
      removeFromSet: sinon.stub().resolves(),
      monitorSet: sinon.stub()
    },
    getFreeswitch: sinon.stub().returns({}),
    sessionTracker: { count: 0 },
    serviceUrl: 'http://test:3000'
  }
});

// CONSIG: SBC-HEALTH. The pinger starts one removeUnhealthySbc per flagged SBC without awaiting them
// (lib/utils/sbc-pinger.js removal pass), so the last-SBC check must hold for removals still in flight.
test('SBC Health Monitor - concurrent removals keep the last SBC', async (t) => {
  const logger = {info: () => {}, warn: () => {}, error: () => {}};
  const monitor = new SbcHealthMonitor(logger, {
    enabled: true,
    maxFailedPings: 1,
    preventLastSbcRemoval: true
  });
  const sbcList = ['10.0.0.1:5060', '10.0.0.2:5060'];
  const removedFromRedis = [];
  const removeFromSet = async(setName, sbc) => {
    await new Promise((resolve) => setImmediate(resolve));
    removedFromRedis.push(sbc);
  };

  for (const sbc of sbcList) monitor.onPingError(sbc, new Error('timeout'));
  const toRemove = monitor.getSbcsToRemove();
  t.equals(toRemove.length, 2, 'both SBCs are flagged');

  // same call pattern as the pinger's removal pass
  const results = await Promise.all(toRemove.map((sbc) => monitor.removeUnhealthySbc(sbc, sbcList, removeFromSet)));

  t.equals(sbcList.length, 1, 'one SBC is left in the local list');
  t.equals(removedFromRedis.length, 1, 'only one SBC was removed from the redis set');
  t.deepEquals(results.map((r) => r.reason).sort(), ['health_check_failure', 'last_sbc_protection'],
    'the second removal is refused by the last-SBC protection');
  monitor.cleanup();
  t.end();
});

// CONSIG: SBC-HEALTH. drachtio-srf emits the SBC's 200 OK in the same synchronous loop as the
// "request sent" callback when both arrive in one TCP chunk. The old `await srf.request()` attached the
// 'response' listener a microtask too late, so the 200 OK was lost and counted as a timeout.
test('SBC Health Monitor - sendPing counts a 200 OK that arrives in the same tick as the send', async(t) => {
  const Emitter = require('events');
  const warnings = [];
  const logger = {info: () => {}, warn: (m) => warnings.push(m), error: () => {}};
  const monitor = new SbcHealthMonitor(logger, {enabled: true, maxFailedPings: 3, timeoutMs: 50});
  const sbc = '10.0.113.100:5060';
  let sent;
  const srf = {
    request: (uri, opts, cb) => {
      sent = {uri, opts};
      const req = new Emitter();
      cb(null, req); // drachtio "response|<msgId>|OK" for the send ...
      req.emit('response', {status: 200}); // ... and the SIP 200 OK, parsed in the same loop
      return srf;
    }
  };

  // Seed one failure so a counted 200 OK shows up as a cleared counter.
  monitor.handleFailedPing(sbc, 'timeout');
  warnings.length = 0;

  await monitor.sendPing(srf, sbc, {'X-FS-Status': 'open'});
  t.equals(sent.uri, `sip:${sbc}`, 'OPTIONS sent to the SBC');
  t.equals(sent.opts.method, 'OPTIONS', 'method is OPTIONS');
  t.equals(sent.opts.headers['X-FS-Status'], 'open', 'headers passed through');
  await new Promise((r) => setTimeout(r, 100));
  t.equals(Object.keys(monitor.getHealthStatus()).length, 0, 'same-tick 200 OK counted as success');
  t.equals(monitor.pendingTimeouts.size, 0, 'no timeout left armed');
  t.equals(warnings.length, 0, 'no "failed ping (reason: timeout)" logged');

  // A send failure is counted once, and sendPing still resolves.
  const failing = {request: (uri, opts, cb) => cb(new Error('socket destroyed'))};
  await monitor.sendPing(failing, sbc, {});
  t.equals(monitor.healthTracker.get(sbc), 1, 'send error counted as one failure');
  t.equals(monitor.pendingTimeouts.size, 0, 'no timeout armed after a send error');

  monitor.cleanup();
  t.end();
});

// CONSIG: SBC-HEALTH-ROUND. With a ping interval shorter than the ping timeout, the next ping used to clear
// the previous ping's timeout without counting it, and a late reply cleared the next ping's timeout.
test('SBC Health Monitor - interval shorter than timeout: an unanswered ping still counts', async(t) => {
  const logger = {info: () => {}, warn: () => {}, error: () => {}};
  const monitor = new SbcHealthMonitor(logger, {enabled: true, maxFailedPings: 3, timeoutMs: 200});
  const sbc = '10.0.113.101:5060';

  // Three rounds 20 ms apart against a silent SBC: each new ping counts the unanswered previous one.
  for (let i = 0; i < 3; i++) {
    monitor.beforePing(sbc);
    await new Promise((r) => setTimeout(r, 20));
  }
  t.equals(monitor.healthTracker.get(sbc), 2, 'two unanswered pings counted before the third times out');
  await new Promise((r) => setTimeout(r, 250));
  t.deepEquals(monitor.getSbcsToRemove(), [sbc], 'third timeout reaches the threshold');
  t.equals(monitor.pendingTimeouts.size, 0, 'no timeout left armed');
  monitor.cleanup();
  t.end();
});

test('SBC Health Monitor - a late reply cannot clear the next ping\'s timeout', async(t) => {
  const logger = {info: () => {}, warn: () => {}, error: () => {}};
  const monitor = new SbcHealthMonitor(logger, {enabled: true, maxFailedPings: 3, timeoutMs: 50});
  const sbc = '10.0.113.102:5060';

  const first = monitor.beforePing(sbc);
  const second = monitor.beforePing(sbc); // previous ping unanswered: one failure
  t.equals(monitor.healthTracker.get(sbc), 1, 'unanswered first ping counted');
  monitor.onPingResponse(sbc, 200, first); // late reply to the first ping
  t.equals(monitor.pendingTimeouts.get(sbc), second, 'second ping\'s timeout still armed');
  t.equals(monitor.healthTracker.get(sbc), 1, 'late reply neither clears nor adds');
  await new Promise((r) => setTimeout(r, 100));
  t.equals(monitor.healthTracker.get(sbc), 2, 'second ping times out and is counted');

  // The healthy path is unchanged: a reply to the latest ping clears its timeout and the counter.
  const third = monitor.beforePing(sbc);
  monitor.onPingResponse(sbc, 200, third);
  t.equals(monitor.pendingTimeouts.size, 0, 'own reply clears its timeout');
  t.notOk(monitor.healthTracker.has(sbc), 'own reply clears the counter');
  await new Promise((r) => setTimeout(r, 100));
  t.notOk(monitor.healthTracker.has(sbc), 'nothing counted later');
  monitor.cleanup();
  t.end();
});

// CONSIG: SBC-HEALTH-CAP. The last SBC kept by protection keeps failing; its count stays at the threshold.
test('SBC Health Monitor - a kept last SBC\'s failure count is capped at the threshold', async(t) => {
  const warnings = [];
  const logger = {info: () => {}, warn: (m) => warnings.push(m), error: () => {}};
  const monitor = new SbcHealthMonitor(logger, {enabled: true, maxFailedPings: 3, timeoutMs: 50});
  const sbc = '10.0.113.103:5060';
  const sbcList = [sbc];
  const removeFromSet = sinon.stub().resolves();

  for (let i = 0; i < 6; i++) {
    monitor.handleFailedPing(sbc, 'timeout');
    const result = await monitor.removeUnhealthySbc(sbc, sbcList, removeFromSet);
    if (i >= 2) t.equals(result.reason, 'last_sbc_protection', `round ${i + 1}: kept as the last SBC`);
  }
  t.equals(monitor.healthTracker.get(sbc), 1003, 'count stays at the threshold (flagged)');
  t.deepEquals(monitor.getSbcsToRemove(), [sbc], 'still flagged for removal');
  const failLines = warnings.filter((m) => m.includes('failed ping'));
  t.equals(failLines.length, 6, 'every failure still logged');
  t.ok(failLines.slice(2).every((m) => m.includes('failed ping 3/3')), 'logged as 3/3, not 1004/3');
  t.ok(removeFromSet.notCalled, 'never removed');

  monitor.onPingResponse(sbc, 200);
  t.notOk(monitor.healthTracker.has(sbc), 'a success still clears it');
  monitor.cleanup();
  t.end();
});

test('SBC Pinger Integration - health monitor initialization', async (t) => {
  const mockLogger = {
    info: sinon.stub(),
    warn: sinon.stub(),
    error: sinon.stub()
  };

  // Mock the config require
  const Module = require('module');
  const originalRequire = Module.prototype.require;
  Module.prototype.require = function(...args) {
    if (args[0] === '../config') {
      return mockConfig;
    }
    return originalRequire.apply(this, args);
  };

  try {
    // Require the module after mocking
    const sbcPinger = require('../lib/utils/sbc-pinger')(mockLogger);
    
    t.ok(sbcPinger, 'SBC pinger module loaded successfully');
    t.ok(sbcPinger.healthMonitor, 'Health monitor exposed for debugging');
    t.equals(typeof sbcPinger.cleanup, 'function', 'Cleanup function available');
    
    // Cleanup
    if (sbcPinger.cleanup) {
      sbcPinger.cleanup();
    }
    
  } catch (err) {
    t.fail(`Failed to initialize SBC pinger with health monitoring: ${err.message}`);
  } finally {
    // Restore require
    Module.prototype.require = originalRequire;
  }

  t.end();
});

test('SBC Pinger Integration - configuration validation', async (t) => {
  const mockLogger = { info: () => {}, warn: () => {}, error: () => {} };

  // Test with disabled health monitoring
  const disabledConfig = {
    ...mockConfig,
    SBC_HEALTH_CHECK_ENABLED: false
  };

  const Module = require('module');
  const originalRequire = Module.prototype.require;
  Module.prototype.require = function(...args) {
    if (args[0] === '../config') {
      return disabledConfig;
    }
    return originalRequire.apply(this, args);
  };

  try {
    const sbcPinger = require('../lib/utils/sbc-pinger')(mockLogger);
    
    // Health monitor should still exist but be disabled
    if (sbcPinger.healthMonitor) {
      t.equals(sbcPinger.healthMonitor.enabled, false, 'Health monitoring properly disabled');
    }
    
    if (sbcPinger.cleanup) {
      sbcPinger.cleanup();
    }
    
  } catch (err) {
    t.fail(`Failed with disabled config: ${err.message}`);
  } finally {
    Module.prototype.require = originalRequire;
  }

  t.end();
});

test('SBC Pinger Integration - configuration edge cases', async (t) => {
  const mockLogger = { info: () => {}, warn: () => {}, error: () => {} };

  // Test with edge case configurations
  const edgeConfig = {
    ...mockConfig,
    SBC_MAX_FAILED_PINGS: 'invalid',  // Should fallback to default
    SBC_PING_TIMEOUT_MS: '0',         // Should fallback to default
    JAMBONES_CLUSTER_ID: ''           // Should fallback to 'default'
  };

  const Module = require('module');
  const originalRequire = Module.prototype.require;
  Module.prototype.require = function(...args) {
    if (args[0] === '../config') {
      return edgeConfig;
    }
    return originalRequire.apply(this, args);
  };

  try {
    const sbcPinger = require('../lib/utils/sbc-pinger')(mockLogger);
    
    t.ok(sbcPinger, 'SBC pinger handles invalid config gracefully');
    
    if (sbcPinger.cleanup) {
      sbcPinger.cleanup();
    }
    
  } catch (err) {
    t.fail(`Failed with edge case config: ${err.message}`);
  } finally {
    Module.prototype.require = originalRequire;
  }

  t.end();
});

// Cleanup test - ensures no resource leaks
test('Cleanup test - no resource leaks', (t) => {
  const logger = { info: () => {}, warn: () => {}, error: () => {} };
  
  const monitor = new SbcHealthMonitor(logger, {
    enabled: true,
    maxFailedPings: 1,
    timeoutMs: 100
  });

  // Create some timeouts
  monitor.beforePing('192.168.1.100:5060');
  monitor.beforePing('192.168.1.101:5060');
  
  // Cleanup should clear all timeouts
  const beforeCleanup = monitor.pendingTimeouts.size;
  monitor.cleanup();
  const afterCleanup = monitor.pendingTimeouts.size;
  
  t.ok(beforeCleanup > 0, 'Timeouts were created');
  t.equals(afterCleanup, 0, 'All timeouts cleared on cleanup');
  
  t.end();
}); 