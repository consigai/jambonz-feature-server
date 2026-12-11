/* consigai/consig-cdk-jam#155: a Valkey failover must not fail writes or leave a client on the demoted primary */
const test = require('tape');
const fs = require('fs');
const path = require('path');
const createFakeValkey = require('./fake-valkey');
const {reconnectOnError, followFailover} = require('../../lib/utils/redis-failover');

const ROOT = path.join(__dirname, '..', '..');
const noop = () => {};
const makeLogger = () => {
  const warnings = [];
  const errors = [];
  return {warnings, errors, info: noop, debug: noop, error: (obj, msg) => errors.push({obj, msg}),
    warn: (obj, msg) => warnings.push({obj, msg})};
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* the same helpers the service uses, pointed at the fake */
const connect = async(fake, port, {follow = true, opts} = {}) => {
  const logger = makeLogger();
  const helpers = require('@jambonz/realtimedb-helpers')({host: '127.0.0.1', port}, logger);
  if (follow) followFailover(helpers.client, logger, opts);
  await helpers.client.ping();
  return {...helpers, logger};
};

test('reconnectOnError: reconnect and resend on READONLY and LOADING only', (t) => {
  t.equal(reconnectOnError(new Error('READONLY You can\'t write against a read only replica.')), 2);
  t.equal(reconnectOnError(new Error('LOADING Redis is loading the dataset in memory')), 2);
  t.equal(reconnectOnError(new Error('WRONGTYPE Operation against a key holding the wrong kind of value')), false);
  t.equal(reconnectOnError(new Error('ERR unknown command')), false);
  t.equal(reconnectOnError(new Error('MOVED READONLY')), false, 'matches the error code, not any mention');
  t.equal(reconnectOnError({}), false);
  t.end();
});

for (const closeAfterReadonly of [false, true]) {
  const flavor = closeAfterReadonly ? 'ElastiCache (drops the connection)' : 'Valkey (keeps the connection)';

  test(`failover, ${flavor}: the write is resent to the new primary and later writes never see READONLY`,
    async(t) => {
      const fake = createFakeValkey({closeAfterReadonly});
      const port = await fake.listen();
      const {client, addKey, logger} = await connect(fake, port);
      try {
        t.equal(await addKey('before', 'x', 60), 'OK', 'write before the failover');
        fake.failover();
        t.equal(await addKey('during', 'x', 60), 'OK', 'write that hits the demoted primary still succeeds');
        t.equal(fake.state.readonlyReplies, 1, 'exactly one READONLY reply');
        t.ok(logger.warnings.some((w) => w.obj.command === 'set'), 'the reconnect is logged with the command');
        for (let i = 0; i < 5; i++) await addKey(`after${i}`, 'x', 60);
        t.equal(fake.state.readonlyReplies, 1, 'no READONLY after the reconnect');
        t.equal(fake.state.applied.filter((w) => w.epoch === 1).length, 6, 'every later write reached the new primary');
        t.equal(client.status, 'ready');
      } finally {
        client.disconnect();
        await fake.close();
      }
      t.end();
    });
}

test('failover, Valkey: without followFailover the client stays on the demoted primary (Oct 31 behavior)',
  async(t) => {
    const fake = createFakeValkey();
    const port = await fake.listen();
    const {client} = await connect(fake, port, {follow: false});
    try {
      fake.failover();
      for (let i = 0; i < 3; i++) {
        await client.setex(`k${i}`, 60, 'x').then(() => t.fail('write succeeded'),
          (err) => t.ok(err.message.startsWith('READONLY'), `write ${i + 1} rejected with READONLY`));
      }
      await sleep(50);
      t.equal(fake.state.connections, 1, 'never reconnected');
    } finally {
      client.disconnect();
      await fake.close();
    }
    t.end();
  });

/* CONSIG: VALKEY-FAILOVER. Without a bound, ioredis resends after every READONLY forever. */
test('endpoint that never becomes writable: resends stop after the window and the error surfaces',
  async(t) => {
    const fake = createFakeValkey();
    const port = await fake.listen();
    const opts = {resendWindowMs: 200, streakGapMs: 1000};
    const {client, addKey, logger} = await connect(fake, port, {opts});
    try {
      fake.stick();
      const started = Date.now();
      await client.setex('stuck', 60, 'x').then(() => t.fail('write succeeded'),
        (err) => t.ok(err.message.startsWith('READONLY'), 'the write is rejected with READONLY'));
      const elapsed = Date.now() - started;
      t.ok(elapsed >= 200 && elapsed < 5000, `rejected after the resend window (${elapsed} ms)`);
      t.ok(fake.state.readonlyReplies > 1, `resent during the window (${fake.state.readonlyReplies} READONLY replies)`);
      const gaveUp = () => logger.errors.filter((e) => /without resending/.test(e.msg)).length;
      t.equal(gaveUp(), 1, 'giving up is logged once');
      const replies = fake.state.readonlyReplies;
      await client.setex('stuck2', 60, 'x').then(() => t.fail('write succeeded'),
        (err) => t.ok(err.message.startsWith('READONLY'), 'a later write in the same streak fails fast'));
      t.equal(fake.state.readonlyReplies, replies + 1, 'and is not resent');
      t.equal(gaveUp(), 1, 'still logged only once');
      fake.stick(false);
      await sleep(1100);
      t.equal(await addKey('healed', 'x', 60), 'OK', 'the client recovers once the endpoint is writable');
      t.equal(fake.state.applied.length, 1, 'only the last write was applied');
    } finally {
      client.disconnect();
      await fake.close();
    }
    t.end();
  });

test('every client the service creates follows a failover', (t) => {
  const sources = [];
  const walk = (dir) => fs.readdirSync(dir, {withFileTypes: true}).forEach((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (e.name.endsWith('.js')) sources.push(p);
  });
  walk(path.join(ROOT, 'lib'));
  sources.push(path.join(ROOT, 'app.js'));
  let creates = 0;
  for (const file of sources) {
    const src = fs.readFileSync(file, 'utf8');
    const made = (src.match(/require\('@jambonz\/(realtimedb-helpers|speech-utils)'\)\(/g) || []).length;
    const followed = (src.match(/followFailover\(/g) || []).length;
    creates += made;
    if (made) t.ok(followed >= made, `${path.relative(ROOT, file)}: ${made} client(s), ${followed} followFailover call(s)`);
  }
  t.ok(creates > 0, `found ${creates} Redis client(s)`);
  t.end();
});
