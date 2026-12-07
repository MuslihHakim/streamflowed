const fs = require('fs');
const path = require('path');
const util = require('util');
const logDir = path.join(__dirname, '..', 'logs');
const logFilePath = path.join(logDir, 'app.log');
const MAX_LOG_SIZE_BYTES = Math.max(1024 * 1024, parseInt(process.env.MAX_LOG_SIZE_BYTES, 10) || 50 * 1024 * 1024);
const TRIM_KEEP_BYTES = Math.min(2 * 1024 * 1024, Math.floor(MAX_LOG_SIZE_BYTES / 2));
const CHECK_EVERY_WRITES = 100;
const CHECK_INTERVAL_MS = 60 * 1000;

let writesSinceCheck = 0;
let lastSizeCheckMs = 0;
let isTrimming = false;

if (!fs.existsSync(logDir)) {
  fs.mkdirSync(logDir, { recursive: true });
}
const originalConsoleLog = console.log;
const originalConsoleError = console.error;
const originalConsoleWarn = console.warn;
const originalConsoleInfo = console.info;
const originalConsoleDebug = console.debug;

function trimLogFileIfNeeded() {
  if (isTrimming) {
    return;
  }
  const now = Date.now();
  if (writesSinceCheck < CHECK_EVERY_WRITES && (now - lastSizeCheckMs) < CHECK_INTERVAL_MS) {
    return;
  }
  writesSinceCheck = 0;
  lastSizeCheckMs = now;
  isTrimming = true;

  try {
    if (!fs.existsSync(logFilePath)) {
      return;
    }
    const stats = fs.statSync(logFilePath);
    if (stats.size <= MAX_LOG_SIZE_BYTES) {
      return;
    }

    const readBytes = Math.min(TRIM_KEEP_BYTES, stats.size);
    const buffer = Buffer.alloc(readBytes);
    const fd = fs.openSync(logFilePath, 'r');
    try {
      fs.readSync(fd, buffer, 0, readBytes, stats.size - readBytes);
    } finally {
      fs.closeSync(fd);
    }

    let tail = buffer.toString('utf8');
    const firstNewline = tail.indexOf('\n');
    if (firstNewline >= 0) {
      tail = tail.substring(firstNewline + 1);
    }

    const marker = `${new Date().toISOString()} [INFO] Log file exceeded ${MAX_LOG_SIZE_BYTES} bytes and was trimmed to recent tail.\n`;
    fs.writeFileSync(logFilePath, marker + tail);
  } catch (err) {
    originalConsoleError('Failed to trim log file:', err);
  } finally {
    isTrimming = false;
  }
}

function writeToLogFile(level, ...args) {
  const timestamp = new Date().toISOString();
  const message = args.map(arg => typeof arg === 'string' ? arg : util.inspect(arg, { depth: null, colors: false })).join(' ');
  const logEntry = `${timestamp} [${level.toUpperCase()}] ${message}\n`;
  try {
    fs.appendFileSync(logFilePath, logEntry);
    writesSinceCheck++;
    trimLogFileIfNeeded();
  } catch (err) {
    originalConsoleError('Failed to write to log file:', err);
  }
}
console.log = (...args) => {
  originalConsoleLog.apply(console, args);
  writeToLogFile('log', ...args);
};
console.error = (...args) => {
  originalConsoleError.apply(console, args);
  writeToLogFile('error', ...args);
};
console.warn = (...args) => {
  originalConsoleWarn.apply(console, args);
  writeToLogFile('warn', ...args);
};
console.info = (...args) => {
  originalConsoleInfo.apply(console, args);
  writeToLogFile('info', ...args);
};
console.debug = (...args) => {
  originalConsoleDebug.apply(console, args);
  writeToLogFile('debug', ...args);
};
console.log('Logger initialized. Output will be written to console and logs/app.log');