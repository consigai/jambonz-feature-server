// CONSIG: LOG-PHI. Transcripts and the app's verbs (say text) must never be logged above debug.
const test = require('tape');
const fs = require('fs');
const path = require('path');
const makeTask = require('../lib/tasks/make_task');

const captureLogger = () => {
  const lines = {info: [], debug: [], error: [], warn: []};
  const logger = {};
  for (const lvl of Object.keys(lines)) logger[lvl] = (...args) => lines[lvl].push(JSON.stringify(args));
  logger.child = () => logger;
  return {logger, lines};
};

test('log-phi: gather resolve logs the reason at info and the transcript only at debug', async(t) => {
  const {logger, lines} = captureLogger();
  const task = makeTask(logger, {gather: {input: ['speech'], actionHook: '/action'}});
  task.resolved = true;
  await task._resolve('speech', {alternatives: [{transcript: 'private words'}]});
  t.ok(lines.info.some((l) => l.includes('resolve with reason speech')), 'reason at info');
  t.ok(!lines.info.join().includes('private words'), 'transcript not at info');
  t.ok(lines.debug.join().includes('private words'), 'transcript at debug');
  t.end();
});

test('log-phi: no transcription event or app response is logged at info', (t) => {
  const files = {
    'lib/tasks/gather.js': /logger\.info\(\{evt\},\s*['`]Task\w+:(_onTranscription|resolve)/,
    'lib/tasks/transcribe.js': /logger\.info\(\{(evt\},\s*['`]Task\w+:_onTranscription|json\})/,
    'lib/utils/http-requestor.js': /logger\.info\(\{response/
  };
  for (const [f, re] of Object.entries(files)) {
    const src = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    t.notOk(re.test(src), `${f} has no info-level transcript/response log`);
  }
  t.end();
});
