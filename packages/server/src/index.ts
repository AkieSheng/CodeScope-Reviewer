import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createServer, defaultPort, loopbackHost } from './app.js';
import { createSessionToken } from './security.js';

export { createServer, defaultPort, loopbackHost } from './app.js';
export { createSessionToken } from './security.js';

async function main(): Promise<void> {
  const repoRoot = process.argv[2] === undefined ? undefined : resolve(process.argv[2]);
  const port = Number(process.env.PORT ?? defaultPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('PORT must be a valid TCP port');
  const token = createSessionToken();
  const app = createServer({ repoRoot, port, token });
  const address = await app.listen({ host: loopbackHost, port });
  console.log(`${address}/#token=${token}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
