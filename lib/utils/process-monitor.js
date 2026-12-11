// lib/utils/process-monitor.js
const fs = require('fs');
const path = require('path');

class ProcessMonitor {
  constructor(logger) {
    this.logger = logger;
    this.packageInfo = this.getPackageInfo();
    this.processName = this.packageInfo.name || 'unknown-app';
  }

  getPackageInfo() {
    try {
      const packagePath = path.join(process.cwd(), 'package.json');
      return JSON.parse(fs.readFileSync(packagePath, 'utf8'));
    } catch (e) {
      return { name: 'unknown', version: 'unknown' };
    }
  }

  logStartup(additionalInfo = {}) {
    const startupInfo = {
      msg: `${this.processName} started`,
      app_name: this.processName,
      app_version: this.packageInfo.version,
      pid: process.pid,
      ppid: process.ppid,
      pm2_instance_id: process.env.NODE_APP_INSTANCE || 'not_pm2',
      pm2_id: process.env.pm_id,
      is_pm2: !!process.env.PM2,
      node_version: process.version,
      uptime: process.uptime(),
      timestamp: new Date().toISOString(),
      ...additionalInfo
    };

    this.logger.info(startupInfo);
    return startupInfo;
  }

  setupSignalHandlers() {
    // Log when we receive signals that would cause restart
    // CONSIG: SIGTERM-DRAIN. These handlers only log. They are registered before app.js's own SIGTERM/SIGINT
    // handler, so a process.exit() here ran first and killed every live call at once: app.js never got to
    // stop taking calls, take this server out of the active-fs sets, or wait for calls to end. app.js owns
    // the exit. See CONSIG.md SIGTERM-DRAIN.
    process.on('SIGINT', () => {
      this.logger.info({
        msg: 'SIGINT received',
        app_name: this.processName,
        pid: process.pid,
        ppid: process.ppid,
        uptime: process.uptime(),
        timestamp: new Date().toISOString()
      });
    });

    process.on('SIGTERM', () => {
      this.logger.info({
        msg: 'SIGTERM received',
        app_name: this.processName,
        pid: process.pid,
        ppid: process.ppid,
        uptime: process.uptime(),
        timestamp: new Date().toISOString()
      });
    });

    process.on('uncaughtException', (error) => {
      this.logger.error({
        msg: 'Uncaught exception - process will restart',
        app_name: this.processName,
        error: error.message,
        stack: error.stack,
        pid: process.pid,
        timestamp: new Date().toISOString()
      });
      process.exit(1);
    });

    process.on('unhandledRejection', (reason, promise) => {
      this.logger.error({
        msg: 'Unhandled rejection',
        app_name: this.processName,
        // CONSIG: LOG-REJECTION. Under `err` so pino serializes an Error's message and stack; under
        // `reason` it logged as {} and the cause was lost.
        err: reason,
        pid: process.pid,
        timestamp: new Date().toISOString()
      });
    });
  }
}

module.exports = ProcessMonitor;
