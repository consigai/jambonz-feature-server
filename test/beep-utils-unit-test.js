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
