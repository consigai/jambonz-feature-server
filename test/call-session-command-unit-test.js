// CONSIG: CMD-GUARD. A websocket command the session cannot apply is logged, never an unhandled rejection.
const test = require('tape');
const CallSession = require('../lib/session/call-session');

const makeSession = () => {
  const logged = {info: [], debug: [], error: []};
  const cs = Object.create(CallSession.prototype);
  cs.logger = {
    info: (...args) => logged.info.push(JSON.stringify(args)),
    debug: (...args) => logged.debug.push(JSON.stringify(args)),
    error: (...args) => logged.error.push(JSON.stringify(args)),
    warn: () => {}
  };
  cs._endVerbHookSpan = () => {};
  return {cs, logged};
};

const run = async(cs, cmds) => {
  const seen = [];
  const onUnhandled = (reason) => seen.push(reason);
  process.on('unhandledRejection', onUnhandled);
  for (const cmd of cmds) cs._onCommandGuarded(cmd);
  await new Promise((resolve) => setTimeout(resolve, 50));
  process.removeListener('unhandledRejection', onUnhandled);
  return seen;
};

test('cmd-guard: an invalid verb in a redirect is logged, not an unhandled rejection', async(t) => {
  const {cs, logged} = makeSession();
  const seen = await run(cs, [
    {msgid: '1', command: 'redirect', data: [{verb: 'say', text: 'hi', notAProperty: true}]},
    {msgid: '2', command: 'redirect', data: [{verb: 'not-a-verb'}]}
  ]);
  t.equal(seen.length, 0, 'no unhandled rejections');
  t.equal(logged.info.filter((l) => l.includes('command failed')).length, 2, 'both logged against the call');
  t.end();
});

test('cmd-guard: fire-and-forget handlers that throw are logged', async(t) => {
  const {cs, logged} = makeSession();
  /* no currentTask: these handlers dereference it, or reject the payload */
  const seen = await run(cs, [
    {msgid: '1', command: 'listen:status', data: {listen_status: 'pause'}},
    {msgid: '2', command: 'redirect', data: {parent_call: 'not-an-array'}},
    {msgid: '3', command: 'config', data: {notAProperty: true}},
    {msgid: '4', command: 'whisper', data: {whisper: null}}
  ]);
  t.equal(seen.length, 0, 'no unhandled rejections');
  t.ok(logged.info.filter((l) => l.includes('command failed')).length >= 3, 'failures logged against the call');
  t.end();
});
