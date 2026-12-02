import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { createPool } from "../../src/db.js";
import { loadMigrations, migrate } from "../../src/migrate.js";
import { createTestDatabase } from "./helpers.js";

// scripts/metrics.sql is run by hand in Supabase's SQL editor. These tests keep it working
// as the schema changes, and check its numbers on a small, known set of learners.

const db = await createTestDatabase();
let pool: pg.Pool;
const queries = new Map<string, string>();

beforeAll(async () => {
  pool = createPool(db.url);
  await migrate(pool, await loadMigrations(new URL("../../migrations/", import.meta.url)));
  const sql = await readFile(new URL("../../../../scripts/metrics.sql", import.meta.url), "utf8");
  for (const part of sql.split(/^-- @query /m).slice(1)) {
    const [name, ...body] = part.split("\n");
    queries.set(name!.trim(), body.join("\n"));
  }
});

afterAll(async () => {
  await pool.end();
  await db.drop();
});

async function run(name: string) {
  const sql = queries.get(name);
  if (!sql) throw new Error(`no @query ${name} in metrics.sql`);
  return (await pool.query(sql)).rows;
}

async function learner() {
  const id = randomUUID();
  await pool.query("insert into app.users (id) values ($1)", [id]);
  return id;
}

// One event `daysAgo` local days back.
async function event(userId: string, daysAgo: number, kind = "clip_viewed", clipId = "es-v1", payload: object = {}) {
  await pool.query(
    `insert into app.events (user_id, id, kind, clip_id, payload, occurred_at, day)
     values ($1, $2, $3, $4, $5, now() - make_interval(days => $6), current_date - $6::int)`,
    [userId, randomUUID(), kind, clipId, payload, daysAgo],
  );
}

async function xpOn(userId: string, daysAgo: number[], goalHit = false) {
  for (const d of daysAgo) {
    await pool.query(
      "insert into app.daily_progress (user_id, day, xp, goal_hit) values ($1, current_date - $2::int, 10, $3)",
      [userId, d, goalHit],
    );
  }
}

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

describe("metrics.sql", () => {
  it("has every query the tests expect", () => {
    expect([...queries.keys()]).toEqual(["daily_active", "weekly_active", "retention", "streaks", "first_session", "hardest_clips"]);
  });

  describe("on a known set of learners", () => {
    beforeAll(async () => {
      // An old cohort, all starting 40 days ago, so every return window has passed.
      const keen = await learner(); // back on days 1, 7 and 30; 12 clips and the goal on day 0
      for (let i = 0; i < 12; i++) await event(keen, 40);
      await xpOn(keen, [40], true);
      for (const d of [39, 33, 10]) await event(keen, d);
      const once = await learner(); // never came back
      await event(once, 40);
      const nextDay = await learner(); // came back on day 1 only
      await event(nextDay, 40);
      await event(nextDay, 39);

      // Learners who started today, with quiz and review answers.
      const quizzer = await learner();
      for (const firstTry of [false, false, true, true, true]) await event(quizzer, 0, "quiz_answered", "es-q1", { firstTry });
      for (const firstTry of [false, true, true, true]) await event(quizzer, 0, "quiz_answered", "es-q2", { firstTry });
      const reviewer = await learner();
      for (const grade of ["again", "again", "again", "again", "good"]) await event(reviewer, 0, "review_graded", "es-v1", { grade });

      // Streaks come from daily XP alone.
      await xpOn(await learner(), [0, 1, 2]); // current, 3 days
      await xpOn(await learner(), range(1, 7)); // current through yesterday, 7 days
      await xpOn(await learner(), range(2, 10)); // ended two days ago
    });

    it("counts daily and weekly active learners", async () => {
      const daily = await run("daily_active");
      expect(Number(daily[0].learners)).toBe(2); // the quizzer and the reviewer, today
      // + keen 10 days ago; everything else is more than 30 days old.
      expect(daily.reduce((n, r) => n + Number(r.learners), 0)).toBe(3);

      const weekly = await run("weekly_active");
      expect(weekly.length).toBeGreaterThan(0);
    });

    it("works out day-1, day-7 and day-30 returns for a finished cohort", async () => {
      const rows = await run("retention");
      const old = rows.find((r) => Number(r.new_learners) === 3)!;
      expect([old.day1_pct, old.day7_pct, old.day30_pct].map(Number)).toEqual([66.7, 33.3, 33.3]);
    });

    it("leaves a cohort's returns empty until they could have happened", async () => {
      const rows = await run("retention");
      const today = rows.find((r) => Number(r.new_learners) === 2)!;
      expect([today.day1_pct, today.day7_pct, today.day30_pct]).toEqual([null, null, null]);
    });

    it("buckets current streaks and ignores broken ones", async () => {
      const rows = await run("streaks");
      // keen's XP day (40 days ago) and the streak that ended two days ago aren't current.
      expect(rows.map((r) => [r.streak_days, Number(r.learners)])).toEqual([
        ["3", 1],
        ["7-29", 1],
      ]);
    });

    it("summarises the first day of a cohort", async () => {
      const rows = await run("first_session");
      const old = rows.find((r) => Number(r.new_learners) === 3)!;
      expect(Number(old.median_clips)).toBe(1);
      expect(Number(old.viewed_10_plus)).toBe(1);
      expect(Number(old.hit_goal)).toBe(1);
    });

    it("ranks clips by how often they're missed, once they have 5 answers", async () => {
      const rows = await run("hardest_clips");
      expect(rows.map((r) => [r.clip_id, Number(r.missed_pct)])).toEqual([
        ["es-v1", 80],
        ["es-q1", 40],
      ]);
    });
  });
});
