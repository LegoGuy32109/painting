# Vercel

The app runs as one Vercel project on the Bun runtime. Paintings, profiles and
passkeys are in Turso (`docs/turso-databases.md`), so nothing on Vercel holds
data.

| Item              | Value                                         |
| ----------------- | --------------------------------------------- |
| Production domain | `https://paint.joshhale.me`                   |
| Production branch | `master`                                      |
| Bun version       | `1.4.x`, set in `vercel.json`                 |
| Build command     | `bun run vercel:output`, set in `vercel.json` |

## No compile step

Vercel always runs one build per deployment. Its Bun preset would turn every
server module into `.mjs`. This app has a no-build workflow, and it hashes and
serves its browser modules from disk, so `scripts/vercel-output.ts` copies the
files as they are into the
[Build Output API](https://vercel.com/docs/build-output-api) layout instead.
Every request goes to one function that runs `server.ts`. There is no static
directory: the HTML needs its asset URLs rewritten, and Vercel's edge caches the
hashed assets after the first request.

To run what a deploy would run:

```bash
bun run vercel:output
bun --env-file=.env .vercel/output/functions/index.func/index.mjs
```

When the server needs another file at run time, add it to `SERVER_FILES` in the
script.

## Live streams

A function can run for 300 seconds. The server ends each live stream after 240,
and the browser's `EventSource` reconnects and starts from a fresh snapshot.

Viewers can be on different function instances, which share no memory. Each
instance polls Turso while it has a viewer, five times a second, and that is how
a stroke pushed to one instance reaches a viewer on another. An open landing page
counts as a viewer, so it keeps a function running and Turso busy.

## Environment variables

Set these per environment, in the project's settings or with
`bunx vercel env add <KEY> <environment>`. Mark the tokens and keys sensitive.

| Variable                                                | Production                  | Preview          |
| ------------------------------------------------------- | --------------------------- | ---------------- |
| `TURSO_DB_URL`, `TURSO_DB_TOKEN`                        | `painting-prod`             | `painting-dev`   |
| `PAINTING_KEYS`                                         | its own keyset              | its own keyset   |
| `WEBAUTHN_RP_ID`                                        | `paint.joshhale.me`         | leave unset      |
| `WEBAUTHN_ORIGINS`                                      | `https://paint.joshhale.me` | leave unset      |
| `GUEST_SESSION_SECRET`, `GUEST_SESSION_SECRET_PREVIOUS` | only for old v1/v2 cookies  | leave unset      |

Without the two `WEBAUTHN_` variables a preview answers 501 on the passkey
routes, and guest painting works (see `RELATED-ORIGIN-REQUESTS.md`). Never set
`PAINTING_DEV` on Vercel.

**A new `PAINTING_KEYS`** signs every browser out. Accounts sign in again with
their passkey and keep their paintings, as long as the database and
`WEBAUTHN_RP_ID` stay the same. A guest without a passkey is known only by the
cookie, so their paintings stay in the database but no longer open for them.
`scripts/move-paintings.ts` moves paintings from an old profile to an account.

A changed variable takes effect on the next deployment.
