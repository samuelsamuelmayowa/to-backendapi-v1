'use strict';
const { once } = require('node:events');

async function stopDisposablePostgres(database) {
  if (process.platform !== 'win32') return database.stop();

  // The embedded package uses taskkill on Windows. Terminate the exact
  // disposable child we own when the managed runner cannot use taskkill.
  const child = database.process;
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill();
  await exited;
}

module.exports = { stopDisposablePostgres };
