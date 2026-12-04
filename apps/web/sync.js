// Talks to the LangRoll API.
//
// Optional by design: with no API configured, no network, or a failed sign-in, the app keeps
// working from localStorage exactly as before, and the next call simply tries again.
const Sync = (() => {
  const enabled = Boolean(CONFIG.apiUrl && window.supabase);
  let client = null;
  let pending = null;

  function auth() {
    if (!client) {
      client = window.supabase.createClient(CONFIG.supabaseUrl, CONFIG.supabaseKey, {
        auth: { storageKey: "langroll:auth", persistSession: true, autoRefreshToken: true, detectSessionInUrl: false },
      });
    }
    return client.auth;
  }

  // Everyone starts as a guest: a real (anonymous) Supabase account, created silently on first
  // launch, so progress has an owner from the first tap and survives an upgrade to a full account.
  async function session() {
    const { data, error } = await auth().getSession();
    if (error) throw error; // a stored session we can't read: don't replace it with a new guest
    if (data.session) return data.session;
    const created = await auth().signInAnonymously();
    if (created.error) throw created.error;
    return created.data.session;
  }

  // One sign-in at a time; a failure is forgotten so the next call retries.
  function signIn() {
    if (!enabled) return Promise.resolve(null);
    if (!pending) pending = session().finally(() => { pending = null; });
    return pending;
  }

  async function api(method, path, body) {
    const s = await signIn();
    if (!s) return null;
    const res = await fetch(CONFIG.apiUrl + path, {
      method,
      headers: { authorization: `Bearer ${s.access_token}`, ...(body && { "content-type": "application/json" }) },
      body: body && JSON.stringify(body),
    });
    if (!res.ok) throw Object.assign(new Error(`${method} ${path} failed with ${res.status}`), { status: res.status });
    return res.status === 204 ? null : res.json();
  }

  // ---- Accounts ----
  //
  // A guest keeps their progress for good by confirming an email address. Supabase emails a code,
  // and the code turns the guest into an account with that email: the same user, so every event,
  // card and streak day stays exactly where it is.
  const authError = (e) => Object.assign(new Error(e.message), { status: e.status, code: e.code });

  // Who this phone is signed in as: { email, isGuest }, or null before the first sign-in.
  async function account() {
    if (!enabled) return null;
    const { data } = await auth().getSession();
    const user = data.session?.user;
    return user ? { email: user.email || null, isGuest: user.is_anonymous === true } : null;
  }

  async function startSaving(email) {
    await signIn();
    const { error } = await auth().updateUser({ email });
    if (error) throw authError(error);
  }

  async function confirmSaving(email, code) {
    const { error } = await auth().verifyOtp({ email, token: code, type: "email_change" });
    if (error) throw authError(error);
  }

  // ---- Signing in on another device ----
  //
  // Sends a code to an existing account's email. It never creates an account: new accounts come
  // from a guest saving their progress, so nobody ends up with an empty second account by mistake.
  async function startSignIn(email) {
    const { error } = await auth().signInWithOtp({ email, options: { shouldCreateUser: false } });
    if (error) throw authError(error);
  }

  const unsynced = () => Object.assign(new Error("progress on this phone isn't uploaded yet"), { code: "unsynced" });

  // Swaps this phone's guest for the account, then has the server move the guest's progress into
  // it (POST /me/merge decides whose wins where both have some). Everything recorded here is
  // uploaded first, as the guest, so nothing is left behind on the old session.
  async function finishSignIn(email, code) {
    await flush().catch(() => {});
    if (readOutbox().length) throw unsynced();
    const { data } = await auth().getSession();
    const guestToken = data.session?.user?.is_anonymous ? data.session.access_token : null;
    const { error } = await auth().verifyOtp({ email, token: code, type: "email" });
    if (error) throw authError(error);
    if (!guestToken) return { merged: false };
    try { localStorage.setItem(MERGE, guestToken); } catch (e) { /* storage blocked */ }
    return (await mergeGuest()) ?? { merged: false, later: true };
  }

  // A merge cut off by the network is retried on the next sync, for as long as the guest's token
  // lasts (an hour). Returns the server's answer, or null if it should be tried again later.
  const MERGE = "langroll:merge-guest";
  async function mergeGuest() {
    let guestToken = null;
    try { guestToken = localStorage.getItem(MERGE); } catch (e) { /* storage blocked */ }
    if (!guestToken) return null;
    try {
      const result = await api("POST", "/me/merge", { guestToken });
      try { localStorage.removeItem(MERGE); } catch (e) { /* storage blocked */ }
      return result;
    } catch (err) {
      // 400/403: expired, or not a guest. Retrying can't help.
      if (err.status === 400 || err.status === 403) { try { localStorage.removeItem(MERGE); } catch (e) { /* ignore */ } }
      return null;
    }
  }

  // Signs this phone out of the account, after uploading what it recorded. The next launch
  // starts a fresh guest; the account and its progress stay on the server.
  async function signOut() {
    await flush().catch(() => {});
    if (readOutbox().length) throw unsynced();
    clearTimeout(timer);
    await auth().signOut({ scope: "local" }).catch(() => {});
    for (const key of ["langroll:auth", OUTBOX, "langroll:migrated", MERGE]) {
      try { localStorage.removeItem(key); } catch (e) { /* storage blocked */ }
    }
  }

  function profile() {
    return api("GET", "/me");
  }

  // The learner's settings, so the server scores their days in their own timezone.
  function saveProfile({ lang, goal }) {
    return api("PATCH", "/me", {
      ...(lang && { learningLang: lang }),
      dailyGoalXp: goal,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
  }

  // ---- Outbox: what the learner did, kept on the phone until the server has it ----
  //
  // Every action is stored first, with an id made here, then uploaded in batches. An event
  // leaves the outbox only once the server answers for it (accepted, a duplicate of an earlier
  // upload, or permanently rejected), so nothing is lost offline and retries never double-count.
  const OUTBOX = "langroll:outbox";
  const MAX_QUEUED = 1000; // about a month of heavy use; the server refuses anything older anyway
  const BATCH = 100; // the API's limit per request
  const RETRY_MAX_MS = 5 * 60 * 1000;

  function readOutbox() {
    try { return JSON.parse(localStorage.getItem(OUTBOX)) || []; } catch (e) { return []; }
  }
  function writeOutbox(events) {
    try { localStorage.setItem(OUTBOX, JSON.stringify(events)); } catch (e) { /* storage full or blocked */ }
  }

  function newId() {
    if (crypto.randomUUID) return crypto.randomUUID();
    // Safari before 15.4
    const b = crypto.getRandomValues(new Uint8Array(16));
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  }

  function record(kind, clipId, payload = {}) {
    if (!enabled) return;
    const events = readOutbox();
    events.push({ id: newId(), kind, clipId, occurredAt: new Date().toISOString(), payload });
    writeOutbox(events.slice(-MAX_QUEUED));
    scheduleFlush(2000);
  }

  let timer = null;
  let flushing = null;
  let retryMs = 5000;

  function scheduleFlush(delay) {
    clearTimeout(timer);
    timer = setTimeout(() => { flush().catch(() => {}); }, delay);
  }

  // Uploads the outbox, oldest first. Safe to call any time; concurrent calls share one run.
  function flush() {
    if (!enabled) return Promise.resolve();
    if (!flushing) flushing = upload().finally(() => { flushing = null; });
    return flushing;
  }

  async function upload() {
    for (;;) {
      const batch = readOutbox().slice(0, BATCH);
      if (!batch.length) return;
      let settled;
      try {
        const res = await api("POST", "/events", { events: batch });
        settled = new Set([...res.accepted, ...res.duplicates, ...res.rejected.map((r) => r.id)]);
        retryMs = 5000;
      } catch (err) {
        if (err.status === 400) {
          // A malformed batch is a bug in this app; retrying would block the outbox forever.
          console.warn("sync: dropping events the server can't read:", err.message);
          settled = new Set(batch.map((e) => e.id));
        } else {
          // Offline, signed out, rate limited or a server error: keep everything and back off.
          scheduleFlush(retryMs);
          retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
          throw err;
        }
      }
      // Re-read, so events recorded during the upload aren't lost.
      writeOutbox(readOutbox().filter((e) => !settled.has(e.id)));
    }
  }

  if (enabled) {
    addEventListener("online", () => flush().catch(() => {}));
    document.addEventListener("visibilitychange", () => { if (document.hidden) flush().catch(() => {}); });
    setInterval(() => flush().catch(() => {}), 60 * 1000);
    scheduleFlush(1000);
  }

  // The server's view of this learner, or null when it can't be trusted yet: until everything
  // recorded here is uploaded, the server is missing some of it and would roll the screen back.
  async function pull() {
    if (!enabled) return null;
    await flush();
    if (readOutbox().length) return null;
    await mergeGuest();
    const [progress, deck] = await Promise.all([api("GET", "/me/progress"), api("GET", "/me/cards")]);
    if (readOutbox().length) return null; // the learner did something meanwhile; next time
    return { progress, cards: deck.cards };
  }

  function sendFeedback(message, appVersion, platform) {
    return api("POST", "/feedback", { message, appVersion, platform });
  }

  // "Delete my data": the server deletes everything it holds, then this phone forgets the
  // account, so the next launch starts a fresh guest with nothing linking back. Throws (and
  // changes nothing locally) if the server can't be reached, so a deletion is never half done.
  async function deleteAccount() {
    await api("DELETE", "/me");
    clearTimeout(timer);
    await auth().signOut({ scope: "local" }).catch(() => {});
    for (const key of ["langroll:auth", OUTBOX, "langroll:migrated", MERGE]) {
      try { localStorage.removeItem(key); } catch (e) { /* storage blocked */ }
    }
  }

  return { enabled, signIn, api, account, startSaving, confirmSaving, startSignIn, finishSignIn, signOut, profile, saveProfile, record, flush, pull, sendFeedback, deleteAccount, pending: () => readOutbox().length };
})();
