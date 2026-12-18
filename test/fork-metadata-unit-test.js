// CONSIG: FORK-METADATA. Call info in a listen's metadata must survive the fork command: FreeSWITCH
// unescapes backslashes inside the single-quoted, '|'-separated uuid_audio_fork argument.
const test = require('tape');
const makeTask = require('../lib/tasks/make_task');
const {forkSafeCallInfo} = require('../lib/tasks/listen');

const noop = () => {};
const logger = {error: noop, info: noop, debug: noop, warn: noop};
logger.child = () => logger;

// What FreeSWITCH does to a quoted API argument: "\x" becomes "x".
const fsUnescape = (s) => s.replace(/\\(.)/g, '$1');

// The fork argument as drachtio-fsmrf builds it, after FreeSWITCH's unescape: what the listener reads.
const asReceived = (metadata) => fsUnescape(JSON.stringify(metadata));

const awkwardCallInfo = () => ({
  callSid: 'abc',
  callerName: 'Dana "DJ" O\'Brien',
  customerData: {
    agent_data: {form_data: {context: 'Say exactly: "Yes, I\'m the assistant."\nThen stop.\tok | done'}},
    tags: ['a"b', 'c\nd']
  }
});

test('fork-metadata: call info strings at any depth reach the listener as valid JSON', (t) => {
  const raw = asReceived(forkSafeCallInfo(awkwardCallInfo()));
  t.notOk(raw.includes('|'), 'no | left to split the fork command');
  t.notOk(raw.includes('\''), 'no \' left to end the quoted argument');
  let parsed;
  t.doesNotThrow(() => { parsed = JSON.parse(raw); }, 'the listener parses it');
  t.equal(parsed.callerName, 'Dana "DJ" OBrien', 'quotes kept, apostrophe dropped');
  t.equal(parsed.customerData.agent_data.form_data.context,
    'Say exactly: "Yes, Im the assistant."\nThen stop.\tok  done', 'nested text kept with its newline and tab');
  t.deepEqual(parsed.customerData.tags, ['a"b', 'c\nd'], 'strings in lists too');
  t.end();
});

test('fork-metadata: without the escaping the same call info breaks the listener\'s JSON', (t) => {
  t.throws(() => JSON.parse(asReceived(awkwardCallInfo())), 'unescaped call info is not JSON after the fork');
  t.end();
});

test('fork-metadata: non-strings are unchanged', (t) => {
  t.deepEqual(forkSafeCallInfo({a: 1, b: true, c: null, d: [2, {e: false}]}),
    {a: 1, b: true, c: null, d: [2, {e: false}]});
  t.end();
});

const startWith = async(task, callInfo) => {
  let forked;
  const ep = {
    set: async() => {},
    forkAudioStart: async(opts) => { forked = opts; },
    addCustomEventListener: noop,
    removeCustomEventListener: noop,
    on: noop,
    removeListener: noop
  };
  task.ep = ep;
  task.hook = {url: 'ws://example/stream'};
  const cs = {callInfo: {toJSON: () => callInfo}};
  await task._startListening(cs, ep);
  return forked;
};

test('fork-metadata: a listen keeps customerData unless told to drop it; the app metadata wins', async(t) => {
  const meta = {call_id: 'xyz', speech: {mode: 'drive'}};
  const task = makeTask(logger, {listen: {url: 'ws://example/stream', metadata: meta}});
  const forked = await startWith(task, awkwardCallInfo());
  const got = JSON.parse(asReceived(forked.metadata));
  t.ok(got.customerData, 'customerData kept by default (upstream behavior)');
  t.equal(got.call_id, 'xyz', 'the app\'s own metadata is there');
  t.deepEqual(got.speech, {mode: 'drive'}, 'nested app metadata unchanged');
  t.end();
});

test('fork-metadata: the background listen sends no customerData and leaves callInfo alone', async(t) => {
  const task = makeTask(logger, {listen: {url: 'ws://example/stream', metadata: {call_id: 'xyz'}}});
  task.ignoreCustomerData = true;
  const callInfo = awkwardCallInfo();
  const forked = await startWith(task, callInfo);
  const got = JSON.parse(asReceived(forked.metadata));
  t.notOk('customerData' in got, 'customerData dropped');
  t.equal(got.call_id, 'xyz', 'app metadata kept');
  t.ok(callInfo.customerData, 'the call\'s own callInfo still has customerData');
  t.end();
});

test('fork-metadata: BackgroundTaskManager starts the background listen without customerData', async(t) => {
  const BackgroundTaskManager = require('../lib/utils/background-task-manager');
  const calls = [];
  const fake = {_initListen: async(...args) => { calls.push(args); return {}; }};
  await BackgroundTaskManager.prototype._startTask.call(fake, 'listen', {verb: 'listen'}, false, {});
  t.equal(calls.length, 1, 'one listen started');
  t.equal(calls[0][1], 'jambonz-background-listen', 'same bugname as before');
  t.equal(calls[0][2], true, 'ignoreCustomerData is true');
  t.end();
});
