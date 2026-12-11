// CONSIG: BEEP-DETECT. Tests for lib/utils/beep-utils.js.
const test = require('tape');

const makeLogger = () => {
  const lines = [];
  const log = (...args) => lines.push(args);
  return {logger: {info: log, debug: log, error: log, warn: log}, lines};
};

test('beep-utils: a failed avmd_stop is logged, not an unhandled rejection', async(t) => {
  const {logger, lines} = makeLogger();
  const {stopBeep} = require('../lib/utils/beep-utils')(logger);
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  const ep = {
    connected: true,
    execute: () => Promise.reject(new Error('avmd_stop failed')),
    removeCustomEventListener: () => {}
  };
  stopBeep({callSid: 'beep-test-1'}, ep);
  await new Promise((resolve) => setTimeout(resolve, 20));
  process.removeListener('unhandledRejection', onUnhandled);
  t.equal(unhandled.length, 0, 'no unhandled rejection');
  t.ok(lines.some((args) => args.includes('Error stopping avmd')), 'error logged');
  t.end();
});

test('beep-utils: event sequence numbers compare as numbers, not strings', async(t) => {
  const {logger} = makeLogger();
  const {startBeep} = require('../lib/utils/beep-utils')(logger);
  let handler;
  const ep = {
    connected: true,
    addCustomEventListener: (evt, fn) => { handler = fn; },
    removeCustomEventListener: () => {},
    execute: () => Promise.resolve()
  };
  const task = {beep: {lastEvent: 0}, data: {beep: {sticky: true}}, beeps: [], emit(name, evt) { this.beeps.push(evt); }};
  const cs = {callSid: 'beep-test-2'};
  await startBeep(cs, ep, task);
  const fsEvent = (seq) => ({getHeader: (h) => ({'Event-Sequence': seq, 'Frequency': '1000', 'Frequency-variance': '1'})[h]});
  handler({}, fsEvent('9999'));
  handler({}, fsEvent('10000'));
  handler({}, fsEvent('10000'));
  t.equal(task.beeps.length, 2, 'the beep after the sequence gained a digit is sent, the duplicate is not');
  t.end();
});
