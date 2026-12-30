import { createHmac, randomBytes } from "node:crypto";
import type { User } from "../shared/types.js";
import type { StoreDatabase } from "./store-database.js";

/** How stale a sign-in's last-used time may be before a request writes it again. */
const usedAtStaleMs = 5 * 60_000;

/** One live sign-in of a person, web or native. */
export interface SessionRecord {
  hash: string;
  kind: "web" | "ios";
  expires: number;
  signedInAt: number | null;
  usedAt: number | null;
  name: string | null;
}

/** Household members, web and native sessions, and the native sign-in handshake. */
export class AccountRepository {
  constructor(private readonly database: StoreDatabase) {}
  private get db() {
    return this.database.db;
  }
  private readonly ended = new Set<() => void>();
  /** Runs `listener` after any sign-in ends, so open streams and sockets can check theirs at once. */
  onSessionEnded(listener: () => void): () => void {
    this.ended.add(listener);
    return () => void this.ended.delete(listener);
  }
  user(user: User) {
    this.db
      .prepare(
        "INSERT INTO users(id,email,name,picture) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET email=excluded.email,name=excluded.name,picture=excluded.picture",
      )
      .run(user.id, user.email, user.name, user.picture ?? null);
    return user;
  }
  /**
   * A key only this person's clients receive, for deriving their form request IDs. It is an HMAC of
   * the person's ID under one random secret kept for this installation, so nobody else can work out
   * those IDs and claim one first, and every device of the same person derives the same ones.
   */
  formKey(userId: string): string {
    return createHmac("sha256", this.formSecret())
      .update(`wildbots-form-key\u0000${userId}`)
      .digest("base64url");
  }
  private secret?: string;
  private flowSecret?: string;
  /**
   * Creates the installation's form-key secret if it is missing. The store calls this once when it
   * opens, beside its other startup writes, so bootstrap only ever reads the secret and never needs
   * the write lock. Two processes opening at once keep whichever row landed first.
   */
  ensureFormSecret() {
    // Read first: even an ignored INSERT takes the write lock, which only a new installation needs.
    if (this.db.prepare("SELECT 1 FROM metadata WHERE key='form_key_secret'").get()) return;
    this.db
      .prepare("INSERT OR IGNORE INTO metadata VALUES('form_key_secret',?)")
      .run(randomBytes(32).toString("base64url"));
  }
  /**
   * Creates the installation's native sign-in cookie key if it is missing. Kept in metadata so a
   * pending sign-in still completes after a restart.
   */
  ensureNativeFlowSecret() {
    if (this.db.prepare("SELECT 1 FROM metadata WHERE key='native_flow_secret'").get()) return;
    this.db
      .prepare("INSERT OR IGNORE INTO metadata VALUES('native_flow_secret',?)")
      .run(randomBytes(32).toString("base64url"));
  }
  /** The secret, read once per process. A store that opened without creating it is a programming error. */
  private formSecret(): string {
    if (this.secret === undefined) {
      const value = (
        this.db.prepare("SELECT value FROM metadata WHERE key='form_key_secret'").get() as
          | { value: string }
          | undefined
      )?.value;
      if (value === undefined)
        throw new Error("The form-key secret is missing; the store creates it when it opens.");
      this.secret = value;
    }
    return this.secret;
  }
  /** The installation key for sealing pending native sign-in cookies, read once per process. */
  nativeFlowSecret(): string {
    if (this.flowSecret === undefined) {
      const value = (
        this.db.prepare("SELECT value FROM metadata WHERE key='native_flow_secret'").get() as
          | { value: string }
          | undefined
      )?.value;
      if (value === undefined)
        throw new Error("The native sign-in key is missing; the store creates it when it opens.");
      this.flowSecret = value;
    }
    return this.flowSecret;
  }
  users(): User[] {
    return this.db.prepare("SELECT * FROM users ORDER BY name").all() as unknown as User[];
  }
  getUser(id: string): User | undefined {
    return this.db.prepare("SELECT * FROM users WHERE id=?").get(id) as unknown as User | undefined;
  }
  session(hash: string, userId: string, csrf: string, expires: number) {
    this.db.prepare("INSERT INTO sessions VALUES(?,?,?,?)").run(hash, userId, csrf, expires);
  }
  getSession(hash: string) {
    return this.db
      .prepare("SELECT user_id AS userId,csrf,expires FROM sessions WHERE hash=? AND expires>?")
      .get(hash, Date.now()) as unknown as
      | { userId: string; csrf: string; expires: number }
      | undefined;
  }
  /** Ends a web sign-in and everything that would still reach that browser. */
  deleteSession(hash: string) {
    this.endSession("sessions", hash);
  }
  confirmSession(hash: string, confirmedAt: number) {
    this.db
      .prepare(
        "INSERT INTO session_confirmations VALUES(?,?) ON CONFLICT(session_hash) DO UPDATE SET confirmed_at=max(confirmed_at,excluded.confirmed_at)",
      )
      .run(hash, confirmedAt);
  }
  sessionConfirmedAt(hash: string): number | undefined {
    return (
      this.db
        .prepare("SELECT confirmed_at FROM session_confirmations WHERE session_hash=?")
        .get(hash) as { confirmed_at: number } | undefined
    )?.confirmed_at;
  }
  nativeSession(hash: string, userId: string, expires: number, signedInAt = Date.now()) {
    this.database.transaction(() => {
      this.db.prepare("INSERT INTO native_sessions VALUES(?,?,?)").run(hash, userId, expires);
      this.db.prepare("INSERT INTO native_session_starts VALUES(?,?)").run(hash, signedInAt);
    });
  }
  /**
   * Extends a live native session in place to `lifetime` from now, never past `limit` after its
   * Google sign-in. The token keeps its hash, so its push registrations stay attached.
   * Returns the expiry it now has, or undefined when the session is gone.
   */
  renewNativeSession(hash: string, lifetime: number, limit: number, now = Date.now()) {
    return this.database.transaction(() => {
      const session = this.db
        .prepare(
          "SELECT s.expires,t.signed_in_at AS signedInAt FROM native_sessions s LEFT JOIN native_session_starts t ON t.hash=s.hash WHERE s.hash=?",
        )
        .get(hash) as { expires: number; signedInAt: number | null } | undefined;
      if (!session || session.expires <= now) return undefined;
      // A session from before renewal began one lifetime before its first expiry. Recording that
      // start keeps later renewals from inferring a newer one from the expiry they extended.
      const signedInAt = session.signedInAt ?? session.expires - lifetime;
      if (session.signedInAt === null)
        this.db.prepare("INSERT INTO native_session_starts VALUES(?,?)").run(hash, signedInAt);
      const expires = Math.max(session.expires, Math.min(now + lifetime, signedInAt + limit));
      if (expires !== session.expires)
        this.db.prepare("UPDATE native_sessions SET expires=? WHERE hash=?").run(expires, hash);
      return expires;
    });
  }
  getNativeSession(hash: string) {
    const session = this.db
      .prepare("SELECT user_id AS userId,expires FROM native_sessions WHERE hash=?")
      .get(hash) as { userId: string; expires: number } | undefined;
    if (session && session.expires <= Date.now()) {
      this.deleteNativeSession(hash);
      return undefined;
    }
    return session;
  }
  /** Records when this native session's person proved who they are, keeping the later of two times. */
  confirmNativeSession(hash: string, confirmedAt: number) {
    this.db
      .prepare(
        "INSERT INTO native_session_confirmations VALUES(?,?) ON CONFLICT(hash) DO UPDATE SET confirmed_at=max(confirmed_at,excluded.confirmed_at)",
      )
      .run(hash, confirmedAt);
  }
  nativeSessionConfirmedAt(hash: string): number | undefined {
    return (
      this.db
        .prepare("SELECT confirmed_at FROM native_session_confirmations WHERE hash=?")
        .get(hash) as { confirmed_at: number } | undefined
    )?.confirmed_at;
  }
  /** Ends a native sign-in. Its device and Live Activity registrations go with it by cascade. */
  deleteNativeSession(hash: string) {
    this.endSession("native_sessions", hash);
  }
  private endSession(table: "sessions" | "native_sessions", hash: string) {
    const ended = this.database.transaction(() => {
      if (!this.db.prepare(`DELETE FROM ${table} WHERE hash=?`).run(hash).changes) return false;
      this.db.prepare("DELETE FROM device_activity WHERE session_hash=?").run(hash);
      this.db.prepare("DELETE FROM session_details WHERE hash=?").run(hash);
      this.removeSubscriptions(
        "endpoint IN (SELECT endpoint FROM web_push_sessions WHERE session_hash=?)",
        hash,
      );
      return true;
    });
    if (ended) for (const listener of [...this.ended]) listener();
  }
  private removeSubscriptions(where: string, ...values: string[]) {
    this.db.prepare(`DELETE FROM subscriptions WHERE ${where}`).run(...values);
    for (const table of ["push_subscription_devices", "web_push_sessions"])
      this.db
        .prepare(
          `DELETE FROM ${table} WHERE NOT EXISTS(SELECT 1 FROM subscriptions s WHERE s.endpoint=${table}.endpoint)`,
        )
        .run();
  }
  /** Records that this person's browser subscription belongs to the web session using it. */
  bindSubscription(userId: string, endpoint: string, sessionHash: string) {
    this.db
      .prepare(
        "INSERT INTO web_push_sessions SELECT endpoint,? FROM subscriptions WHERE endpoint=? AND user_id=? ON CONFLICT(endpoint) DO UPDATE SET session_hash=excluded.session_hash",
      )
      .run(sessionHash, endpoint, userId);
  }
  /**
   * Drops this person's browser subscriptions that no session has claimed, which are those of
   * browsers that have not opened the app since sessions were recorded. A browser signed out from
   * elsewhere could be one of them. One still signed in registers again when its owner turns
   * notifications back on.
   */
  removeUnclaimedSubscriptions(userId: string) {
    this.database.transaction(() =>
      this.removeSubscriptions(
        "user_id=? AND endpoint NOT IN (SELECT endpoint FROM web_push_sessions)",
        userId,
      ),
    );
  }
  /** Ends every other sign-in of this person, keeping only what `keep` itself registered. */
  endOtherSessions(userId: string, keep: string) {
    const others = this.sessions(userId).filter((session) => session.hash !== keep);
    for (const session of others)
      if (session.kind === "web") this.deleteSession(session.hash);
      else this.deleteNativeSession(session.hash);
    this.database.transaction(() =>
      this.removeSubscriptions(
        "user_id=? AND endpoint NOT IN (SELECT endpoint FROM web_push_sessions WHERE session_hash=?)",
        userId,
        keep,
      ),
    );
    return others.length;
  }
  /** This person's live sign-ins. */
  sessions(userId: string, now = Date.now()): SessionRecord[] {
    return this.db
      .prepare(
        `SELECT s.hash,'web' AS kind,s.expires,NULL AS signedInAt,d.used_at AS usedAt,d.name
           FROM sessions s LEFT JOIN session_details d ON d.hash=s.hash WHERE s.user_id=? AND s.expires>?
         UNION ALL
         SELECT n.hash,'ios',n.expires,t.signed_in_at,d.used_at,d.name
           FROM native_sessions n LEFT JOIN native_session_starts t ON t.hash=n.hash
           LEFT JOIN session_details d ON d.hash=n.hash WHERE n.user_id=? AND n.expires>?`,
      )
      .all(userId, now, userId, now) as unknown as SessionRecord[];
  }
  /**
   * Notes that a live sign-in was just used. Reads first, so most requests never take the write
   * lock. An unnamed request keeps the name already recorded.
   */
  sessionUsed(hash: string, name: string | undefined, now = Date.now()) {
    const known = this.db
      .prepare("SELECT name,used_at AS usedAt FROM session_details WHERE hash=?")
      .get(hash) as { name: string | null; usedAt: number } | undefined;
    if (known && now - known.usedAt < usedAtStaleMs && (!name || name === known.name)) return;
    this.db
      .prepare(
        "INSERT INTO session_details VALUES(?,?,?) ON CONFLICT(hash) DO UPDATE SET name=coalesce(excluded.name,name),used_at=excluded.used_at",
      )
      .run(hash, name ?? null, now);
  }
  pruneNativeAuth(now = Date.now()) {
    for (const table of ["native_flows", "native_codes", "native_sessions"])
      this.db.prepare(`DELETE FROM ${table} WHERE expires<=?`).run(now);
  }
  /** Whether a sealed native sign-in flow has already been completed and is still within its window. */
  isNativeFlowSpent(spentHash: string): boolean {
    return Boolean(
      this.db
        .prepare("SELECT 1 FROM native_flows WHERE hash=? AND expires>?")
        .get(spentHash, Date.now()),
    );
  }
  /** Records a completed sealed sign-in flow until its expiry and issues a one-minute code. */
  finishSealedNativeFlow(
    spentHash: string,
    state: string,
    challenge: string,
    expires: number,
    codeHash: string,
    userId: string,
    confirmedAt?: number,
  ) {
    return this.database.transaction(() => {
      const now = Date.now();
      if (expires <= now) return false;
      this.pruneNativeAuth(now);
      const recorded = this.db
        .prepare("INSERT OR IGNORE INTO native_flows VALUES(?,?,?,?,?)")
        .run(spentHash, "", "", "", expires);
      if (!recorded.changes) return false;
      this.db
        .prepare("INSERT INTO native_codes VALUES(?,?,?,?,?)")
        .run(codeHash, userId, state, challenge, now + 60000);
      if (confirmedAt !== undefined)
        this.db
          .prepare("INSERT INTO native_code_confirmations VALUES(?,?)")
          .run(codeHash, confirmedAt);
      return true;
    });
  }
  getNativeFlow(hash: string) {
    return this.db
      .prepare("SELECT state,challenge,nonce FROM native_flows WHERE hash=? AND expires>?")
      .get(hash, Date.now()) as { state: string; challenge: string; nonce: string } | undefined;
  }
  /** Turns a stored sign-in flow into a one-minute code; `confirmedAt` is when the person proved who they are. */
  finishNativeFlow(flowHash: string, codeHash: string, userId: string, confirmedAt?: number) {
    return this.database.transaction(() => {
      const flow = this.getNativeFlow(flowHash);
      if (!flow) return false;
      this.db.prepare("DELETE FROM native_flows WHERE hash=?").run(flowHash);
      this.db
        .prepare("INSERT INTO native_codes VALUES(?,?,?,?,?)")
        .run(codeHash, userId, flow.state, flow.challenge, Date.now() + 60000);
      if (confirmedAt !== undefined)
        this.db
          .prepare("INSERT INTO native_code_confirmations VALUES(?,?)")
          .run(codeHash, confirmedAt);
      return true;
    });
  }
  /** Spends a code once, with its state and PKCE challenge, returning whom it names and when they proved it. */
  consumeNativeCode(codeHash: string, state: string, challenge: string) {
    return this.database.transaction(() => {
      const row = this.db
        .prepare(
          "SELECT c.user_id AS userId,f.confirmed_at AS confirmedAt FROM native_codes c LEFT JOIN native_code_confirmations f ON f.hash=c.hash WHERE c.hash=? AND c.state=? AND c.challenge=? AND c.expires>?",
        )
        .get(codeHash, state, challenge, Date.now()) as
        | { userId: string; confirmedAt: number | null }
        | undefined;
      if (row) this.db.prepare("DELETE FROM native_codes WHERE hash=?").run(codeHash);
      return row ? { userId: row.userId, confirmedAt: row.confirmedAt ?? undefined } : undefined;
    });
  }
}
