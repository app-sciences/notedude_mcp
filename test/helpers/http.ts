import { once } from "node:events";
import type { Server } from "node:http";

import type { Express } from "express";
import supertest from "supertest";
import { afterAll } from "vitest";

const servers = new Map<Express, Server>();

/**
 * Starts the app on 127.0.0.1 and waits until it is actually listening.
 *
 * supertest otherwise starts a new server on `::` with a random port for every
 * request and connects to 127.0.0.1. On a developer machine other processes
 * hold listeners bound to 127.0.0.1 in the same ephemeral range, and the OS
 * routes a connection to the more specific listener, so a few percent of runs
 * were answered by a foreign process (socket hang up, timeouts, a stray 403).
 *
 * Binding explicitly to 127.0.0.1 means the kernel can never assign a port that
 * another process already holds on that address. The wait matters: until the
 * server reports 'listening' it has no address, and supertest would quietly
 * call `listen(0)` again on all interfaces.
 */
export async function serve(app: Express): Promise<Express> {
  if (!servers.has(app)) {
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    servers.set(app, server);
  }
  return app;
}

/** Drop-in for supertest's `request(app)` once `serve(app)` has resolved. */
export function request(app: Express) {
  const server = servers.get(app);
  if (!server) throw new Error("Call `await serve(app)` before request(app).");
  return supertest(server);
}

afterAll(async () => {
  const open = [...servers.values()];
  servers.clear();
  await Promise.all(
    open.map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
});
