import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const python = fileURLToPath(new URL(process.platform === 'win32' ? '../.venv/Scripts/python.exe' : '../.venv/bin/python', import.meta.url));
if (!existsSync(python)) {
  console.error('Set up the Python environment first. See docs/intelligence.md.');
  process.exitCode = 1;
} else {
  const local = ['127.0.0.1', 'localhost', '::1'];
  const address = new URL(process.env.ENVMON_INTELLIGENCE_URL || 'http://127.0.0.1:8000');
  if (!local.includes(address.hostname.replace(/[\[\]]/g, ''))) throw Error('Use a localhost URL for the local launcher.');
  const children = [];
  let stopping = false;
  function stop(status = 0) {
    if (stopping) return;
    stopping = true;
    process.exitCode = status;
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
  }
  function start(command, args) {
    const child = spawn(command, args, { cwd: root, stdio: 'inherit' });
    children.push(child);
    child.once('error', error => { console.error(error.message); stop(1); });
    child.once('exit', status => stop(status ?? 0));
  }
  process.on('SIGINT', () => stop());
  process.on('SIGTERM', () => stop());
  start(python, ['-m', 'uvicorn', 'intelligence.api:app', '--host', address.hostname.replace(/[\[\]]/g, ''), '--port', address.port || '8000']);
  if (process.argv.includes('--with-dashboard')) start(process.execPath, ['--env-file-if-exists=.env', 'src/server.js']);
}
