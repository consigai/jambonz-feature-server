// CONSIG: SIGTERM-DRAIN. ProcessMonitor's signal handlers must not exit the process: app.js's drain handler
// (registered after them) owns shutdown.
const test = require('tape');
const {spawn} = require('child_process');
const path = require('path');

const runChild = (signal) => new Promise((resolve) => {
  const script = `
    const ProcessMonitor = require(${JSON.stringify(path.join(__dirname, '../lib/utils/process-monitor'))});
    const monitor = new ProcessMonitor({info: () => {}, error: () => {}});
    monitor.setupSignalHandlers();
    process.on('${signal}', () => setTimeout(() => process.exit(42), 20));
    process.stdout.write('ready');
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ['-e', script], {stdio: ['ignore', 'pipe', 'inherit']});
  child.stdout.once('data', () => child.kill(signal));
  child.on('exit', (code) => resolve(code));
});

test('process-monitor: SIGTERM leaves the exit to the drain handler', async(t) => {
  t.equal(await runChild('SIGTERM'), 42, 'the app handler ran and decided the exit');
  t.end();
});

test('process-monitor: SIGINT leaves the exit to the drain handler', async(t) => {
  t.equal(await runChild('SIGINT'), 42, 'the app handler ran and decided the exit');
  t.end();
});
