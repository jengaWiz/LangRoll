-- LangRoll product metrics: who comes back, and what's hard.
--
-- Read-only. Run one query at a time in Supabase's SQL editor (select it, then "Run selected"),
-- since the editor only shows the last result of a multi-statement run.
--
-- Definitions
--   active on a day: the learner sent at least one event that day. Days are the learner's own
--                    local days (app.events.day), the same days their streak counts.
--   first day:       the learner's first active day. New learners are grouped by the week
--                    (Monday) of their first day.
--   day-N return:    active exactly N days after their first day, the usual way apps measure
--                    retention. A cohort's figure stays empty until every learner in it could
--                    have reached day N.
--   streak:          consecutive local days with any XP, as the app shows it.
--
-- Each query starts with an "@query" line; the API's integration tests run every one of them
-- against seeded data, so a schema change that breaks them fails CI.

-- @query daily_active
-- Learners active on each of the last 30 days.
select day, count(distinct user_id) as learners
  from app.events
 where day >= current_date - 30
 group by day
 order by day desc;

-- @query weekly_active
-- Learners active in each of the last 12 weeks (weeks start on Monday).
select date_trunc('week', day)::date as week, count(distinct user_id) as learners
  from app.events
 where day >= date_trunc('week', current_date)::date - 7 * 11
 group by 1
 order by 1 desc;

-- @query retention
-- Day-1, day-7 and day-30 return rates for each weekly cohort of new learners.
with first_days as (
  select user_id, min(day) as first_day from app.events group by user_id
),
returned as (
  select f.user_id, date_trunc('week', f.first_day)::date as cohort, f.first_day,
         bool_or(e.day = f.first_day + 1)  as d1,
         bool_or(e.day = f.first_day + 7)  as d7,
         bool_or(e.day = f.first_day + 30) as d30
    from first_days f
    join app.events e using (user_id)
   group by f.user_id, f.first_day
)
select cohort,
       count(*) as new_learners,
       case when max(first_day) + 1  < current_date
            then round(100.0 * count(*) filter (where d1)  / count(*), 1) end as day1_pct,
       case when max(first_day) + 7  < current_date
            then round(100.0 * count(*) filter (where d7)  / count(*), 1) end as day7_pct,
       case when max(first_day) + 30 < current_date
            then round(100.0 * count(*) filter (where d30) / count(*), 1) end as day30_pct
  from returned
 group by cohort
 order by cohort desc;

-- @query streaks
-- How many learners have a current streak of each length. A streak is still current if its
-- last day was today or yesterday.
with active as (
  select user_id, day from app.daily_progress where xp > 0
),
runs as (
  select user_id, day, day - (row_number() over (partition by user_id order by day))::int as run
    from active
),
current_runs as (
  select user_id, count(*) as days
    from runs
   group by user_id, run
  having max(day) >= current_date - 1
)
select case when days >= 30 then '30+' when days >= 7 then '7-29' else days::text end as streak_days,
       count(*) as learners
  from current_runs
 group by 1
 order by min(days);

-- @query first_session
-- What new learners did on their first day, by weekly cohort: how many clips they viewed,
-- and how many hit their daily goal.
with first_days as (
  select user_id, min(day) as first_day from app.events group by user_id
),
first_session as (
  select f.user_id, date_trunc('week', f.first_day)::date as cohort,
         count(*) filter (where e.kind = 'clip_viewed') as clips,
         coalesce(bool_or(p.goal_hit), false) as goal_hit
    from first_days f
    join app.events e on e.user_id = f.user_id and e.day = f.first_day
    left join app.daily_progress p on p.user_id = f.user_id and p.day = f.first_day
   group by f.user_id, f.first_day
)
select cohort,
       count(*) as new_learners,
       percentile_cont(0.5) within group (order by clips) as median_clips,
       count(*) filter (where clips >= 10) as viewed_10_plus,
       count(*) filter (where goal_hit) as hit_goal
  from first_session
 group by cohort
 order by cohort desc;

-- @query hardest_clips
-- Clips learners most often mark "again" in review, and quizzes most often missed on the
-- first try: candidates for clearer wording. Only clips with at least 5 answers are shown.
select clip_id,
       count(*) as answers,
       round(100.0 * count(*) filter (where kind = 'review_graded' and payload->>'grade' = 'again'
                                         or kind = 'quiz_answered' and payload->>'firstTry' = 'false')
             / count(*), 1) as missed_pct
  from app.events
 where kind in ('review_graded', 'quiz_answered')
 group by clip_id
having count(*) >= 5
 order by missed_pct desc, answers desc
 limit 25;
