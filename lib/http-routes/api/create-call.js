const router = require('express').Router();
const makeTask = require('../../tasks/make_task');
const RestCallSession = require('../../session/rest-call-session');
const CallInfo = require('../../session/call-info');
const {CallDirection, CallStatus} = require('../../utils/constants');
const crypto = require('crypto');
const SipError = require('drachtio-srf').SipError;
const { validationResult, body } = require('express-validator');
const { validate } = require('@jambonz/verb-specifications');
const sysError = require('./error');
const HttpRequestor = require('../../utils/http-requestor');
const WsRequestor = require('../../utils/ws-requestor');
const RootSpan = require('../../utils/call-tracer');
const dbUtils = require('../../utils/db-utils');
const { decrypt } = require('../../utils/encrypt-decrypt');
const { mergeSdpMedia, extractSdpMedia, removeVideoSdp } = require('../../utils/sdp-utils');
const { createCallSchema, customSanitizeFunction } = require('../schemas/create-call');
const { selectHostPort } = require('../../utils/network');
const { JAMBONES_DIAL_SBC_FOR_REGISTERED_USER } = require('../../config');
const { createMediaEndpoint } = require('../../utils/media-endpoint');
const { DbErrorBadRequest } = require('../utils/errors');

const removeNullProperties = (obj) => (Object.keys(obj).forEach((key) => obj[key] === null && delete obj[key]), obj);
const removeNulls = (req, res, next) => {
  req.body = removeNullProperties(req.body);
  next();
};

router.post('/',
  removeNulls,
  createCallSchema,
  body('tag').custom((value) => {
    if (value) {
      customSanitizeFunction(value);
    }
    return true;
  }),
  async(req, res) => {
    const {logger} = req.app.locals;
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      logger.info({errors: errors.array()}, 'POST /Calls: validation errors');
      return res.status(400).json({ errors: errors.array() });
    }
    const accountSid = req.body.account_sid;
    const {srf} = require('../../..');

    const app_json = req.body['app_json'];
    try {
    // app_json is created only by api-server.
      if (app_json) {
        // if available, delete from req before creating task
        delete req.body.app_json;
        // validate possible app_json via verb-specifications
        validate(logger, JSON.parse(app_json));
      }
    } catch (err) {
      logger.debug({ err }, `invalid app_json: ${err.message}`);
    }

    logger.debug({body: req.body}, 'got createCall request');
    try {
      let uri, cs, to;

      // CONSIG: EARLY-TRANSCRIBE / EARLY-RECORD. `transcribe` and `recordEarlyMedia` are Consig request
      // fields; the verb validator rejects unknown rest:dial properties, so they are removed here and
      // read later from req.body.
      // do not pass non-rest:dial fields to the verb engine
      // eslint-disable-next-line no-unused-vars
      const { transcribe: _tx, recordEarlyMedia: _rem, ...restDialBody } = req.body;
      const restDial = makeTask(logger, { 'rest:dial': restDialBody });
      restDial.appJson = app_json;

      const {lookupAccountDetails, lookupCarrierByPhoneNumber, lookupCarrier} = dbUtils(logger, srf);
      const {
        lookupAppBySid
      }  = srf.locals.dbHelpers;
      const {getSBC} = srf.locals;
      let sbcAddress = getSBC();
      if (!sbcAddress) throw new Error('no available SBCs for outbound call creation');
      const target = restDial.to;
      const opts = {
        callingNumber: restDial.from,
        ...(restDial.callerName && {callingName: restDial.callerName}),
        headers: req.body.headers || {}
      };


      const {lookupTeamsByAccount, lookupAccountBySid} = srf.locals.dbHelpers;
      const account = await lookupAccountBySid(req.body.account_sid);
      const accountInfo = await lookupAccountDetails(req.body.account_sid);
      const callSid = crypto.randomUUID();
      const application = req.body.application_sid ? await lookupAppBySid(req.body.application_sid) : null;
      const record_all_calls = account.record_all_calls || (application && application.record_all_calls);
      const recordOutputFormat = account.record_format || 'mp3';
      const rootSpan = new RootSpan('rest-call', {
        callSid,
        accountSid,
        ...(req.body?.application_sid && {'X-Application-Sid': req.body.application_sid})
      });

      opts.headers = {
        ...opts.headers,
        'X-Jambonz-Routing': target.type,
        'X-Jambonz-FS-UUID': srf.locals.fsUUID,
        'X-Call-Sid': callSid,
        'X-Account-Sid': accountSid,
        'X-Trace-ID': rootSpan.traceId,
        ...(req.body?.application_sid && {'X-Application-Sid': req.body.application_sid}),
        ...(restDial.fromHost && {'X-Preferred-From-Host': restDial.fromHost}),
        ...(record_all_calls && {'X-Record-All-Calls': recordOutputFormat}),
        ...(target.proxy && {'X-SIP-Proxy': target.proxy}),
        ...target.headers
      };

      switch (target.type) {
        case 'phone':
        case 'teams':
          uri = `sip:${target.number}@${sbcAddress}`;
          to = target.number;
          if ('teams' === target.type) {
            const obj = await lookupTeamsByAccount(accountSid);
            if (!obj) throw new Error('dial to ms teams not allowed; account must first be configured with teams info');
            Object.assign(opts.headers, {
              'X-MS-Teams-FQDN': obj.ms_teams_fqdn,
              'X-MS-Teams-Tenant-FQDN': target.tenant || obj.tenant_fqdn
            });
            if (target.vmail === true) uri = `${uri};opaque=app:voicemail`;
          }
          break;
        case 'user':
          let targetName = target.name;
          if (!targetName.includes('@')) {
            if (!account.sip_realm) {
              throw new DbErrorBadRequest('no sip realm configured for account');
            }
            logger.debug(`appending sip realm ${account.sip_realm} to target name ${targetName}`);
            targetName = `${targetName}@${account.sip_realm}`;
          }
          uri = `sip:${targetName}`;
          to = targetName;
          if (target.overrideTo) {
            Object.assign(opts.headers, {
              'X-Override-To': target.overrideTo
            });
          }
          break;
        case 'sip':
          uri = target.sipUri;
          to = uri;
          break;
      }

      if (target.type === 'phone' && target.trunk) {
        const voip_carrier_sid = await lookupCarrier(req.body.account_sid, target.trunk);
        logger.info(
          `createCall: selected ${voip_carrier_sid} for requested carrier: ${target.trunk || 'unspecified'})`);
        if (voip_carrier_sid) {
          opts.headers['X-Requested-Carrier-Sid'] = voip_carrier_sid;
        }
      }

      // find handling sbc sip for called user
      if (JAMBONES_DIAL_SBC_FOR_REGISTERED_USER && target.type === 'user') {
        const { registrar}  = srf.locals.dbHelpers;
        const reg = await registrar.query(target.name);
        if (reg) {
          sbcAddress = selectHostPort(logger, reg.sbcAddress, 'tcp')[1];
        }
        //sbc outbound return 404 Notfound to handle case called user is not reigstered.
      }

      /**
     * trunk isn't specified,
     * check if from-number matches any existing numbers on Jambonz
     *  */
      const { lookupLcrByAccount}  = srf.locals.dbHelpers;
      const lcrs = await lookupLcrByAccount(req.body.account_sid);
      if (target.type === 'phone' && !target.trunk && lcrs.length == 0) {
        const str = restDial.from || '';
        const callingNumber = str.startsWith('+') ? str.substring(1) : str;
        const voip_carrier_sid = await lookupCarrierByPhoneNumber(req.body.account_sid, callingNumber);
        logger.info(
          `createCall: selected ${voip_carrier_sid} for requested phone number: ${callingNumber || 'unspecified'})`);
        if (voip_carrier_sid) {
          opts.headers['X-Requested-Carrier-Sid'] = voip_carrier_sid;
        }
      }

      /* create endpoint for outdial */
      const ep = await createMediaEndpoint(srf, logger);
      logger.debug(`createCall: successfully allocated endpoint, sending INVITE to ${sbcAddress}`);

      /* launch outdial */
      let sdp, sipLogger;
      // CONSIG: EARLY-TRANSCRIBE. begin early-media-state. The three variables below track the
      // early-media transcribe task so it can be killed when the call is answered (200 OK).
      let earlyFeaturesStarted = false;
      let earlyMediaTranscribeTask = null;
      let earlyMediaTranscribeOnStatus = null;
      let outdialFailed = false;
      // TaskTranscribe.kill is async: the try/catch blocks around it cannot catch its rejection.
      const logEarlyKillError = (err) => logger.info({err, callSid: cs?.callSid},
        'early-media transcribe: error killing task');
      // CONSIG: end early-media-state.
      let dualEp;
      let localSdp = ep.local.sdp;

      if (req.body.dual_streams) {
        dualEp = await createMediaEndpoint(srf, logger);
        localSdp = mergeSdpMedia(localSdp, dualEp.local.sdp);
      }
      if (process.env.JAMBONES_VIDEO_CALLS_ENABLED_IN_FS) {
        logger.debug('createCall: removing video sdp');
        localSdp = removeVideoSdp(localSdp);
        ep.modify(localSdp);
      }
      const connectStream = async(remoteSdp) => {
        if (remoteSdp !== sdp) {
          sdp = remoteSdp;
          if (req.body.dual_streams) {
            const [sdpLegA, sdpLebB] = extractSdpMedia(remoteSdp);

            await ep.modify(sdpLegA);
            await dualEp.modify(sdpLebB);
            await ep.bridge(dualEp);
          } else {
            ep.modify(sdp);
          }
          // CONSIG: EARLY-TRANSCRIBE / EARLY-RECORD. begin early-media-in-connectStream. connectStream runs
          // when early media first connects and again on answer. The first run starts the early-media
          // transcribe task and, if recordEarlyMedia is true, the background record. Any run after
          // answer kills the transcribe task, so the application's own transcribe verb is the only one left.
          // Order matters: the callStatusChange listener is registered BEFORE the task executes, or an
          // answer that arrives in between would leave the task running.
          // If call is now answered and we have an active early-media transcription task, kill it
          // This handles the case where connectStream is called again after the call answers (200 OK)
          // Note: cs.dlg may not be set yet if called from cbProvisional, but cs.callInfo.sipStatus should be updated
          const callNowAnswered = cs.dlg || (cs.callInfo && cs.callInfo.sipStatus === 200);
          if (callNowAnswered && earlyMediaTranscribeTask && earlyFeaturesStarted) {
            logger.debug({callSid: cs.callSid},
              'early-media transcribe: call answered, killing active early-media transcription task');
            try {
              earlyMediaTranscribeTask.kill(cs).catch(logEarlyKillError);
              if (earlyMediaTranscribeOnStatus) {
                cs.off('callStatusChange', earlyMediaTranscribeOnStatus);
                earlyMediaTranscribeOnStatus = null;
              }
              earlyMediaTranscribeTask = null;
              logger.debug({callSid: cs.callSid},
                'early-media transcribe: task killed on call answer');
            } catch (e) {
              logger.info({err: e, callSid: cs.callSid},
                'early-media transcribe: error killing task on call answer');
            }
          }
          // initialize early-media features once when SDP first connects
          if (!earlyFeaturesStarted) {
            earlyFeaturesStarted = true;
            try {
              // Early-media transcription (default enabled if transcribe provided)
              const tx = req.body.transcribe;
              if (tx && (tx.earlyMedia === true || typeof tx.earlyMedia === 'undefined')) {
                if (typeof tx !== 'object' || Array.isArray(tx)) {
                  logger.info({tx}, 'early-media: transcribe payload is not an object, skipping');
                } else {
                  // remove non-verb control fields before creating the task
                  // eslint-disable-next-line no-unused-vars
                  const { stopOnAnswer, earlyMedia, ...txVerb } = tx;
                  const task = makeTask(logger, { transcribe: txVerb });
                  earlyMediaTranscribeTask = task;
                  const resources = await cs._evaluatePreconditions(task);
                  // attach tracing context for the early-media task
                  const {span, ctx} = cs.rootSpan.startChildSpan(`earlymedia-transcribe:${task.summary}`);
                  task.span = span;
                  task.ctx = ctx;

                  // Stop STT on 200 OK by default unless stopOnAnswer is explicitly false
                  // Register listener BEFORE executing task to avoid race condition where
                  // call is already answered (200 OK) before listener is registered
                  const shouldStopOnAnswer = stopOnAnswer !== false;
                  let callAlreadyAnswered = false;
                  // CONSIG: EARLY-TRANSCRIBE. The outdial failed while the preconditions above were awaited
                  // and the catch below killed the task: register no listener and do not start it.
                  const taskKilled = outdialFailed;
                  if (taskKilled) {
                    logger.debug({callSid: cs.callSid},
                      'early-media transcribe: task killed before it started, not executing it');
                  } else if (shouldStopOnAnswer) {
                    logger.debug({callSid: cs.callSid},
                      'early-media transcribe: registering callStatusChange listener (stopOnAnswer enabled)');
                    earlyMediaTranscribeOnStatus = ({sipStatus}) => {
                      if (sipStatus === 200) {
                        logger.debug({callSid: cs.callSid},
                          'early-media transcribe: call answered (200 OK), killing transcribe task');
                        try {
                          if (earlyMediaTranscribeTask) {
                            earlyMediaTranscribeTask.kill(cs).catch(logEarlyKillError);
                            logger.debug({callSid: cs.callSid},
                              'early-media transcribe: task killed successfully');
                          }
                        } catch (e) {
                          logger.info({err: e, callSid: cs.callSid},
                            'early-media transcribe: error killing task on call answer');
                        }
                        if (earlyMediaTranscribeOnStatus) {
                          cs.off('callStatusChange', earlyMediaTranscribeOnStatus);
                          earlyMediaTranscribeOnStatus = null;
                        }
                        earlyMediaTranscribeTask = null;
                      }
                    };
                    cs.on('callStatusChange', earlyMediaTranscribeOnStatus);
                    // Check if call is already answered (race condition fix)
                    // For outbound calls, dlg exists when call is answered
                    callAlreadyAnswered = cs.dlg ||
                      (cs.callInfo && cs.callInfo.sipStatus === 200);
                    if (callAlreadyAnswered) {
                      logger.info({
                        callSid: cs.callSid,
                        hasDlg: !!cs.dlg,
                        callInfoSipStatus: cs.callInfo?.sipStatus
                      },
                      'early-media transcribe: call already answered when setting up listener, skipping execution');
                      try {
                        if (earlyMediaTranscribeTask) {
                          earlyMediaTranscribeTask.kill(cs).catch(logEarlyKillError);
                        }
                        if (earlyMediaTranscribeOnStatus) {
                          cs.off('callStatusChange', earlyMediaTranscribeOnStatus);
                          earlyMediaTranscribeOnStatus = null;
                        }
                        span.end();
                        logger.debug({callSid: cs.callSid},
                          'early-media transcribe: task killed, listener removed (call already answered)');
                      } catch (e) {
                        logger.info({err: e, callSid: cs.callSid},
                          'early-media transcribe: error killing task (call already answered)');
                      }
                      earlyMediaTranscribeTask = null;
                    } else {
                      logger.debug({callSid: cs.callSid},
                        'early-media transcribe: call not yet answered, will execute task and wait for answer event');
                    }
                  } else {
                    logger.debug({callSid: cs.callSid},
                      'early-media transcribe: stopOnAnswer disabled, task will continue after call answer');
                  }

                  // Only execute task if call is not already answered
                  if (taskKilled) {
                    span.end();
                  } else if (!callAlreadyAnswered) {
                    logger.debug({callSid: cs.callSid}, 'early-media transcribe: executing task');
                    task.exec(cs, resources)
                      .then(() => {
                        try { span.end(); } catch (e) {}
                        logger.debug({callSid: cs.callSid},
                          'early-media transcribe: task execution completed');
                        return null;
                      })
                      .catch((err) => logger.info({err, callSid: cs.callSid},
                        'early-media transcribe task error'));
                  } else {
                    logger.debug({callSid: cs.callSid},
                      'early-media transcribe: task execution skipped (call already answered)');
                  }
                }
              }

              // Early-media recording: strictly gated by recordEarlyMedia flag
              if (req.body.recordEarlyMedia === true) {
                try {
                  // force background record task to start immediately (even if account flag is off)
                  cs.backgroundTaskManager.newTask('record');
                } catch (err) {
                  logger.info({err}, 'error starting early-media recording');
                }
              }
            } catch (err) {
              logger.info({err}, 'error initializing early-media features');
            }
          }
          // CONSIG: end early-media-in-connectStream.
          return true;
        }
        return false;
      };
      Object.assign(opts, {
        proxy: `sip:${sbcAddress}`,
        localSdp
      });
      if (target.auth) opts.auth = target.auth;


      /**
     * create our application object -
     * we merge the inbound call application,
     * with the provided app params from the request body
     */
      try {
        if (application?.env_vars && Object.keys(application.env_vars).length > 0) {
          restDial.env_vars = JSON.parse(decrypt(application.env_vars));
        }
      } catch (err) {
        logger.info({err}, 'Unable to set env_vars');
      }
      const app = {
        ...application,
        ...req.body
      };

      /**
     * attach our requestor and notifier objects
     * these will be used for all http requests we make during this call
     */
      if ('WS' === app.call_hook?.method || /^wss?:/.test(app.call_hook.url)) {
        logger.debug({call_hook: app.call_hook}, 'creating websocket for call hook');
        app.requestor = new WsRequestor(logger, account.account_sid, app.call_hook, account.webhook_secret) ;
        // CONSIG: EARLY-TRANSCRIBE. Early-media transcripts can reach the websocket hook before the call
        // has a sid on the requestor; set it now.
        // ensure top-level call_sid is available immediately for early-media hooks
        try { app.requestor.call_sid = callSid; } catch (e) {}
        app.requestor.service_provider_sid = account.service_provider_sid;
        if (app.call_hook.url === app.call_status_hook?.url  || !app.call_status_hook?.url) {
          logger.debug('reusing websocket for call status hook');
          app.notifier = app.requestor;
          app.call_status_hook = app.call_hook;
        }
      }
      else {
        logger.debug({call_hook: app.call_hook}, 'creating http client for call hook');
        app.requestor = new HttpRequestor(logger, account.account_sid, app.call_hook, account.webhook_secret);
        app.requestor.service_provider_sid = account.service_provider_sid;
      }
      if (!app.notifier && app.call_status_hook) {
        app.notifier = new HttpRequestor(logger, account.account_sid, app.call_status_hook, account.webhook_secret);
        app.notifier.service_provider_sid = account.service_provider_sid;
        logger.debug({call_status_hook: app.call_status_hook}, 'creating http client for call status hook');
      }
      else if (!app.notifier) {
        logger.debug('creating null call status hook');
        app.notifier = {request: () => {}, close: () => {}};
      }
      // CONSIG: EARLY-TRANSCRIBE. Same reason as the requestor call_sid above.
      // if notifier is a websocket too (when re-used), make sure it has call_sid set as well
      try { if (app.notifier && app.notifier.call_sid === undefined) app.notifier.call_sid = callSid; } catch (e) {}

      /* now launch the outdial */
      try {
        const dlg = await srf.createUAC(uri, {...opts,  followRedirects: true, keepUriOnRedirect: true}, {
          cbRequest: (err, inviteReq) => {
          /* in case of 302 redirect, this gets called twice, ignore the second
              except to update the req so that it can later be canceled if need be
          */
            if (res.headersSent) {
              logger.info(`create-call: got redirect, updating request to new call-id ${req.get('Call-ID')}`);
              if (cs) cs.req = inviteReq;
              return;
            }

            if (err) {
              logger.error(err, 'createCall Error creating call');
              res.status(500).send('Call Failure');
              return;
            }
            inviteReq.srf = srf;
            inviteReq.locals = {
              ...(inviteReq || {}),
              callSid,
              application_sid: app.application_sid
            };
            /* ok our outbound INVITE is in flight */

            const tasks = [restDial];
            sipLogger = logger.child({
              callSid,
              callId: inviteReq.get('Call-ID'),
              accountSid,
              traceId: rootSpan.traceId
            }, {
              ...(account.enable_debug_log && {level: 'debug'})
            });
            app.requestor.logger = app.notifier.logger = restDial.logger = sipLogger;
            const callInfo = new CallInfo({
              direction: CallDirection.Outbound,
              req: inviteReq,
              to,
              tag: app.tag,
              callSid,
              accountSid: req.body.account_sid,
              applicationSid: app.application_sid,
              traceId: rootSpan.traceId
            });
            cs = new RestCallSession({
              logger: sipLogger,
              application: app,
              srf,
              req: inviteReq,
              ep,
              ep2: dualEp,
              tasks,
              callInfo,
              accountInfo,
              rootSpan
            });
            cs.exec(req);

            res.status(201).json({sid: cs.callSid, callId: inviteReq.get('Call-ID')});

            sipLogger.info({sid: cs.callSid, callId: inviteReq.get('Call-ID')},
              `outbound REST call attempt to ${JSON.stringify(target)} has been sent`);
          },
          cbProvisional: (prov) => {
            const callStatus = prov.body ? CallStatus.EarlyMedia : CallStatus.Ringing;
            // Update call-id for sbc outbound INVITE
            cs.callInfo.sbcCallid = prov.get('X-CID');
            if ([180, 183].includes(prov.status) && prov.body) connectStream(prov.body);
            restDial.emit('callStatus', prov.status, !!prov.body);
            cs.emit('callStatusChange', {callStatus, sipStatus: prov.status, msg: prov});
          }
        });
        connectStream(dlg.remote.sdp);
        // CONSIG: EARLY-TRANSCRIBE. Belt and braces: kill the early-media transcribe task at 200 OK even if
        // connectStream did not (the callStatusChange listener and connectStream both do this).
        // Ensure early-media transcription is killed when call answers
        if (earlyMediaTranscribeTask) {
          logger.debug({callSid: cs.callSid},
            'early-media transcribe: call answered (200 OK), killing active early-media transcription task');
          try {
            earlyMediaTranscribeTask.kill(cs).catch(logEarlyKillError);
            if (earlyMediaTranscribeOnStatus) {
              cs.off('callStatusChange', earlyMediaTranscribeOnStatus);
              earlyMediaTranscribeOnStatus = null;
            }
            earlyMediaTranscribeTask = null;
            logger.debug({callSid: cs.callSid},
              'early-media transcribe: task killed on call answer (200 OK)');
          } catch (e) {
            logger.info({err: e, callSid: cs.callSid},
              'early-media transcribe: error killing task on call answer (200 OK)');
          }
        }

        /* ensure sbcCallid is set even if no provisional response was received */
        if (!cs.callInfo.sbcCallid && dlg.res.has('X-CID')) {
          cs.callInfo.sbcCallid = dlg.res.get('X-CID');
        }

        cs.emit('callStatusChange', {
          callStatus: CallStatus.InProgress,
          sipStatus: 200,
          sipReason: 'OK',
          msg: dlg.res
        });
        restDial.emit('callStatus', 200);
        restDial.emit('connect', dlg);
      }
      catch (err) {
        let callStatus = CallStatus.Failed;
        if (err instanceof SipError) {
          if ([486, 603].includes(err.status)) callStatus = CallStatus.Busy;
          else if (487 === err.status) callStatus = CallStatus.NoAnswer;
          if (sipLogger) sipLogger.info(`REST outdial failed with ${err.status}`);
          else console.log(`REST outdial failed with ${err.status}`);
          if (cs) cs.emit('callStatusChange', {
            callStatus,
            sipStatus: err.status,
            sipReason: err.reason,
            msg: err.res
          });
          cs.callGone = true;
        }
        else {
          if (cs) cs.emit('callStatusChange', {
            callStatus,
            sipStatus: 500,
            sipReason: 'Internal Server Error'
          });
          if (sipLogger) sipLogger.error({err}, 'REST outdial failed');
          else console.error(err);
        }
        // CONSIG: EARLY-TRANSCRIBE. The outdial failed (busy, no answer, 487): stop the early-media
        // transcribe task and drop its listener. The kill makes its exec() return, which ends its span;
        // a task still awaiting its preconditions sees the kill in connectStream and never starts.
        outdialFailed = true;
        if (cs && earlyMediaTranscribeOnStatus) {
          cs.off('callStatusChange', earlyMediaTranscribeOnStatus);
          earlyMediaTranscribeOnStatus = null;
        }
        if (cs && earlyMediaTranscribeTask) {
          earlyMediaTranscribeTask.kill(cs).catch(logEarlyKillError);
          earlyMediaTranscribeTask = null;
        }
        ep.destroy();
        if (dualEp) {
          dualEp.destroy();
        }
        setTimeout(restDial.kill.bind(restDial, cs), 5000);
      }
    } catch (err) {
      sysError(logger, res, err);
    }
  });

module.exports = router;
