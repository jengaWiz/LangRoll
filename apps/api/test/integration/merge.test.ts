import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { startTestApi } from "./helpers.js";

const { app, pool, as, asAccount, stop } = await startTestApi();
afterAll(stop);

// A learner with a profile, created `ageDays` ago.
async function learner(settings: { lang?: string | null; goal?: number; tz?: string } = {}, ageDays = 0) {
  const id = randomUUID();
  await pool.query(
    `insert into app.users (id, learning_lang, daily_goal_xp, timezone, created_at)
     values ($1, $2, $3, $4, now() - make_interval(days => $5))`,
    [id, settings.lang === undefined ? "es" : settings.lang, settings.goal ?? 60, settings.tz ?? "UTC", ageDays],
  );
  return id;
}

// One active day `daysAgo` back: an event, and that day's XP.
async function activeOn(user: string, daysAgo: number, xp: number) {
  await pool.query(
    `insert into app.events (user_id, id, kind, clip_id, occurred_at, day, xp_awarded)
     values ($1, $2, 'clip_viewed', 'es-v1', now() - make_interval(days => $3), current_date - $3::int, 0)`,
    [user, randomUUID(), daysAgo],
  );
  await pool.query(
    "insert into app.daily_progress (user_id, day, xp, goal_hit) values ($1, current_date - $2::int, $3, $3 >= 60)",
    [user, daysAgo, xp],
  );
}

async function card(user: string, clipId: string, reps: number) {
  await pool.query(
    "insert into app.cards (user_id, clip_id, due_at, interval_days, reps) values ($1, $2, now(), $3::int, $3::int)",
    [user, clipId, reps],
  );
}

const merge = (account: string, guestToken: string) =>
  app.inject({ method: "POST", url: "/me/merge", headers: asAccount(account), payload: { guestToken } });

async function state(user: string) {
  const q = async (sql: string) => (await pool.query(sql, [user])).rows;
  return {
    exists: (await q("select 1 from app.users where id = $1")).length === 1,
    days: Object.fromEntries(
      (await q("select (current_date - day) as ago, xp from app.daily_progress where user_id = $1")).map((r) => [r.ago, r.xp]),
    ),
    cards: Object.fromEntries((await q("select clip_id, reps from app.cards where user_id = $1")).map((r) => [r.clip_id, r.reps])),
    events: (await q("select count(*)::int as n from app.events where user_id = $1"))[0].n as number,
    feedback: (await q("select message from app.feedback where user_id = $1")).map((r) => r.message),
    profile: (await q("select learning_lang as lang, daily_goal_xp as goal, timezone as tz from app.users where id = $1"))[0],
  };
}

describe("POST /me/merge", () => {
  describe("when the account has the longer history", () => {
    it("keeps both histories, and the account's version where both have data", async () => {
      const account = await learner({ lang: "es", goal: 60, tz: "America/New_York" }, 30);
      for (const ago of [5, 4, 3]) await activeOn(account, ago, 40);
      await card(account, "es-v1", 4);
      const guest = await learner({ lang: "fr", goal: 100, tz: "Europe/Paris" });
      await activeOn(guest, 3, 90); // the same day as the account
      await activeOn(guest, 0, 20); // a day only the guest has
      await card(guest, "es-v1", 1);
      await card(guest, "es-q1", 2);
      await pool.query("insert into app.feedback (user_id, message) values ($1, 'love it')", [guest]);

      const res = await merge(account, guest);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ merged: true, kept: "account" });

      const after = await state(account);
      expect(after.days).toEqual({ 5: 40, 4: 40, 3: 40, 0: 20 });
      expect(after.cards).toEqual({ "es-v1": 4, "es-q1": 2 });
      expect(after.events).toBe(5);
      expect(after.feedback).toEqual(["love it"]);
      expect(after.profile).toEqual({ lang: "es", goal: 60, tz: "America/New_York" });
      expect((await state(guest)).exists).toBe(false);
    });
  });

  describe("when the guest has the longer history", () => {
    it("takes the guest's version where both have data", async () => {
      const account = await learner({ lang: "es", goal: 30 }, 30);
      await activeOn(account, 2, 30);
      await card(account, "es-v1", 1);
      const guest = await learner({ lang: "ja", goal: 100, tz: "Asia/Tokyo" });
      for (const ago of [2, 1, 0]) await activeOn(guest, ago, 70);
      await card(guest, "es-v1", 5);

      expect((await merge(account, guest)).json()).toEqual({ merged: true, kept: "guest" });
      const after = await state(account);
      expect(after.days).toEqual({ 2: 70, 1: 70, 0: 70 });
      expect(after.cards).toEqual({ "es-v1": 5 });
      expect(after.profile).toEqual({ lang: "ja", goal: 100, tz: "Asia/Tokyo" });
    });
  });

  it("breaks a tie in active days in favour of the older account", async () => {
    const account = await learner({ goal: 30 }, 1);
    await activeOn(account, 1, 10);
    const olderGuest = await learner({ goal: 100 }, 5);
    await activeOn(olderGuest, 1, 99);
    expect((await merge(account, olderGuest)).json()).toEqual({ merged: true, kept: "guest" });
    expect((await state(account)).days).toEqual({ 1: 99 });
  });

  it("joins the streak across both devices", async () => {
    const account = await learner({}, 10);
    for (const ago of [3, 2]) await activeOn(account, ago, 30);
    const guest = await learner();
    for (const ago of [1, 0]) await activeOn(guest, ago, 30);
    await merge(account, guest);
    const progress = (await app.inject({ method: "GET", url: "/me/progress", headers: asAccount(account) })).json();
    expect(progress.streak.current).toBe(4);
    expect(progress.totalXp).toBe(120);
  });

  it("fills in a language the winning account never picked", async () => {
    const account = await learner({ lang: null }, 10);
    for (const ago of [3, 2]) await activeOn(account, ago, 30);
    const guest = await learner({ lang: "fr" });
    expect((await merge(account, guest)).json().kept).toBe("account");
    expect((await state(account)).profile.lang).toBe("fr");
  });

  it("creates the account's profile if this is its first request", async () => {
    const account = randomUUID();
    const guest = await learner({ lang: "fr" });
    await activeOn(guest, 0, 30);
    expect((await merge(account, guest)).json()).toEqual({ merged: true, kept: "guest" });
    expect((await state(account)).days).toEqual({ 0: 30 });
  });

  it("has nothing to move for a guest the server never saw", async () => {
    const account = await learner();
    expect((await merge(account, randomUUID())).json()).toEqual({ merged: false, kept: "account" });
  });

  it("has nothing to move when the guest was upgraded into this account", async () => {
    const account = await learner();
    await activeOn(account, 0, 30);
    expect((await merge(account, account)).json()).toEqual({ merged: false, kept: "account" });
    expect((await state(account)).exists).toBe(true);
  });

  it("is safe to repeat", async () => {
    const account = await learner({}, 10);
    const guest = await learner();
    await activeOn(guest, 0, 30);
    await merge(account, guest);
    expect((await merge(account, guest)).json()).toEqual({ merged: false, kept: "account" });
    expect((await state(account)).days).toEqual({ 0: 30 });
  });

  describe("refuses", () => {
    it("a guest merging into anything", async () => {
      const guest = await learner();
      const other = await learner();
      const res = await app.inject({ method: "POST", url: "/me/merge", headers: as(guest), payload: { guestToken: other } });
      expect(res.statusCode).toBe(403);
      expect((await state(other)).exists).toBe(true);
    });

    it("merging a signed-in account, which would let anyone with its token empty it", async () => {
      const account = await learner();
      const victim = await learner();
      await activeOn(victim, 0, 30);
      const res = await merge(account, `account.${victim}`);
      expect(res.statusCode).toBe(403);
      expect((await state(victim)).days).toEqual({ 0: 30 });
    });

    it("a bad guest token without signing the caller out", async () => {
      const res = await merge(await learner(), "not-a-token");
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe("invalid_request");
    });

    it("a missing guest token or extra fields", async () => {
      const account = await learner();
      for (const payload of [{}, { guestToken: randomUUID(), userId: randomUUID() }]) {
        const res = await app.inject({ method: "POST", url: "/me/merge", headers: asAccount(account), payload });
        expect(res.statusCode).toBe(400);
      }
    });

    it("a caller with no token", async () => {
      const res = await app.inject({ method: "POST", url: "/me/merge", payload: { guestToken: randomUUID() } });
      expect(res.statusCode).toBe(401);
    });
  });
});
