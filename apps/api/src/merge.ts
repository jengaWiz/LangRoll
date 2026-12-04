import type { Db } from "./db.js";
import { ensureProfile } from "./users.js";

export interface MergeResult {
  // False when the guest had no data on the server, so there was nothing to move.
  merged: boolean;
  // Whose progress won where both had some: the account the learner signed in to, or the guest.
  kept: "account" | "guest";
}

/**
 * Moves a guest's progress into a signed-in account, then deletes the guest. Used when someone
 * signs in on a device where they'd been learning as a guest.
 *
 * Both histories are kept: every event, every active day and every word. Where both have the same
 * thing (the same day's XP, the same word's review card, the settings), the one with the longer
 * history wins: more active days, then the older account. Nothing is added together, so a day
 * learned on both devices isn't counted twice.
 */
export async function mergeGuest(db: Db, accountId: string, guestId: string): Promise<MergeResult> {
  await ensureProfile(db, accountId);

  return db.transaction(async (tx) => {
    // Lock both learners, always in the same order, so an upload to either one can't interleave
    // with the merge, and two merges can't deadlock.
    const { rows: locked } = await tx.query<{ id: string; created_at: Date }>(
      "select id, created_at from app.users where id = any($1::uuid[]) order by id for update",
      [[accountId, guestId]],
    );
    const guest = locked.find((r) => r.id === guestId);
    const account = locked.find((r) => r.id === accountId)!;
    if (!guest) return { merged: false, kept: "account" };

    const { rows: days } = await tx.query<{ user_id: string; days: number }>(
      "select user_id, count(distinct day)::int as days from app.events where user_id = any($1::uuid[]) group by user_id",
      [[accountId, guestId]],
    );
    const activeDays = (id: string) => days.find((d) => d.user_id === id)?.days ?? 0;
    const guestWins =
      activeDays(guestId) > activeDays(accountId) ||
      (activeDays(guestId) === activeDays(accountId) && guest.created_at < account.created_at);

    const args = [accountId, guestId, guestWins];

    // Event ids are generated on each device, so the two histories don't overlap.
    await tx.query(
      `insert into app.events (user_id, id, kind, clip_id, payload, occurred_at, received_at, xp_awarded, day)
       select $1, id, kind, clip_id, payload, occurred_at, received_at, xp_awarded, day
         from app.events where user_id = $2
       on conflict (user_id, id) do nothing`,
      args.slice(0, 2),
    );
    // A day learned on only one device comes across as it is; a day on both takes the winner's XP.
    await tx.query(
      `insert into app.daily_progress as d (user_id, day, xp, goal_hit)
       select $1, day, xp, goal_hit from app.daily_progress where user_id = $2
       on conflict (user_id, day) do update set xp = excluded.xp, goal_hit = excluded.goal_hit
        where $3::boolean`,
      args,
    );
    await tx.query(
      `insert into app.cards as c (user_id, clip_id, due_at, interval_days, ease, reps, lapses, updated_at)
       select $1, clip_id, due_at, interval_days, ease, reps, lapses, now() from app.cards where user_id = $2
       on conflict (user_id, clip_id) do update
         set due_at = excluded.due_at, interval_days = excluded.interval_days, ease = excluded.ease,
             reps = excluded.reps, lapses = excluded.lapses, updated_at = now()
        where $3::boolean`,
      args,
    );
    await tx.query("update app.feedback set user_id = $1 where user_id = $2", args.slice(0, 2));
    // The winner's settings. A language either one hasn't picked is filled in from the other.
    await tx.query(
      `update app.users a
          set learning_lang = case when $3::boolean then coalesce(g.learning_lang, a.learning_lang)
                                   else coalesce(a.learning_lang, g.learning_lang) end,
              daily_goal_xp = case when $3::boolean then g.daily_goal_xp else a.daily_goal_xp end,
              timezone      = case when $3::boolean then g.timezone else a.timezone end,
              updated_at    = now()
         from app.users g
        where a.id = $1 and g.id = $2`,
      args,
    );
    // Everything still on the guest was copied above; the cascade removes the originals.
    await tx.query("delete from app.users where id = $1", [guestId]);

    return { merged: true, kept: guestWins ? "guest" : "account" };
  });
}
