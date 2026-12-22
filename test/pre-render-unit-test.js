const test = require('tape');
const http = require('https');
const {EventEmitter} = require('events');

// CONSIG: PRE-RENDER (consigai/outbound#1825)
const noop = () => {};
const logger = {debug: noop, info: noop, error: noop, warn: noop, child: () => logger};
const CallSession = require('../lib/session/call-session');
const Task = require('../lib/tasks/task');
const {TaskName} = require('../lib/utils/constants');
const synthAudio = require('@jambonz/speech-utils/lib/synth-audio');

const makeSay = (rendered, text, opts = {}) => ({
  name: TaskName.Say,
  text: [text],
  synthesizer: {vendor: 'elevenlabs', language: 'en-US', voice: 'v'},
  _synthesizeWithSpecificVendor: async(cs, ep, o) => rendered.push({text, preCache: o.preCache}),
  ...opts
});
const run = (session, tasks) =>
  CallSession.prototype._preCacheAudio.call({logger, tasks: [], currentTask: null, ...session}, tasks);

test('pre-render: a queued say is rendered while another say plays', (t) => {
  const rendered = [];
  run({currentTask: {name: TaskName.Say}}, [{name: TaskName.Config}, makeSay(rendered, 'two')]);
  t.same(rendered, [{text: 'two', preCache: true}]);
  t.end();
});

test('pre-render: nothing playing or waiting, the first say is left to the live path', (t) => {
  const rendered = [];
  run({}, [{name: TaskName.Config}, makeSay(rendered, 'one'), makeSay(rendered, 'two')]);
  run({currentTask: {name: TaskName.Config}}, [makeSay(rendered, 'three')]);
  run({currentTask: {name: TaskName.Pause}}, [makeSay(rendered, 'four')]);
  t.same(rendered.map((r) => r.text), ['two']);
  t.end();
});

test('pre-render: skipped for other vendors and when the cache is off', (t) => {
  const rendered = [];
  const playing = {currentTask: {name: TaskName.Say}};
  run(playing, [makeSay(rendered, 'a', {synthesizer: {vendor: 'microsoft'}})]);
  run(playing, [makeSay(rendered, 'b', {disableTtsCache: true})]);
  run({...playing, disableTtsCache: true}, [makeSay(rendered, 'c')]);
  t.same(rendered, []);
  t.end();
});

test('pre-render: a task with no call session yet can report status', (t) => {
  t.doesNotThrow(() => Task.prototype.notifyStatus.call({logger}, {event: 'x'}));
  t.end();
});

const synth = async(bytes) => {
  const seen = {};
  const original = http.request;
  http.request = (o, cb) => {
    const req = new EventEmitter();
    Object.assign(req, {setHeader: noop, write: (b) => (seen.body = b), end: (b) => {
      if (b) seen.body = b;
      const {PassThrough} = require('stream');
      const res = new PassThrough();
      Object.assign(res, {statusCode: 200, headers: {}});
      cb && cb(res);
      req.emit('response', res);
      res.end(Buffer.alloc(bytes));
    }});
    seen.host = o.hostname || o.host;
    seen.path = o.path;
    return req;
  };
  try {
    seen.result = await synthAudio(
      {set: async() => {}, get: async() => null, setex: async() => {}, expire: async() => {}},
      noop, noop, logger, {increment: noop, histogram: noop}, {
        account_sid: 'acc', vendor: 'elevenlabs', language: 'en-US', voice: 'v', model: 'm',
        text: 'Would you like that?', renderForCaching: true,
        credentials: {api_key: 'k', model_id: 'm'}, options: {previous_text: 'Yes, we can.'}
      });
  } catch (err) {
    seen.err = err;
  } finally {
    http.request = original;
  }
  return seen;
};

test('pre-render: the clip is raw pcm, from the default host, with the previous text', async(t) => {
  const seen = await synth(16000);
  t.error(seen.err, 'renders');
  t.equal(seen.host, 'api.elevenlabs.io');
  t.equal(seen.path, '/v1/text-to-speech/v?output_format=pcm_8000');
  t.equal(JSON.parse(seen.body.toString()).previous_text, 'Yes, we can.');
  t.ok(seen.result?.filePath.endsWith('.r8'), 'saved as raw audio, not mp3');
});

test('pre-render: a clip with almost no audio is rejected, not cached', async(t) => {
  const seen = await synth(10);
  t.match(seen.err?.message || '', /implausibly short/);
});
