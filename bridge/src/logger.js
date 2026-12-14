const LEVELS = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100
};

export function createLogger(level = 'info') {
  const threshold = LEVELS[String(level).toLowerCase()] ?? LEVELS.info;

  const log = (lvl, msg, meta) => {
    if ((LEVELS[lvl] ?? LEVELS.info) < threshold) {
      return;
    }
    const ts = new Date().toISOString();
    const line = meta !== undefined ? `${ts} [${lvl.toUpperCase()}] ${msg} ${JSON.stringify(meta)}` : `${ts} [${lvl.toUpperCase()}] ${msg}`;
    if (lvl === 'error' || lvl === 'warn') {
      console.error(line);
    } else {
      console.log(line);
    }
  };

  return {
    debug: (msg, meta) => log('debug', msg, meta),
    info: (msg, meta) => log('info', msg, meta),
    warn: (msg, meta) => log('warn', msg, meta),
    error: (msg, meta) => log('error', msg, meta)
  };
}
