import { runCli } from './run.js';

const flush = (stream: NodeJS.WriteStream): Promise<void> => new Promise((resolve) => stream.write('', () => resolve()));

const code = await runCli(process.argv.slice(2), {
  stdout: (s) => { process.stdout.write(s); },
  stderr: (s) => { process.stderr.write(s); },
  isTTY: Boolean(process.stdout.isTTY),
  stderrIsTTY: process.stderr.isTTY === true,
  env: process.env,
  cwd: process.cwd(),
  now: () => new Date(),
});
// Explicit exit: keep-alive sockets from the HTTP client would otherwise delay it. Drain output first.
await Promise.all([flush(process.stdout), flush(process.stderr)]);
process.exit(code);
