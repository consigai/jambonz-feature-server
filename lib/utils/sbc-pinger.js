const assert = require('assert');
const crypto = require('crypto');
const {LifeCycleEvents, FS_UUID_SET_NAME} = require('./constants');
const Emitter = require('events');
const noopLogger = {info: () => {}, error: () => {}};
const {
  JAMBONES_SBCS,
  K8S,
  K8S_SBC_SIP_SERVICE_NAME,
  AWS_SNS_TOPIC_ARN,
  OPTIONS_PING_INTERVAL,
  AWS_REGION,
  NODE_ENV,
  JAMBONES_CLUSTER_ID,
  SBC_MAX_FAILED_PINGS,
  SBC_HEALTH_CHECK_ENABLED,
  SBC_PING_TIMEOUT_MS,
} = require('../config');

// CONSIG: SBC-HEALTH. Everything in this file that mentions healthMonitor / SbcHealthMonitor / SBC_* is
// Consig's (see lib/utils/sbc-health-monitor.js and docs/SBC_HEALTH_MONITORING.md). Upstream pings
// each SBC with OPTIONS but never gives up on one that stops answering.
const SbcHealthMonitor = require('./sbc-health-monitor');

module.exports = (logger) => {
  logger = logger || noopLogger;
  let idxSbc = 0;
  let sbcs = [];

  // CONSIG: SBC-HEALTH. One monitor per pinger. preventLastSbcRemoval:true means the last SBC in the
  // list is never removed, even if it is dead: an empty list would stop every outbound call.
  // Initialize external health monitor
  const healthMonitor = new SbcHealthMonitor(logger, {
    enabled: SBC_HEALTH_CHECK_ENABLED,
    maxFailedPings: parseInt(SBC_MAX_FAILED_PINGS),
    timeoutMs: parseInt(SBC_PING_TIMEOUT_MS),
    clusterId: JAMBONES_CLUSTER_ID || 'default',
    preventLastSbcRemoval: true // Safety first
  });

  if (JAMBONES_SBCS) {
    sbcs = JAMBONES_SBCS
      .split(',')
      .map((sbc) => sbc.trim());
    assert.ok(sbcs.length, 'JAMBONES_SBCS env var is empty or misconfigured');
    logger.info({sbcs}, 'SBC inventory');
  }
  else if (K8S && K8S_SBC_SIP_SERVICE_NAME) {
    sbcs = [`${K8S_SBC_SIP_SERVICE_NAME}:5060`];
    logger.info({sbcs}, 'SBC inventory');
  }

  // listen for SNS lifecycle changes
  let lifecycleEmitter = new Emitter();
  let dryUpCalls = false;
  if (AWS_SNS_TOPIC_ARN && AWS_REGION) {

    (async function() {
      try {
        lifecycleEmitter = await require('./aws-sns-lifecycle')(logger);

        lifecycleEmitter
          .on('SubscriptionConfirmation', ({publicIp}) => {
            const {srf} = require('../..');
            srf.locals.publicIp = publicIp;
          })
          .on(LifeCycleEvents.ScaleIn, async() => {
            logger.info('AWS scale-in notification: begin drying up calls');
            dryUpCalls = true;
            lifecycleEmitter.operationalState = LifeCycleEvents.ScaleIn;

            const {srf} = require('../..');
            const {writeSystemAlerts} = srf.locals;
            if (writeSystemAlerts) {
              const {SystemState, FEATURE_SERVER} = require('./constants');
              await writeSystemAlerts({
                system_component: FEATURE_SERVER,
                state : SystemState.GracefulShutdownInProgress,
                fields : {
                  detail: `feature-server with process_id ${process.pid} shutdown in progress`,
                  host: srf.locals?.ipv4
                }
              });
            }
            pingProxies(srf);

            // if we have zero calls, we can complete the scale-in right
            setTimeout(() => {
              const calls = srf.locals.sessionTracker.count;
              if (calls === 0) {
                logger.info('scale-in can complete immediately as we have no calls in progress');
                lifecycleEmitter.completeScaleIn();
              }
              else {
                logger.info(`${calls} calls in progress; scale-in will complete when they are done`);
              }
            }, 5000);
          })
          .on(LifeCycleEvents.StandbyEnter, () => {
            dryUpCalls = true;
            const {srf} = require('../..');
            pingProxies(srf);

            logger.info('AWS enter pending state notification: begin drying up calls');
          })
          .on(LifeCycleEvents.StandbyExit, () => {
            dryUpCalls = false;
            const {srf} = require('../..');
            pingProxies(srf);

            logger.info('AWS enter pending state notification: re-enable calls');
          });
      } catch (err) {
        logger.error({err}, 'Failure creating SNS notifier, lifecycle events will be disabled');
      }
    })();
  }
  else if (K8S) {
    lifecycleEmitter.scaleIn = () => process.exit(0);
  }
  else {
    process.on('SIGUSR1', () => {
      logger.info('received SIGUSR1: begin drying up calls for scale-in');
      dryUpCalls = true;

      const {srf} = require('../..');
      const {writeSystemAlerts} = srf.locals;
      if (writeSystemAlerts) {
        const {SystemState, FEATURE_SERVER} = require('./constants');
        writeSystemAlerts({
          system_component: FEATURE_SERVER,
          state : SystemState.GracefulShutdownInProgress,
          fields : {
            detail: `feature-server with process_id ${process.pid} shutdown in progress`,
            host: srf.locals?.ipv4
          }
        });
      }
      pingProxies(srf);

      // Note: in response to SIGUSR1 we start drying up but do not exit when calls reach zero.
      // This is to allow external scripts that sent the signal to manage the lifecycle.
    });
  }


  async function pingProxies(srf) {
    if (NODE_ENV === 'test') return;

    for (const sbc of sbcs) {
      try {
        const ms = srf.locals.getFreeswitch();
        // CONSIG: SBC-HEALTH. Upstream does `const req = await srf.request({...})` and then attaches
        // req.on('response'). sendPing sends the same OPTIONS but attaches the listener and arms the
        // timeout inside the send callback, so a fast 200 OK is not lost (see sendPing in
        // sbc-health-monitor.js). Errors are logged and counted there.
        await healthMonitor.sendPing(srf, sbc, {
          'X-FS-Status': ms && !dryUpCalls ? 'open' : 'closed',
          'X-FS-Calls': srf.locals.sessionTracker.count,
          'X-FS-ServiceUrl': srf.locals.serviceUrl
        });
      } catch (err) {
        logger.error(err, `Error sending OPTIONS to ${sbc}`);
        healthMonitor.onPingError(sbc, err);
      }
    }

    // CONSIG: SBC-HEALTH. begin: removal pass. Runs once per ping round, after every SBC was pinged.
    // It also splices the dead SBC out of the local `sbcs` array that getSBC() rotates over, so a dead
    // SBC stops receiving calls on this feature server as well as in the shared redis set.
    // Process any SBCs that need to be removed due to health failures
    const sbcsToRemove = healthMonitor.getSbcsToRemove();
    if (sbcsToRemove.length > 0) {
      const {removeFromSet} = srf.locals.dbHelpers;
      for (const sbc of sbcsToRemove) {
        healthMonitor.removeUnhealthySbc(sbc, sbcs, removeFromSet)
          .catch((err) => logger.error({err}, 'Error removing unhealthy SBC'));
      }
    }
    // CONSIG: SBC-HEALTH. end: removal pass.
  }

  if (K8S) {
    setImmediate(() => {
      logger.info('disabling OPTIONS pings since we are running as a kubernetes service');
      const {srf} = require('../..');
      const {addToSet} = srf.locals.dbHelpers;
      const uuid = srf.locals.fsUUID = crypto.randomUUID();

      /* in case redis is restarted, re-insert our key every so often */
      setInterval(() => {
        // eslint-disable-next-line max-len
        addToSet(FS_UUID_SET_NAME, uuid).catch((err) => logger.info({err}, `Error adding ${uuid} to set ${FS_UUID_SET_NAME}`));
      }, 30000);
      // eslint-disable-next-line max-len
      addToSet(FS_UUID_SET_NAME, uuid).catch((err) => logger.info({err}, `Error adding ${uuid} to set ${FS_UUID_SET_NAME}`));
    });
  }
  else {
    // OPTIONS ping the SBCs from each feature server every 60 seconds
    setInterval(() => {
      const {srf} = require('../..');
      pingProxies(srf);
    }, OPTIONS_PING_INTERVAL);

    // initial ping once we are up
    setTimeout(async() => {

      // if SBCs are auto-scaling, monitor them as they come and go
      const {srf} = require('../..');
      if (!JAMBONES_SBCS) {
        const {monitorSet} = srf.locals.dbHelpers;
        const setName = `${(JAMBONES_CLUSTER_ID || 'default')}:active-sip`;
        await monitorSet(setName, 10, (members) => {
          sbcs = members;
          logger.info(`sbc-pinger: SBC roster has changed, list of active SBCs is now ${sbcs}`);
        });
      }

      pingProxies(srf);
    }, 1000);
  }

  return {
    lifecycleEmitter,
    getSBC: () => sbcs[idxSbc++ % sbcs.length],
    // CONSIG: SBC-HEALTH. The next two members are additions to upstream's returned object.
    healthMonitor, // Expose for debugging/monitoring
    cleanup: () => healthMonitor.cleanup()
  };
};

