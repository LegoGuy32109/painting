/**
 * Moves paintings from one or more owners to an account. Use it when someone
 * signs up again after a cookie or passkey is lost, because the paintings still
 * belong to the old profile.
 *
 * With no --to it only lists every owner. With --to and --from it shows what
 * would move. Add --confirm to move it. Nothing is ever deleted.
 *
 * bun run move:paintings Production
 * bun run move:paintings Production \
 *   --from "<old handle or id>" --to "<new handle or id>" \
 *   --confirm Production --allow-production
 */
import { parseArgs } from "node:util";
import { type Client, mergeProfiles } from "../src/server/db.ts";
import {
  openEnvironmentDatabase,
  parseDatabaseEnvironment,
} from "./database-environment.ts";

export interface Owner {
  id: string;
  handle: string | null;
  /** Has a passkey, so somebody can sign in to it. */
  isAccount: boolean;
  completed: number;
  draftId: string | null;
}

export interface Move {
  from: Owner;
  to: Owner;
  /** False when the account already has a draft, which is limited to one. */
  movesDraft: boolean;
}

export async function listOwners(db: Client): Promise<Owner[]> {
  const result = await db.execute(
    "SELECT o.id, p.handle, " +
      "EXISTS (SELECT 1 FROM credentials WHERE profile_id = o.id) AS is_account, " +
      "(SELECT COUNT(*) FROM canvases WHERE owner_id = o.id AND completed_at IS NOT NULL) AS completed, " +
      "(SELECT id FROM canvases WHERE owner_id = o.id AND completed_at IS NULL) AS draft_id " +
      "FROM (SELECT id FROM profiles UNION SELECT owner_id FROM canvases) AS o " +
      "LEFT JOIN profiles AS p ON p.id = o.id " +
      "ORDER BY is_account DESC, completed DESC, o.id",
  );
  return result.rows.map((row) => ({
    id: String(row.id),
    handle: row.handle === null ? null : String(row.handle),
    isAccount: Number(row.is_account) === 1,
    completed: Number(row.completed),
    draftId: row.draft_id === null ? null : String(row.draft_id),
  }));
}

function findOwner(owners: Owner[], name: string): Owner {
  const owner = owners.find((o) => o.id === name || o.handle === name);
  if (!owner) throw new Error(`no owner has the handle or id "${name}"`);
  return owner;
}

export function planMoves(
  owners: Owner[],
  fromNames: string[],
  toName: string,
): Move[] {
  const to = findOwner(owners, toName);
  if (!to.isAccount) {
    throw new Error(`"${toName}" has no passkey, so nobody can sign in to it`);
  }
  const sources = new Set(fromNames.map((name) => findOwner(owners, name)));
  if (sources.has(to)) throw new Error("--from and --to are the same owner");

  let draftTaken = to.draftId !== null;
  return [...sources].map((from) => {
    const movesDraft = from.draftId !== null && !draftTaken;
    draftTaken ||= movesDraft;
    return { from, to, movesDraft };
  });
}

export async function applyMoves(db: Client, moves: Move[]): Promise<void> {
  for (const { from, to, movesDraft } of moves) {
    await mergeProfiles(db, {
      guestProfileId: from.id,
      accountProfileId: to.id,
      discardDraftId: null,
      reownDraftId: movesDraft ? from.draftId : null,
    });
  }
}

function describe(owner: Owner): string {
  return `${owner.handle ?? "(no handle)"} [${owner.id}] ` +
    `${owner.isAccount ? "account" : "guest"}, ` +
    `${owner.completed} completed, ${owner.draftId ? "1 draft" : "no draft"}`;
}

if (import.meta.main) {
  const { positionals, values } = parseArgs({
    args: Bun.argv.slice(2),
    allowPositionals: true,
    options: {
      from: { type: "string", multiple: true, default: [] },
      to: { type: "string" },
      confirm: { type: "string" },
      "allow-production": { type: "boolean", default: false },
    },
  });
  const environment = parseDatabaseEnvironment(positionals[0]);
  if (values.to ? values.from.length === 0 : values.from.length > 0) {
    throw new Error("pass --from and --to together");
  }
  const db = await openEnvironmentDatabase(environment);
  const owners = await listOwners(db);

  if (!values.to) {
    console.log(owners.map(describe).join("\n") || "No paintings.");
    process.exit(0);
  }

  const moves = planMoves(owners, values.from, values.to);
  console.log(`To:   ${describe(moves[0].to)}`);
  for (const { from, movesDraft } of moves) {
    console.log(`From: ${describe(from)}`);
    if (from.draftId && !movesDraft) {
      console.log("      Its draft stays, because an account has one draft.");
    }
  }

  if (values.confirm !== environment.label) {
    console.log(`Nothing moved. Pass --confirm ${environment.label} to move.`);
    process.exit(0);
  }
  if (environment.label === "Production" && !values["allow-production"]) {
    throw new Error("pass --allow-production as well to change production");
  }

  await applyMoves(db, moves);
  const after = findOwner(await listOwners(db), moves[0].to.id);
  console.log(`Moved. Now: ${describe(after)}`);
}
