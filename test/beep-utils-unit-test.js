// CONSIG: BEEP-DETECT. Unit tests for lib/utils/beep-utils.js (mocked endpoint, no FreeSWITCH).
const test = require('tape');
const Emitter = require('events');
const {AvmdEvents} = require('../lib/utils/constants.json');

const noop = () => {};
const logger = {info: noop, debug: noop, error: noop};

let n = 0;
const makeCall = () => ({callSid: `beep-test-${++n}`});

const makeEp = ({failStop = false, failStart = false} = {}) => {
  const ep = new Emitter();
  ep.connected = true;
  ep.executed = [];
  ep.addCustomEventListener = (evt, fn) => ep.on(evt, fn);
  ep.removeCustomEventListener = (evt, fn) => (fn ? ep.removeListener(evt, fn) : ep.removeAllListeners(evt));
  ep.execute = async(app) => {
    ep.executed.push(app);
    if (app === 'avmd_stop' && failStop) throw new Error('avmd_stop failed');
    if (app === 'avmd_start' && failStart) throw new Error('avmd_start failed');
  };
  return ep;
};

const makeTask = (beep = {}) => {
  const task = new Emitter();
  task.data = {beep: {actionHook: '/beep', ...beep}};
  task.beep = {lastEvent: 0};
  return task;
};

const fsEvent = (seq) => ({
  getHeader: (name) => ({'Event-Sequence': String(seq), 'Frequency': '1000.4', 'Frequency-variance': '2.2'}[name])
});

test('beep-utils: a failed avmd_stop is logged, not an unhandled rejection', async(t) => {
  const logged = [];
  const {startBeep, stopBeep} = require('../lib/utils/beep-utils')({
    ...logger, info: (...args) => logged.push(args)
  });
  const rejections = [];
  const onRejection = (reason) => rejections.push(reason);
  process.on('unhandledRejection', onRejection);

  const cs = makeCall();
  const ep = makeEp({failStop: true});
  await startBeep(cs, ep, makeTask());
  stopBeep(cs, ep);
  await new Promise((resolve) => setTimeout(resolve, 20));
  process.removeListener('unhandledRejection', onRejection);

  t.deepEqual(ep.executed, ['avmd_start', 'avmd_stop'], 'avmd_stop was sent');
  t.equal(rejections.length, 0, 'no unhandled rejection');
  t.ok(logged.some(([, msg]) => msg === 'Error stopping avmd'), 'the avmd_stop error is logged');
  t.end();
});

test('beep-utils: a sticky detector keeps reporting when Event-Sequence gains a digit', async(t) => {
  const {startBeep} = require('../lib/utils/beep-utils')(logger);
  const cs = makeCall();
  const ep = makeEp();
  const task = makeTask({sticky: true});
  const beeps = [];
  task.on('beep', (evt) => beeps.push(evt));

  await startBeep(cs, ep, task);
  ep.emit(AvmdEvents.Beep, {}, fsEvent(99998));
  ep.emit(AvmdEvents.Beep, {}, fsEvent(99998));
  ep.emit(AvmdEvents.Beep, {}, fsEvent(100001));
  ep.emit(AvmdEvents.Beep, {}, fsEvent(100001));

  t.equal(beeps.length, 2, 'the duplicate of each event is dropped and the 6-digit sequence is not');
  t.deepEqual(beeps[0], {type: 'amd_tone_detected', frequency: 1000, variance: 2}, 'beep payload');
  t.end();
});

test('beep-utils: a failed avmd_start detaches its handler and lets the call start again', async(t) => {
  const {startBeep} = require('../lib/utils/beep-utils')(logger);
  const cs = makeCall();
  const ep = makeEp({failStart: true});
  const other = () => {};
  ep.on(AvmdEvents.Beep, other);

  await startBeep(cs, ep, makeTask());
  t.deepEqual(ep.listeners(AvmdEvents.Beep), [other], 'only the failed start\'s handler is removed');

  ep.execute = async(app) => { ep.executed.push(app); };
  await startBeep(cs, ep, makeTask());
  t.deepEqual(ep.executed, ['avmd_start', 'avmd_start'], 'a second start is not refused as already active');
  t.equal(ep.listenerCount(AvmdEvents.Beep), 2, 'the second start attached its handler');
  t.end();
});

test('beep-utils: the active-detector state belongs to the call session, not its callSid', async(t) => {
  const {startBeep, stopBeep} = require('../lib/utils/beep-utils')(logger);
  const cs = makeCall();
  const ep = makeEp();
  await startBeep(cs, ep, makeTask());
  await startBeep(cs, ep, makeTask());
  t.deepEqual(ep.executed, ['avmd_start'], 'one detector per call session');

  // A call that ends without stopBeep: a later session object is not blocked by the old one.
  const later = {callSid: cs.callSid};
  const ep2 = makeEp();
  await startBeep(later, ep2, makeTask());
  t.deepEqual(ep2.executed, ['avmd_start'], 'a new session starts its own detector');
  stopBeep(later, ep2);
  t.end();
});
