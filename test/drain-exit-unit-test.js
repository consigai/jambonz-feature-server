// CONSIG: SIGTERM-DRAIN. After SIGTERM the server exits when the last call ends, not at the stop timeout.
const test = require('tape');
const {EventEmitter} = require('events');
const {exitWhenDrained} = require('../lib/utils/drain-exit');

const noop = () => {};
const logger = {info: noop, debug: noop, error: noop, warn: noop};
const makeTracker = (count) => Object.assign(new EventEmitter(), {count});

test('drain-exit: no calls up exits at once', (t) => {
  const codes = [];
  t.equal(exitWhenDrained({tracker: makeTracker(0), logger, exit: (c) => codes.push(c)}), true);
  t.deepEqual(codes, [0], 'exit(0)');
  t.end();
});

test('drain-exit: calls up exits when the tracker goes idle', (t) => {
  const codes = [];
  const tracker = makeTracker(2);
  t.equal(exitWhenDrained({tracker, logger, exit: (c) => codes.push(c)}), false);
  t.deepEqual(codes, [], 'still running while calls are up');
  tracker.count = 0;
  tracker.emit('idle');
  t.deepEqual(codes, [0], 'exit(0) after the last call');
  t.end();
});

test('drain-exit: on Kubernetes the lifecycle emitter handles scale-in', (t) => {
  const codes = [];
  const tracker = makeTracker(1);
  exitWhenDrained({tracker, logger, waitForIdle: false, exit: (c) => codes.push(c)});
  tracker.emit('idle');
  t.deepEqual(codes, [], 'no exit from here');
  t.end();
});
