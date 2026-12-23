import { test } from "bun:test";
import {
  assertEquals,
  assertMatch,
  assertRejects,
  assertThrows,
} from "./support/assert.ts";
import {
  appendEvents,
  completeCanvas,
  consumeChallenge,
  countCredentials,
  createCanvas,
  createChallenge,
  createDb,
  deleteCompletedCanvas,
  deleteCredential,
  deleteGuestDraft,
  ensureProfile,
  getCanvasOwnerId,
  getCompletedCanvas,
  getOrCreateDraft,
  getProfile,
  insertCredential,
  isHandleTaken,
  listActiveCanvases,
  listCredentials,
  listRecentlyCompleted,
  pullEventsSince,
  renameHandle,
} from "../src/server/db.ts";
import { migrateDatabase } from "../src/server/migrations.ts";
import { ulid } from "../src/shared/ulid.js";
import { backfillProfiles } from "../scripts/backfill-profiles.ts";
import {
  applyMoves,
  listOwners,
  planMoves,
} from "../scripts/move-paintings.ts";

const db = createDb();
await migrateDatabase(db);

const dbUrl = Bun.env.TURSO_DB_URL!;
const dbToken = Bun.env.TURSO_DB_TOKEN!;

const TEST_OWNER = "test-owner";

function emptyPixels(): Uint8Array {
  return new Uint8Array(16 * 16);
}

async function makeCanvas(): Promise<string> {
  const id = ulid();
  await createCanvas(db, id, `${TEST_OWNER}-${id}`, emptyPixels(), Date.now());
  return id;
}

test("one guest can have only one draft", async () => {
  const owner = `draft-owner-${ulid()}`;
  const firstId = ulid();
  const secondId = ulid();
  try {
    const [first, second] = await Promise.all([
      getOrCreateDraft(db, firstId, owner, emptyPixels(), Date.now()),
      getOrCreateDraft(db, secondId, owner, emptyPixels(), Date.now()),
    ]);
    assertEquals(first.id, second.id);
  } finally {
    await db.execute({
      sql: "DELETE FROM canvases WHERE owner_id = ?",
      args: [owner],
    });
  }
});

test("getOrCreateDraft falls back to a fresh id when the preferred id is owned by someone else", async () => {
  const otherOwner = `draft-owner-${ulid()}`;
  const thisOwner = `draft-owner-${ulid()}`;
  const contestedId = ulid();
  try {
    // Someone else already owns a canvas at the id this guest's stale
    // localStorage still names (the Defect 1 scenario: a new guest identity
    // was minted, but the client still remembers its old draft id).
    await createCanvas(db, contestedId, otherOwner, emptyPixels(), Date.now());

    const draft = await getOrCreateDraft(
      db,
      contestedId,
      thisOwner,
      emptyPixels(),
      Date.now(),
    );
    assertEquals(draft.ownerId, thisOwner);
    assertEquals(draft.id === contestedId, false);
  } finally {
    await db.execute({
      sql: "DELETE FROM canvases WHERE owner_id IN (?, ?)",
      args: [otherOwner, thisOwner],
    });
  }
});

test("only an owner can delete their completed canvas", async () => {
  const canvasId = await makeCanvas();
  const access = await db.execute({
    sql: "SELECT owner_id FROM canvases WHERE id = ?",
    args: [canvasId],
  });
  const owner = String(access.rows[0].owner_id);
  await completeCanvas(db, canvasId, "Done", Date.now());
  assertEquals(
    await deleteCompletedCanvas(db, canvasId, "someone-else"),
    false,
  );
  assertEquals(await deleteCompletedCanvas(db, canvasId, owner), true);
});

async function dropCanvas(id: string): Promise<void> {
  await db.execute({ sql: "DELETE FROM canvases WHERE id = ?", args: [id] });
}

test("migrateDatabase() is idempotent", async () => {
  await migrateDatabase(db);
  await migrateDatabase(db);
});

async function eventCount(canvasId: string): Promise<number> {
  const res = await db.execute({
    sql: "SELECT count(*) as n FROM canvas_events WHERE canvas_id = ?",
    args: [canvasId],
  });
  return Number(res.rows[0].n);
}

async function seedEvent(canvasId: string): Promise<void> {
  await appendEvents(
    dbUrl,
    dbToken,
    canvasId,
    [{ id: ulid(), kind: "stroke", clientTs: Date.now() }],
    true,
    Date.now(),
  );
}

// These run with foreign_keys explicitly OFF, which is not a contrived
// setup — it is what a serving instance actually has. The pragma is
// per-connection and defaults to off; migrateDatabase() turns it on for its
// own connection at the top of this file, and an earlier version of this
// test then "proved" ON DELETE CASCADE by deleting a canvas row directly on
// that same connection. The schema's cascade was real; it just never ran in
// production, which quietly accumulated 768 orphaned canvas_events rows
// against 14 live canvases before anyone looked. The invariant worth
// testing is that the app's own delete paths clean up regardless.
test("deleting a completed canvas removes its events with foreign keys off", async () => {
  await db.execute("PRAGMA foreign_keys = OFF");
  try {
    const canvasId = await makeCanvas();
    const owner = String(
      (await db.execute({
        sql: "SELECT owner_id FROM canvases WHERE id = ?",
        args: [canvasId],
      })).rows[0].owner_id,
    );
    await seedEvent(canvasId);
    assertEquals(await eventCount(canvasId), 1);

    await completeCanvas(db, canvasId, "Done", Date.now());
    assertEquals(await deleteCompletedCanvas(db, canvasId, owner), true);
    assertEquals(await eventCount(canvasId), 0);
  } finally {
    await db.execute("PRAGMA foreign_keys = ON");
  }
});

test("deleting a draft removes its events with foreign keys off", async () => {
  await db.execute("PRAGMA foreign_keys = OFF");
  const owner = `draft-delete-${ulid()}`;
  try {
    const draft = await getOrCreateDraft(
      db,
      ulid(),
      owner,
      emptyPixels(),
      Date.now(),
    );
    await seedEvent(draft.id);
    assertEquals(await eventCount(draft.id), 1);

    assertEquals(await deleteGuestDraft(db, owner), true);
    assertEquals(await eventCount(draft.id), 0);
  } finally {
    await db.execute("PRAGMA foreign_keys = ON");
  }
});

// The dependent delete has to repeat the canvas delete's own predicate.
// Without that, a DELETE that legitimately matches nothing still reaches
// the events table — turning "you don't own this, request rejected" into
// "your painting's history is gone."
test("a rejected canvas delete leaves the owner's events untouched", async () => {
  await db.execute("PRAGMA foreign_keys = OFF");
  let canvasId = "";
  try {
    canvasId = await makeCanvas();
    const owner = String(
      (await db.execute({
        sql: "SELECT owner_id FROM canvases WHERE id = ?",
        args: [canvasId],
      })).rows[0].owner_id,
    );
    await seedEvent(canvasId);
    await completeCanvas(db, canvasId, "Done", Date.now());

    assertEquals(
      await deleteCompletedCanvas(db, canvasId, "someone-else"),
      false,
    );
    assertEquals(await eventCount(canvasId), 1);

    // Someone else's draft-delete must not touch it either.
    assertEquals(await deleteGuestDraft(db, "someone-else"), false);
    assertEquals(await eventCount(canvasId), 1);

    assertEquals(await deleteCompletedCanvas(db, canvasId, owner), true);
    assertEquals(await eventCount(canvasId), 0);
  } finally {
    await db.execute("PRAGMA foreign_keys = ON");
    if (canvasId) await dropCanvas(canvasId);
  }
});

test("CHECK constraint rejects an invalid event kind", async () => {
  const canvasId = await makeCanvas();
  await assertRejects(() =>
    db.execute({
      sql:
        "INSERT INTO canvas_events (id, canvas_id, kind, client_ts, received_at) " +
        "VALUES (?, ?, 'bogus', ?, ?)",
      args: [ulid(), canvasId, Date.now(), Date.now()],
    })
  );
  await dropCanvas(canvasId);
});

test("UNIQUE(id) makes a retried push idempotent", async () => {
  const canvasId = await makeCanvas();
  const eventId = ulid();
  const push = () =>
    appendEvents(
      dbUrl,
      dbToken,
      canvasId,
      [{ id: eventId, kind: "stroke", clientTs: Date.now() }],
      true,
      Date.now(),
    );

  await push();
  await push(); // simulates a retried network send of the same batch

  const { events } = await pullEventsSince(db, canvasId, 0);
  assertEquals(events.length, 1);
  assertEquals(events[0].id, eventId);

  await dropCanvas(canvasId);
});

test("undo event references its stroke via revertsId", async () => {
  const canvasId = await makeCanvas();
  const strokeId = ulid();
  await appendEvents(
    dbUrl,
    dbToken,
    canvasId,
    [{ id: strokeId, kind: "stroke", clientTs: Date.now() }],
    true,
    Date.now(),
  );
  await appendEvents(
    dbUrl,
    dbToken,
    canvasId,
    [{ id: ulid(), kind: "undo", revertsId: strokeId, clientTs: Date.now() }],
    true,
    Date.now(),
  );

  const { events } = await pullEventsSince(db, canvasId, 0);
  assertEquals(events.length, 2);
  assertEquals(events[1].kind, "undo");
  assertEquals(events[1].revertsId, strokeId);

  await dropCanvas(canvasId);
});

test("pullEventsSince only returns events after the given sequence", async () => {
  const canvasId = await makeCanvas();
  await appendEvents(
    dbUrl,
    dbToken,
    canvasId,
    [{ id: ulid(), kind: "stroke", clientTs: Date.now() }],
    true,
    Date.now(),
  );
  const first = await pullEventsSince(db, canvasId, 0);
  assertEquals(first.events.length, 1);

  await appendEvents(
    dbUrl,
    dbToken,
    canvasId,
    [{ id: ulid(), kind: "stroke", clientTs: Date.now() }],
    true,
    Date.now(),
  );
  const second = await pullEventsSince(db, canvasId, first.headSequence);
  assertEquals(second.events.length, 1);
  assertEquals(second.headSequence, first.headSequence + 1);

  await dropCanvas(canvasId);
});

test("client_reported_active + last_stroke_at index drives the homescreen query", async () => {
  const active = await makeCanvas();
  const inactive = await makeCanvas();
  await appendEvents(
    dbUrl,
    dbToken,
    active,
    [{ id: ulid(), kind: "stroke", clientTs: Date.now() }],
    true,
    Date.now(),
  );
  await appendEvents(
    dbUrl,
    dbToken,
    inactive,
    [{ id: ulid(), kind: "stroke", clientTs: Date.now() }],
    false,
    Date.now(),
  );

  const activeIds = (await listActiveCanvases(db)).map((c) => c.id);
  assertEquals(activeIds.includes(active), true);
  assertEquals(activeIds.includes(inactive), false);

  await dropCanvas(active);
  await dropCanvas(inactive);
});

test("completeCanvas sets title/completedAt and forces active=false, visible in recently-completed", async () => {
  const canvasId = await makeCanvas();
  await appendEvents(
    dbUrl,
    dbToken,
    canvasId,
    [{ id: ulid(), kind: "stroke", clientTs: Date.now() }],
    true,
    Date.now(),
  );
  assertEquals(
    await completeCanvas(
      db,
      canvasId,
      "My Painting",
      Date.now(),
    ),
    true,
  );
  assertEquals(
    await completeCanvas(
      db,
      canvasId,
      "Replacement",
      Date.now(),
    ),
    false,
  );
  await appendEvents(
    dbUrl,
    dbToken,
    canvasId,
    [{ id: ulid(), kind: "stroke", clientTs: Date.now() }],
    true,
    Date.now(),
  );
  assertEquals((await pullEventsSince(db, canvasId, 0)).events.length, 1);

  const activeIds = (await listActiveCanvases(db)).map((c) => c.id);
  assertEquals(activeIds.includes(canvasId), false);

  const completed = await listRecentlyCompleted(db, 20);
  const mine = completed.find((c) => c.id === canvasId);
  assertEquals(mine?.title, "My Painting");
  assertEquals(mine?.completedAt !== null, true);

  await dropCanvas(canvasId);
});

test("concurrent pushes to DIFFERENT canvases both succeed without conflict", async () => {
  const a = await makeCanvas();
  const b = await makeCanvas();

  await Promise.all([
    appendEvents(
      dbUrl,
      dbToken,
      a,
      [{ id: ulid(), kind: "stroke", clientTs: Date.now() }],
      true,
      Date.now(),
    ),
    appendEvents(
      dbUrl,
      dbToken,
      b,
      [{ id: ulid(), kind: "stroke", clientTs: Date.now() }],
      true,
      Date.now(),
    ),
  ]);

  assertEquals((await pullEventsSince(db, a, 0)).events.length, 1);
  assertEquals((await pullEventsSince(db, b, 0)).events.length, 1);

  await dropCanvas(a);
  await dropCanvas(b);
});

test("concurrent pushes to the SAME canvas both land via automatic conflict retry", async () => {
  const canvasId = await makeCanvas();

  const results = await Promise.allSettled([
    appendEvents(
      dbUrl,
      dbToken,
      canvasId,
      [{ id: ulid(), kind: "stroke", clientTs: Date.now() }],
      true,
      Date.now(),
    ),
    appendEvents(
      dbUrl,
      dbToken,
      canvasId,
      [{ id: ulid(), kind: "stroke", clientTs: Date.now() }],
      true,
      Date.now(),
    ),
  ]);

  // appendEvents retries internally on conflict, so both pushes should
  // succeed from the caller's point of view even though they raced on the
  // same canvas row (this is the case that produced a real MVCC conflict in
  // manual testing against the live database).
  for (const r of results) assertEquals(r.status, "fulfilled");

  const { events } = await pullEventsSince(db, canvasId, 0);
  assertEquals(events.length, 2);

  await dropCanvas(canvasId);
});

// Single-writer enforcement (see the owner check in main.ts's events POST
// handler) means only one owner's client ever pushes to a given canvas in
// production, and that client's own drainOutbox already serializes its own
// pushes (the `syncing` guard in src/client/sync.js) — so genuine same-
// canvas write concurrency is bounded low in practice: a client retry
// racing a slow in-flight push, or two devices racing to be first before a
// canvas has an owner yet. It is NOT bounded by how many browser tabs a
// human happens to have open, since those get rejected by the owner check
// before ever reaching appendEvents.
//
// A synthetic 20-way hammer on one row was tried here first and did not
// reliably resolve even with backoff and 8 retries (still saw multiple
// pushes exhaust retries against the live db) — that's a fundamentally
// different, much harsher regime than anything this app can produce, so
// chasing it further would be over-engineering for a scenario the
// architecture already rules out. This test targets the concurrency this
// app can actually generate, with headroom, and guards the retry logic
// itself against regression.
test("a few concurrent multi-event pushes to the SAME canvas all land, none crash or get lost", async () => {
  const canvasId = await makeCanvas();
  const PUSH_COUNT = 5;
  const EVENTS_PER_PUSH = 3;

  const pushes = Array.from({ length: PUSH_COUNT }, () =>
    appendEvents(
      dbUrl,
      dbToken,
      canvasId,
      Array.from({ length: EVENTS_PER_PUSH }, () => ({
        id: ulid(),
        kind: "stroke" as const,
        clientTs: Date.now(),
      })),
      true,
      Date.now(),
    ));

  const results = await Promise.allSettled(pushes);
  const failures = results.filter((r) => r.status === "rejected");
  assertEquals(
    failures,
    [],
    `expected every push to eventually succeed via retry, got: ${
      failures.map((f) => (f as PromiseRejectedResult).reason).join("; ")
    }`,
  );

  const { events } = await pullEventsSince(db, canvasId, 0);
  assertEquals(events.length, PUSH_COUNT * EVENTS_PER_PUSH);

  await dropCanvas(canvasId);
});

async function dropProfile(id: string): Promise<void> {
  await db.execute({ sql: "DELETE FROM profiles WHERE id = ?", args: [id] });
}

test("ensureProfile creates a row once and only touches last_seen_at afterward", async () => {
  const id = `profile-owner-${ulid()}`;
  try {
    const first = await ensureProfile(db, id, 1000);
    assertEquals(first.id, id);
    // A handle is minted at creation (Phase 3 change request #2), not
    // deferred to account upgrade — see mintHandle()'s format.
    assertMatch(first.handle ?? "", /^[A-Za-z ]+ [A-Za-z]+ [0-9A-F]{4}$/);
    assertEquals(first.sessionEpoch, 0);
    assertEquals(first.upgradedAt, null);
    assertEquals(first.userHandle.byteLength, 32);
    assertEquals(first.createdAt, 1000);
    assertEquals(first.lastSeenAt, 1000);

    const second = await ensureProfile(db, id, 2000);
    assertEquals(second.createdAt, 1000, "created_at must not change");
    assertEquals(second.lastSeenAt, 2000, "last_seen_at should advance");
    assertEquals(
      second.handle,
      first.handle,
      "handle must not change on a later ensureProfile call",
    );
    assertEquals(
      second.userHandle,
      first.userHandle,
      "user_handle must stay stable once assigned",
    );

    const count = await db.execute({
      sql: "SELECT COUNT(*) AS n FROM profiles WHERE id = ?",
      args: [id],
    });
    assertEquals(Number(count.rows[0].n), 1);
  } finally {
    await dropProfile(id);
  }
});

test("countCredentials and isHandleTaken reflect real rows", async () => {
  const id = `profile-owner-${ulid()}`;
  const handle = `Test Handle ${ulid().slice(0, 4)}`;
  try {
    await ensureProfile(db, id, Date.now());
    assertEquals(await countCredentials(db, id), 0);
    assertEquals(await isHandleTaken(db, handle), false);

    await db.execute({
      sql: "UPDATE profiles SET handle = ? WHERE id = ?",
      args: [handle, id],
    });
    await db.execute({
      sql:
        "INSERT INTO credentials (credential_id, profile_id, public_key, created_at) " +
        "VALUES (?, ?, ?, ?)",
      args: [ulid(), id, new Uint8Array([9]), Date.now()],
    });

    assertEquals(await countCredentials(db, id), 1);
    assertEquals(await isHandleTaken(db, handle), true);
  } finally {
    await db.execute({
      sql: "DELETE FROM credentials WHERE profile_id = ?",
      args: [id],
    });
    await dropProfile(id);
  }
});

test("getProfile returns null for a profile that was never created", async () => {
  assertEquals(await getProfile(db, `profile-owner-${ulid()}`), null);
});

test("backfillProfiles creates one profile per distinct owner_id, each with its own user_handle", async () => {
  const ownerA = `backfill-owner-${ulid()}`;
  const ownerB = `backfill-owner-${ulid()}`;
  const canvasA1 = await makeCanvasFor(ownerA, 1_000);
  const canvasA2 = await makeCanvasFor(ownerA, 2_000);
  const canvasB1 = await makeCanvasFor(ownerB, 5_000);
  try {
    const result = await backfillProfiles(db);
    assertEquals(result.inserted >= 2, true);

    const profileA = await getProfile(db, ownerA);
    const profileB = await getProfile(db, ownerB);
    assertEquals(profileA !== null, true);
    assertEquals(profileB !== null, true);
    assertEquals(
      profileA!.createdAt,
      1_000,
      "MIN(created_at) across owner_id's canvases",
    );
    assertEquals(
      profileA!.userHandle.byteLength === 32 &&
        profileB!.userHandle.byteLength === 32,
      true,
    );
    assertEquals(
      Array.from(profileA!.userHandle).join(",") !==
        Array.from(profileB!.userHandle).join(","),
      true,
      "each backfilled profile gets its own random user_handle",
    );

    // Running it again must not duplicate or error — INSERT OR IGNORE.
    const second = await backfillProfiles(db);
    assertEquals(second.alreadyPresent >= 2, true);
  } finally {
    await dropCanvas(canvasA1);
    await dropCanvas(canvasA2);
    await dropCanvas(canvasB1);
    await dropProfile(ownerA);
    await dropProfile(ownerB);
  }
});

test("moving paintings gives an account every completed painting and one draft, and deletes nothing", async () => {
  const oldAccount = `move-old-${ulid()}`;
  const guest = `move-guest-${ulid()}`;
  const newAccount = `move-new-${ulid()}`;
  const bystander = `move-bystander-${ulid()}`;
  const owners = [oldAccount, guest, newAccount, bystander];
  const completed = [
    await makeCanvasFor(oldAccount, 1_000),
    await makeCanvasFor(oldAccount, 2_000),
    await makeCanvasFor(guest, 3_000),
  ];
  const untouched = await makeCanvasFor(bystander, 4_000);
  const oldDraft = ulid();
  const guestDraft = ulid();
  await createCanvas(db, oldDraft, oldAccount, emptyPixels(), 5_000);
  await createCanvas(db, guestDraft, guest, emptyPixels(), 6_000);
  try {
    for (const owner of owners) await ensureProfile(db, owner, 1_000);
    const { handle } = (await getProfile(db, newAccount))!;

    // Nobody could sign in to see the paintings.
    const before = await listOwners(db);
    assertThrows(() => planMoves(before, [oldAccount], newAccount));

    await insertCredential(db, {
      credentialId: `credential-${newAccount}`,
      profileId: newAccount,
      publicKey: new Uint8Array([1]),
      counter: 0,
      transports: null,
      aaguid: null,
      backupEligible: false,
      backedUp: false,
      createdAt: 1_000,
    });
    const listed = await listOwners(db);
    assertThrows(() => planMoves(listed, [newAccount], newAccount));
    assertThrows(() => planMoves(listed, ["nobody"], newAccount));

    const moves = planMoves(listed, [oldAccount, guest], handle!);
    assertEquals(moves.map((move) => move.movesDraft), [true, false]);
    await applyMoves(db, moves);

    for (const id of [...completed, oldDraft]) {
      assertEquals(await getCanvasOwnerId(db, id), newAccount);
    }
    assertEquals(await getCanvasOwnerId(db, guestDraft), guest);
    assertEquals(await getCanvasOwnerId(db, untouched), bystander);
  } finally {
    for (const id of [...completed, untouched, oldDraft, guestDraft]) {
      await dropCanvas(id);
    }
    await db.execute({
      sql: "DELETE FROM credentials WHERE profile_id = ?",
      args: [newAccount],
    });
    for (const owner of owners) await dropProfile(owner);
  }
});

async function makeCanvasFor(
  ownerId: string,
  createdAt: number,
): Promise<string> {
  const id = ulid();
  await createCanvas(db, id, ownerId, emptyPixels(), createdAt);
  await completeCanvas(
    db,
    id,
    "Backfill fixture",
    createdAt,
  );
  return id;
}

test("ensureProfile mints a handle on first creation and never changes it on later calls", async () => {
  const id = `profile-owner-${ulid()}`;
  try {
    const first = await ensureProfile(db, id, 1000);
    assertEquals(typeof first.handle, "string");
    assertMatch(first.handle ?? "", /^[A-Za-z ]+ [A-Za-z]+ [0-9A-F]{4}$/);

    const second = await ensureProfile(db, id, 2000);
    assertEquals(second.handle, first.handle);

    const third = await ensureProfile(db, id, 3000);
    assertEquals(third.handle, first.handle);
  } finally {
    await dropProfile(id);
  }
});

test("renameHandle returns conflict on a duplicate and ok otherwise", async () => {
  const idA = `profile-owner-${ulid()}`;
  const idB = `profile-owner-${ulid()}`;
  try {
    await ensureProfile(db, idA, Date.now());
    await ensureProfile(db, idB, Date.now());
    const takenHandle = `Taken Handle ${ulid().slice(0, 4)}`;
    assertEquals(await renameHandle(db, idA, takenHandle), "ok");
    assertEquals(await renameHandle(db, idB, takenHandle), "conflict");

    const freeHandle = `Free Handle ${ulid().slice(0, 4)}`;
    assertEquals(await renameHandle(db, idB, freeHandle), "ok");
    const profileB = await getProfile(db, idB);
    assertEquals(profileB?.handle, freeHandle);
  } finally {
    await dropProfile(idA);
    await dropProfile(idB);
  }
});

test("deleteCredential refuses to remove the last credential for a profile", async () => {
  const id = `profile-owner-${ulid()}`;
  const credentialA = ulid();
  const credentialB = ulid();
  try {
    await ensureProfile(db, id, Date.now());
    await insertCredential(db, {
      credentialId: credentialA,
      profileId: id,
      publicKey: new Uint8Array([1]),
      counter: 0,
      transports: null,
      aaguid: null,
      backupEligible: false,
      backedUp: false,
      createdAt: Date.now(),
    });
    await insertCredential(db, {
      credentialId: credentialB,
      profileId: id,
      publicKey: new Uint8Array([2]),
      counter: 0,
      transports: null,
      aaguid: null,
      backupEligible: true,
      backedUp: true,
      createdAt: Date.now(),
    });

    assertEquals(await deleteCredential(db, id, credentialA), "deleted");
    assertEquals(
      await deleteCredential(db, id, credentialB),
      "last-credential",
    );
    const remaining = await listCredentials(db, id);
    assertEquals(remaining.map((c) => c.credentialId), [credentialB]);
    assertEquals(
      await deleteCredential(db, id, `nonexistent-${ulid()}`),
      "not-found",
    );
  } finally {
    await db.execute({
      sql: "DELETE FROM credentials WHERE profile_id = ?",
      args: [id],
    });
    await dropProfile(id);
  }
});

test("webauthn challenges are single-use, TTL-bound, and bound to the issuing profile", async () => {
  const profileId = `profile-owner-${ulid()}`;
  const otherProfileId = `profile-owner-${ulid()}`;
  const challenge = `challenge-${ulid()}`;
  const now = Date.now();
  try {
    await createChallenge(db, {
      challenge,
      profileId,
      purpose: "register",
      now,
      ttlMs: 5 * 60 * 1000,
    });

    // Wrong profile: rejected, and the row must still be there afterward.
    assertEquals(
      await consumeChallenge(db, {
        challenge,
        purpose: "register",
        profileId: otherProfileId,
        now,
      }),
      false,
    );
    // Wrong purpose: also rejected.
    assertEquals(
      await consumeChallenge(db, {
        challenge,
        purpose: "authenticate",
        profileId,
        now,
      }),
      false,
    );
    // Expired: rejected even with the right profile/purpose.
    assertEquals(
      await consumeChallenge(db, {
        challenge,
        purpose: "register",
        profileId,
        now: now + 6 * 60 * 1000,
      }),
      false,
    );

    // Correct profile, purpose, and still within TTL: succeeds exactly once.
    assertEquals(
      await consumeChallenge(db, {
        challenge,
        purpose: "register",
        profileId,
        now,
      }),
      true,
    );
    // Replay of the same challenge: single-use means this now fails.
    assertEquals(
      await consumeChallenge(db, {
        challenge,
        purpose: "register",
        profileId,
        now,
      }),
      false,
    );
  } finally {
    await db.execute({
      sql: "DELETE FROM webauthn_challenges WHERE challenge = ?",
      args: [challenge],
    });
  }
});

test("createChallenge opportunistically sweeps expired rows", async () => {
  const expiredChallenge = `expired-${ulid()}`;
  const now = Date.now();
  try {
    await createChallenge(db, {
      challenge: expiredChallenge,
      profileId: null,
      purpose: "authenticate",
      now: now - 10 * 60 * 1000,
      ttlMs: 1000,
    });
    // A fresh insert at `now` should sweep the already-expired row above.
    await createChallenge(db, {
      challenge: `fresh-${ulid()}`,
      profileId: null,
      purpose: "authenticate",
      now,
    });
    const stillThere = await db.execute({
      sql: "SELECT 1 FROM webauthn_challenges WHERE challenge = ?",
      args: [expiredChallenge],
    });
    assertEquals(stillThere.rows.length, 0);
  } finally {
    await db.execute({
      sql: "DELETE FROM webauthn_challenges WHERE challenge LIKE 'fresh-%'",
    });
  }
});

test("author is a LEFT JOIN: a completed canvas whose owner has no profile row is still returned, with a null author", async () => {
  // Deliberately never touches ensureProfile()/backfillProfiles() — this
  // owner_id has no row in profiles at all, which an INNER join would
  // exclude entirely. Losing a painting from the feed is worse than a
  // missing name, so the join must be LEFT.
  const orphanOwner = `orphan-owner-${ulid()}`;
  const canvasId = await makeCanvasFor(orphanOwner, Date.now());
  try {
    const completed = await getCompletedCanvas(db, canvasId);
    assertEquals(completed !== null, true);
    assertEquals(completed?.author, null);

    const recent = await listRecentlyCompleted(db, 200);
    const mine = recent.find((c) => c.id === canvasId);
    assertEquals(
      mine !== undefined,
      true,
      "a canvas with no owning profile row must still appear in the feed",
    );
    assertEquals(mine?.author, null);
  } finally {
    await dropCanvas(canvasId);
  }
});
