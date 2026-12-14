import { pathToFileURL } from 'node:url';
import { serve, type ServerType } from '@hono/node-server';
import type { Hono } from 'hono';
import { createSellerApp } from './app.js';
import { loadSellerConfig } from './config.js';

export interface StartServerOptions {
  readonly app?: Hono;
  readonly port?: number;
  readonly onListen?: (info: { readonly port: number }) => void;
}

export function startSellerServer(options: StartServerOptions = {}): ServerType {
  const config =
    options.app !== undefined && options.port !== undefined ? undefined : loadSellerConfig();
  const app = options.app ?? createSellerApp(config ?? loadSellerConfig());
  const port = options.port ?? config?.port ?? 3001;

  return serve({ fetch: app.fetch, port }, (info) => {
    options.onListen?.({ port: info.port });
  });
}

export function isMainModule(entryArg: string | undefined, moduleUrl: string): boolean {
  if (!entryArg) return false;
  return pathToFileURL(entryArg).href === moduleUrl;
}

/* v8 ignore next 6 -- entrypoint CLI executado apenas via `npm run dev -w apps/seller` */
if (isMainModule(process.argv[1], import.meta.url)) {
  startSellerServer({
    onListen: ({ port }) => {
      console.log(`Seller x402 listening on http://localhost:${String(port)}`);
    },
  });
}
