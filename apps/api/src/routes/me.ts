import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { AuthError, requireCaller, type VerifyToken } from "../auth.js";
import { deck, dueReviews } from "../cards.js";
import type { Db } from "../db.js";
import { mergeGuest } from "../merge.js";
import { getProgress } from "../progress.js";
import { WRITE_LIMIT } from "../security.js";
import { deleteLearner, ensureProfile, ProfileUpdate, updateProfile } from "../users.js";
import { parse, ValidationError } from "../validation.js";

export class ForbiddenError extends Error {
  readonly statusCode = 403;
  readonly code = "forbidden";
}

const MergeBody = z.object({ guestToken: z.string().min(1).max(8192).regex(/^[A-Za-z0-9._-]+$/) }).strict();

// The caller's own profile. The user id always comes from the verified token, never from the
// request, so there is no way to read or change someone else's.
export const meRoutes: FastifyPluginAsync<{ verifyToken: VerifyToken; db: Db }> = async (app, opts) => {
  const auth = requireCaller(opts.verifyToken);

  app.get("/me", { preHandler: auth }, async (request) => {
    const caller = request.caller!;
    return { ...(await ensureProfile(opts.db, caller.userId)), isAnonymous: caller.isAnonymous };
  });

  // XP and streaks, computed by the server from stored events.
  app.get("/me/progress", { preHandler: auth }, async (request) => getProgress(opts.db, request.caller!.userId));

  // Cards due for review in the learner's current language. Empty until they pick one.
  app.get("/me/reviews", { preHandler: auth }, async (request) => {
    const profile = await ensureProfile(opts.db, request.caller!.userId);
    if (!profile.learningLang) return { due: [], dueCount: 0, deckSize: 0 };
    return dueReviews(opts.db, profile.id, profile.learningLang);
  });

  // The whole deck in the learner's current language, for the app to mirror.
  app.get("/me/cards", { preHandler: auth }, async (request) => {
    const profile = await ensureProfile(opts.db, request.caller!.userId);
    return { cards: profile.learningLang ? await deck(opts.db, profile.id, profile.learningLang) : [] };
  });

  // "Delete my data": removes the profile, events, cards and progress. Idempotent, so a retry
  // after a dropped connection is safe. The app should sign out afterwards; another request with
  // the same token would start a fresh, empty profile.
  app.delete("/me", { preHandler: auth, config: WRITE_LIMIT }, async (request, reply) => {
    await deleteLearner(opts.db, request.caller!.userId);
    return reply.status(204).send();
  });

  // Signing in on a device that was learning as a guest: moves the guest's progress into the
  // signed-in account and deletes the guest (see mergeGuest for who wins where both have data).
  // The guest's own token proves the caller holds that guest account too.
  app.post("/me/merge", { preHandler: auth, config: WRITE_LIMIT }, async (request) => {
    const caller = request.caller!;
    if (caller.isAnonymous) throw new ForbiddenError("Sign in to an account before merging a guest into it.");
    const { guestToken } = parse(MergeBody, request.body);
    let guest;
    try {
      guest = await opts.verifyToken(guestToken);
    } catch (err) {
      // A 401 here would read as "your own session is bad" and sign the learner out.
      if (err instanceof AuthError) throw new ValidationError("guestToken is not a valid guest session.");
      throw err;
    }
    if (!guest.isAnonymous) throw new ForbiddenError("Only a guest account can be merged into another.");
    // A guest upgraded in place is already this account: nothing to move.
    if (guest.userId === caller.userId) return { merged: false, kept: "account" };
    return mergeGuest(opts.db, caller.userId, guest.userId);
  });

  app.patch("/me", { preHandler: auth, config: WRITE_LIMIT }, async (request) => {
    const caller = request.caller!;
    const update = parse(ProfileUpdate, request.body);
    return { ...(await updateProfile(opts.db, caller.userId, update)), isAnonymous: caller.isAnonymous };
  });
};
