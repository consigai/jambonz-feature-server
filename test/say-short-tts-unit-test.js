const test = require('tape');
const fs = require('fs');
const os = require('os');
const path = require('path');
const makeTask = require('../lib/tasks/make_task');
const {isImplausiblyShortTts} = require('../lib/tasks/say');

const noop = () => {};
const logger = {debug: noop, info: noop, error: noop, warn: noop, child: () => logger};

const TEXT = 'Thank you, not at all. How difficult have these problems made it for you to do your work?';

const writeTmp = (bytes) => {
  const p = path.join(os.tmpdir(), `say-short-tts-${process.pid}-${bytes}.r8`);
  fs.writeFileSync(p, Buffer.alloc(bytes));
  return p;
};

test('say: isImplausiblyShortTts', (t) => {
  t.ok(isImplausiblyShortTts(192, TEXT), '24 ms of ulaw for a long sentence is implausibly short');
  t.ok(isImplausiblyShortTts(0, 'hi'), 'empty audio is implausibly short');
  t.notOk(isImplausiblyShortTts(8000 * 5, TEXT), '5 s of ulaw for the same sentence is fine');
  t.notOk(isImplausiblyShortTts(0, ''), 'no text, nothing to judge');
  t.notOk(isImplausiblyShortTts(1000, 'ok'), 'short text with real audio is fine');
  t.end();
});

test('say: empty 200 TTS clip is not cached, a real one is', async(t) => {
  const task = makeTask(logger, {say: {text: TEXT}});
  const cached = [];
  const addFileToCache = async(p, opts) => cached.push({p, opts});
  const opts = {vendor: 'elevenlabs', voice: 'v1', text: TEXT};

  const shortFile = writeTmp(192);
  const evt = {variable_tts_cache_filename: shortFile, variable_tts_elevenlabs_request_id: 'req-1'};
  t.equal(await task._addTtsFileToCacheIfPlausible(addFileToCache, evt, TEXT, opts), false,
    'near-empty clip is rejected');
  t.equal(cached.length, 0, 'near-empty clip is not written to the cache');

  const goodFile = writeTmp(8000 * 5);
  t.equal(await task._addTtsFileToCacheIfPlausible(addFileToCache,
    {variable_tts_cache_filename: goodFile}, TEXT, opts), true, 'real clip is accepted');
  t.equal(cached.length, 1, 'real clip is written to the cache');
  t.equal(cached[0].p, goodFile, 'with its filename');

  t.equal(await task._addTtsFileToCacheIfPlausible(addFileToCache,
    {variable_tts_cache_filename: '/nonexistent/tts.r8'}, TEXT, opts), true,
  'unreadable file keeps previous behavior (cache attempt)');

  fs.unlinkSync(shortFile);
  fs.unlinkSync(goodFile);
  t.end();
});
