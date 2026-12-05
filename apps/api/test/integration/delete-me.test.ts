import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { startTestApi } from "./helpers.js";

const { app, pool, as, stop } = await startTestApi();
afterAll(stop);

async function learnerWithData() {
  const user = randomUUID();
  await app.inject({ method: "PATCH", url: "/me", headers: as(user), payload: { learningLang: "es" } });
  const events = [
    { id: randomUUID(), kind: "quiz_answered", clipId: "es-q1", occurredAt: new Date().toISOString(), payload: { firstTry: true } },
  ];
  await app.inject({ method: "POST", url: "/events", headers: as(user), payload: { events } });
  return user;
}

const counts = async (user: string) =>
  (
    await pool.query(
      `select (select count(*) from app.users where id = $1)::int as users,
              (select count(*) from app.events where user_id = $1)::int as events,
              (select count(*) from app.cards where user_id = $1)::int as cards,
              (select count(*) from app.daily_progress where user_id = $1)::int as days`,
      [user],
    )
  ).rows[0];

describe("DELETE /me", () => {
  it("removes the profile, events, cards and progress", async () => {
    const user = await learnerWithData();
    expect(await counts(user)).toEqual({ users: 1, events: 1, cards: 1, days: 1 });
    const res = await app.inject({ method: "DELETE", url: "/me", headers: as(user) });
    expect(res.statusCode).toBe(204);
    expect(await counts(user)).toEqual({ users: 0, events: 0, cards: 0, days: 0 });
  });

  it("leaves other learners alone", async () => {
    const alice = await learnerWithData();
    const bob = await learnerWithData();
    await app.inject({ method: "DELETE", url: "/me", headers: as(alice) });
    expect(await counts(bob)).toEqual({ users: 1, events: 1, cards: 1, days: 1 });
  });

  it("is safe to repeat", async () => {
    const user = await learnerWithData();
    await app.inject({ method: "DELETE", url: "/me", headers: as(user) });
    expect((await app.inject({ method: "DELETE", url: "/me", headers: as(user) })).statusCode).toBe(204);
  });

  it("requires a token", async () => {
    expect((await app.inject({ method: "DELETE", url: "/me" })).statusCode).toBe(401);
  });
});

// On Supabase, the sign-in record (and any saved email) lives in auth.users. This database gets a
// small stand-in for it, with Supabase's sessions table hanging off it the same way.
const supa = await startTestApi();
afterAll(supa.stop);
await supa.pool.query(`
  create schema auth;
  create table auth.users (id uuid primary key, email text, is_anonymous boolean not null default false);
  create table auth.sessions (id uuid primary key, user_id uuid not null references auth.users (id) on delete cascade);
`);

describe("DELETE /me on Supabase", () => {

  async function signedUp(email: string | null) {
    const user = randomUUID();
    await supa.pool.query("insert into auth.users (id, email, is_anonymous) values ($1, $2, $3)", [user, email, email === null]);
    await supa.pool.query("insert into auth.sessions (id, user_id) values ($1, $2)", [randomUUID(), user]);
    await supa.app.inject({ method: "PATCH", url: "/me", headers: supa.as(user), payload: { learningLang: "es" } });
    return user;
  }
  const signIns = async (user: string) =>
    (
      await supa.pool.query(
        `select (select count(*) from auth.users where id = $1)::int as users,
                (select count(*) from auth.sessions where user_id = $1)::int as sessions,
                (select count(*) from app.users where id = $1)::int as profiles`,
        [user],
      )
    ).rows[0];

  it("erases the sign-in record and its saved email along with the data", async () => {
    const user = await signedUp("learner@example.com");
    expect((await supa.app.inject({ method: "DELETE", url: "/me", headers: supa.as(user) })).statusCode).toBe(204);
    expect(await signIns(user)).toEqual({ users: 0, sessions: 0, profiles: 0 });
    const { rows } = await supa.pool.query("select count(*)::int as n from auth.users where email = 'learner@example.com'");
    expect(rows[0].n).toBe(0);
  });

  it("erases a guest's sign-in record too", async () => {
    const guest = await signedUp(null);
    await supa.app.inject({ method: "DELETE", url: "/me", headers: supa.as(guest) });
    expect(await signIns(guest)).toEqual({ users: 0, sessions: 0, profiles: 0 });
  });

  it("leaves other people's sign-in records alone", async () => {
    const alice = await signedUp("alice@example.com");
    const bob = await signedUp("bob@example.com");
    await supa.app.inject({ method: "DELETE", url: "/me", headers: supa.as(alice) });
    expect(await signIns(bob)).toEqual({ users: 1, sessions: 1, profiles: 1 });
  });

  it("is safe to repeat", async () => {
    const user = await signedUp("again@example.com");
    await supa.app.inject({ method: "DELETE", url: "/me", headers: supa.as(user) });
    expect((await supa.app.inject({ method: "DELETE", url: "/me", headers: supa.as(user) })).statusCode).toBe(204);
  });

  it("keeps the data if the sign-in record can't be deleted, so a retry can finish the job", async () => {
    const user = await signedUp("stuck@example.com");
    // Something outside our control blocks deleting the sign-in record.
    await supa.pool.query(`
      create table auth.blocker (user_id uuid references auth.users (id));
      insert into auth.blocker values ('${user}');
    `);
    try {
      expect((await supa.app.inject({ method: "DELETE", url: "/me", headers: supa.as(user) })).statusCode).toBe(500);
      expect(await signIns(user)).toEqual({ users: 1, sessions: 1, profiles: 1 });
      await supa.pool.query("drop table auth.blocker");
      expect((await supa.app.inject({ method: "DELETE", url: "/me", headers: supa.as(user) })).statusCode).toBe(204);
      expect(await signIns(user)).toEqual({ users: 0, sessions: 0, profiles: 0 });
    } finally {
      await supa.pool.query("drop table if exists auth.blocker");
    }
  });
});
