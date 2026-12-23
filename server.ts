import { handler } from "./src/server/main.ts";
import { assertSigningKeysConfigured } from "./src/server/signing-keys.ts";

assertSigningKeysConfigured();

const server = Bun.serve({
  port: Number(Bun.env.PORT ?? 8000),
  // The live streams stay quiet for up to 15 seconds at a time.
  idleTimeout: 60,
  fetch: (request, server) =>
    handler(request, server.requestIP(request)?.address),
});

console.log(`Listening on ${server.url}`);
