"use strict";

const colors = {
  reset: '\x1b[0m',
  bright: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  white: '\x1b[37m',
  bgRed: '\x1b[41m',
  bgGreen: '\x1b[42m',
  bgYellow: '\x1b[43m',
  bgBlue: '\x1b[44m',
};

const logLevels = {
  ERROR: 0,
  WARN: 1,
  INFO: 2,
  DEBUG: 3,
};

class Logger {
  constructor(module = 'BOT', level = 'INFO') {
    this.module = module.toUpperCase();
    this.level = logLevels[level] || logLevels.INFO;
    this.startTime = Date.now();
  }

  formatTimestamp() {
    const now = new Date();
    return now.toISOString().replace('T', ' ').replace('Z', '');
  }

  formatUptime() {
    const uptime = Date.now() - this.startTime;
    const seconds = Math.floor(uptime / 1000);
    const minutes = Math.floor(seconds / 60);
    const hours = Math.floor(minutes / 60);
    
    if (hours > 0) {
      return `${hours}h${minutes % 60}m${seconds % 60}s`;
    } else if (minutes > 0) {
      return `${minutes}m${seconds % 60}s`;
    } else {
      return `${seconds}s`;
    }
  }

  formatMessage(level, message, data = null) {
    const timestamp = this.formatTimestamp();
    const uptime = this.formatUptime();
    const levelColor = this.getLevelColor(level);
    const moduleColor = colors.cyan;
    
    let formatted = `${colors.dim}[${timestamp}]${colors.reset} `;
    formatted += `${colors.dim}(${uptime})${colors.reset} `;
    formatted += `${levelColor}[${level}]${colors.reset} `;
    formatted += `${moduleColor}[${this.module}]${colors.reset} `;
    formatted += message;
    
    if (data !== null) {
      if (typeof data === 'object') {
        formatted += ` ${colors.dim}${JSON.stringify(data, null, 2)}${colors.reset}`;
      } else {
        formatted += ` ${colors.dim}${data}${colors.reset}`;
      }
    }
    
    return formatted;
  }

  getLevelColor(level) {
    switch (level) {
      case 'ERROR': return colors.red;
      case 'WARN': return colors.yellow;
      case 'INFO': return colors.green;
      case 'DEBUG': return colors.blue;
      default: return colors.white;
    }
  }

  shouldLog(level) {
    return logLevels[level] <= this.level;
  }

  error(message, data = null) {
    if (this.shouldLog('ERROR')) {
      console.error(this.formatMessage('ERROR', message, data));
    }
  }

  warn(message, data = null) {
    if (this.shouldLog('WARN')) {
      console.warn(this.formatMessage('WARN', message, data));
    }
  }

  info(message, data = null) {
    if (this.shouldLog('INFO')) {
      console.log(this.formatMessage('INFO', message, data));
    }
  }

  debug(message, data = null) {
    if (this.shouldLog('DEBUG')) {
      console.log(this.formatMessage('DEBUG', message, data));
    }
  }

  // Specialized logging methods for common patterns
  pair(message, data = null) {
    this.info(`🔄 ${message}`, data);
  }

  success(message, data = null) {
    this.info(`✅ ${message}`, data);
  }

  failure(message, data = null) {
    this.error(`❌ ${message}`, data);
  }

  api(message, data = null) {
    this.info(`🌐 ${message}`, data);
  }

  telegram(message, data = null) {
    this.info(`📱 ${message}`, data);
  }

  chain(message, data = null) {
    this.info(`⛓️ ${message}`, data);
  }

  holder(message, data = null) {
    this.info(`👥 ${message}`, data);
  }

  honeypot(message, data = null) {
    this.info(`🍯 ${message}`, data);
  }

  cleanup(message, data = null) {
    this.info(`🧹 ${message}`, data);
  }
}

// Create module-specific loggers
const createLogger = (module) => new Logger(module, process.env.LOG_LEVEL || 'INFO');

module.exports = {
  Logger,
  createLogger,
  // Export commonly used loggers
  bot: createLogger('BOT'),
  utils: createLogger('UTILS'),
  telegram: createLogger('TELEGRAM'),
  cleanup: createLogger('CLEANUP'),
  csv: createLogger('CSV'),
  sources: createLogger('SOURCES'),
  classification: createLogger('CLASSIFICATION'),
};
