// CONSIG: BEEP-DETECT. Unit tests for lib/utils/beep-utils.js (mocked endpoint, no FreeSWITCH).
const test = require('tape');
const Emitter = require('events');
const {AvmdEvents} = require('../lib/utils/constants.json');

const noop = () => {};
const logger = {info: noop, debug: noop, error: noop};

let n = 0;
const makeCall = () => ({callSid: `beep-test-${++n}`});

const makeEp = ({failStop = false} = {}) => {
  const ep = new Emitter();
  ep.connected = true;
  ep.executed = [];
  ep.addCustomEventListener = (evt, fn) => ep.on(evt, fn);
  ep.removeCustomEventListener = (evt) => ep.removeAllListeners(evt);
  ep.execute = async(app) => {
    ep.executed.push(app);
    if (app === 'avmd_stop' && failStop) throw new Error('avmd_stop failed');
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
