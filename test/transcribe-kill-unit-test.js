// CONSIG: TRANSCRIBE-KILL. kill() on a transcribe task that never ran (mocked, no FreeSWITCH).
const test = require('tape');
const makeTask = require('../lib/tasks/make_task');

const noop = () => {};
const logger = {info: noop, debug: noop, error: noop, warn: noop, child: () => logger};

test('transcribe: kill before exec settles at once, with no unhandled rejection', async(t) => {
  const rejections = [];
  const onRejection = (reason) => rejections.push(reason);
  process.on('unhandledRejection', onRejection);
  const task = makeTask(logger, {transcribe: {transcriptionHook: '/t', recognizer: {vendor: 'google'}}});
  const cs = {stopSttLatencyVad: noop};
  const started = Date.now();
  await task.kill(cs);
  await new Promise((resolve) => setImmediate(resolve));
  process.off('unhandledRejection', onRejection);
  t.equal(rejections.length, 0, 'no unhandled rejection');
  t.ok(Date.now() - started < 1000, 'did not wait for a final transcript that cannot come');
  t.end();
});
