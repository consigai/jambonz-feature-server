// CONSIG: BARGEIN-LISTENER. One barge-in runs kill(true) once, however often barge-in was re-enabled
// (consig-cdk-jam#189), so a say queued behind a bargeIn-disabling config survives.
const test = require('tape');
const {EventEmitter} = require('events');
const CallSession = require('../lib/session/call-session');
const WsRequestor = require('../lib/utils/ws-requestor');

const noop = () => {};
const makeSession = () => {
  const cs = Object.create(CallSession.prototype);
  cs.logger = {info: noop, debug: noop, error: noop, warn: noop};
  cs._endVerbHookSpan = noop;
  cs.application = {requestor: Object.create(WsRequestor.prototype)};
  cs.tasks = [];
  cs.taskIdx = 0;
  const running = new Set();
  const mgr = new EventEmitter();
  mgr.isTaskRunning = (type) => running.has(type);
  mgr.getTask = (type) => (running.has(type) ? {input: ['speech'], sticky: true} : undefined);
  mgr.newTask = async(type) => { running.add(type); return {}; };
  mgr.stop = (type) => running.delete(type);
  cs.backgroundTaskManager = mgr;
  return cs;
};

test('bargein-listener: re-enabling barge-in keeps one bargeIn-done listener', async(t) => {
  const cs = makeSession();
  for (let i = 0; i < 4; i++) {
    await cs.enableBotMode({verb: 'gather', input: ['speech']}, true);
    await cs.disableBotMode();
  }
  await cs.enableBotMode({verb: 'gather', input: ['speech']}, true);
  t.equal(cs.backgroundTaskManager.listenerCount('bargeIn-done'), 1, 'one listener after five enables');
  t.end();
});

test('bargein-listener: a barge-in keeps the say queued behind a protecting config', async(t) => {
  const cs = makeSession();
  for (let i = 0; i < 3; i++) {
    await cs.enableBotMode({verb: 'gather', input: ['speech']}, true);
    await cs.disableBotMode();
  }
  await cs.enableBotMode({verb: 'gather', input: ['speech']}, true);
  const reply = {name: 'say', summary: 'say reply'};
  const protect = {name: 'config', summary: 'config', bargeIn: {enable: false}};
  const protectedSay = {name: 'say', summary: 'say protected'};
  cs.tasks = [reply, protect, protectedSay];
  cs.backgroundTaskManager.emit('bargeIn-done', {});
  t.deepEqual(cs.tasks, [protect, protectedSay], 'cleared up to the protecting config only');
  t.end();
});
