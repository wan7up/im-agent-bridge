export function createLogger(name = 'bridge', sink = process.stdout) {
  const write = (level, message, extra) => {
    const time = new Date().toISOString();
    const tail = extra && Object.keys(extra).length ? ` ${JSON.stringify(extra)}` : '';
    sink.write(`${time} ${level} [${name}] ${message}${tail}\n`);
  };
  return {
    info: (message, extra) => write('INFO', message, extra),
    warn: (message, extra) => write('WARN', message, extra),
    error: (message, extra) => write('ERROR', message, extra),
  };
}

export const silentLogger = { info() {}, warn() {}, error() {} };
