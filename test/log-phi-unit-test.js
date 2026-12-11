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

test('log-phi: HttpRequestor never logs the hook\'s basic-auth credentials', async(t) => {
  const sinon = require('sinon');
  const {createMockedRequestors} = require('./utils/test-mocks');
  const {HttpRequestor, cleanup} = createMockedRequestors();
  const logged = [];
  const logger = {info: () => {}, error: () => {}, debug: (...args) => logged.push(JSON.stringify(args))};
  const hook = {url: 'http://localhost/test', method: 'POST', username: 'hookuser', password: 'hookpass'};
  const requestor = new HttpRequestor(logger, 'AC123', hook, 'secret');
  sinon.stub(requestor.client, 'request').resolves({statusCode: 204, headers: {}, body: {}});
  await requestor.request('verb:hook', hook, {foo: 'bar'});
  const creds = Buffer.from('hookuser:hookpass').toString('base64');
  t.ok(requestor.client.request.getCall(0).args[0].headers.Authorization.includes(creds), 'credentials still sent');
  t.ok(logged.length > 0, 'request was logged');
  t.ok(!logged.join().includes(creds), 'credentials not logged');
  cleanup(requestor);
  t.end();
});
