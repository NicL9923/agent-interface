import { deviceBeatTtl, deviceIdleMs } from "../shared/device-activity.js";
import { httpError } from "./http-error.js";
import { ARMED_MS, type LiveState } from "./live-activity.js";
import type { AccountRepository } from "./store-accounts.js";
import type { StoreDatabase } from "./store-database.js";

const normalizeDeviceId = (deviceId: string) => deviceId.toLowerCase();

export interface LiveActivityRegistration {
  deviceId: string;
  userId: string;
  token: string;
  environment: "sandbox" | "production";
  /** Assistants the app just sent to, shown as starting until the runtime reports them. */
  armed: string[];
  armedAt: number;
  /** What the worker last saw, which carries each row's start time. */
  lastState?: LiveState;
  /** What the device last received. */
  sentState?: LiveState;
  sentAt: number;
  failures: number;
}

/** One assistant's run an activity showed. A run the runtime had not named yet has no `runId`. */
export interface CoveredRun {
  botId: string;
  runId?: string;
}

/** A device that can be asked to start its Live Activity by push (iOS 18 and later). */
export interface LiveActivityStartRegistration {
  deviceId: string;
  userId: string;
  token: string;
  environment: "sandbox" | "production";
  /** The app's account scope, echoed in the activity's attributes so the app can tell whose it is. */
  scope: string;
  /** Runs an activity on this device already showed. Only new work starts another. */
  started: CoveredRun[];
  /** The app dismissed an activity here before the worker recorded what it showed. */
  dismissed: boolean;
  /** When the app last started its own activity after a send. */
  localAt: number;
}

type StartRow = {
  device_id: string;
  user_id: string;
  token: string;
  environment: "sandbox" | "production";
  scope: string;
  started: string;
  dismissed: number;
  local_at: number;
};
const startRegistration = (row: StartRow): LiveActivityStartRegistration => ({
  deviceId: row.device_id,
  userId: row.user_id,
  token: row.token,
  environment: row.environment,
  scope: row.scope,
  started: JSON.parse(row.started) as CoveredRun[],
  dismissed: row.dismissed === 1,
  localAt: row.local_at,
});

/** Native push devices and Live Activity tokens. Both expire with their native session. */
export class DeviceRepository {
  constructor(
    private readonly database: StoreDatabase,
    private readonly accounts: AccountRepository,
  ) {}
  private get db() {
    return this.database.db;
  }
  registerNativeDevice(
    userId: string,
    sessionHash: string,
    rawDeviceId: string,
    token: string,
    environment: "sandbox" | "production",
  ) {
    const deviceId = normalizeDeviceId(rawDeviceId);
    this.accounts.pruneNativeAuth();
    const conflicts = this.db
      .prepare(
        "SELECT user_id FROM native_devices WHERE device_id=? OR (token=? AND environment=?)",
      )
      .all(deviceId, token, environment) as { user_id: string }[];
    if (conflicts.some((row) => row.user_id !== userId))
      throw httpError(
        409,
        "This notification device belongs to another household member. Sign out there first.",
      );
    // Token rotation can retain an older installation ID. Keep exactly one current registration.
    this.database.transaction(() => {
      this.db
        .prepare(
          "DELETE FROM native_devices WHERE user_id=? AND token=? AND environment=? AND device_id<>?",
        )
        .run(userId, token, environment, deviceId);
      this.db
        .prepare(
          "INSERT INTO native_devices VALUES(?,?,?,?,?) ON CONFLICT(device_id) DO UPDATE SET session_hash=excluded.session_hash,token=excluded.token,environment=excluded.environment",
        )
        .run(deviceId, userId, sessionHash, token, environment);
    });
  }
  removeNativeDevice(userId: string, rawDeviceId: string) {
    const deviceId = normalizeDeviceId(rawDeviceId);
    this.db
      .prepare("DELETE FROM native_devices WHERE user_id=? AND device_id=?")
      .run(userId, deviceId);
  }
  /** Removes a push registration only when it still carries the rejected token and environment. */
  removeNativeDeviceToken(
    userId: string,
    rawDeviceId: string,
    token: string,
    environment: "sandbox" | "production",
  ) {
    const deviceId = normalizeDeviceId(rawDeviceId);
    return (
      this.db
        .prepare(
          "DELETE FROM native_devices WHERE user_id=? AND device_id=? AND token=? AND environment=?",
        )
        .run(userId, deviceId, token, environment).changes > 0
    );
  }
  nativeDevices(userId: string, environment: "sandbox" | "production", now = Date.now()) {
    return this.db
      .prepare(
        `SELECT d.device_id AS deviceId,d.token,d.environment FROM native_devices d
         JOIN native_sessions s ON s.hash=d.session_hash AND s.expires>?
         WHERE d.user_id=? AND d.environment=?`,
      )
      .all(now, userId, environment) as {
      deviceId: string;
      token: string;
      environment: "sandbox" | "production";
    }[];
  }
  // BEGIN device activity
  /**
   * Records that this person is using this installation now, `idleMs` after their last input, or
   * that they stopped. An installation belongs to the account whose live session last reported it,
   * and to nobody else: push registrations name a device but never hold one. Another account takes
   * it over once that session signs out or expires, as switching accounts on the device does; until
   * then its reports are refused.
   */
  deviceActivity(
    userId: string,
    sessionHash: string,
    rawDeviceId: string,
    platform: "web" | "ios",
    state: "active" | "inactive",
    idleMs = 0,
    now = Date.now(),
  ) {
    const deviceId = normalizeDeviceId(rawDeviceId);
    if (state === "inactive") {
      // The row stays, holding the device for this session, but no longer counts as in use.
      this.db
        .prepare("UPDATE device_activity SET beat_at=0 WHERE device_id=? AND user_id=?")
        .run(deviceId, userId);
      return;
    }
    this.database.transaction(() => {
      if (this.deviceOwner(deviceId, userId, now))
        throw httpError(
          409,
          "This device is signed in to another household member. Sign out there first.",
        );
      this.db
        .prepare(`INSERT INTO device_activity(device_id,user_id,session_hash,platform,beat_at,used_at) VALUES(?,?,?,?,?,?)
        ON CONFLICT(device_id) DO UPDATE SET user_id=excluded.user_id,session_hash=excluded.session_hash,platform=excluded.platform,beat_at=excluded.beat_at,used_at=excluded.used_at`)
        .run(deviceId, userId, sessionHash, platform, now, now - idleMs);
    });
  }
  /** Another account whose live session holds this installation now, if any. */
  private deviceOwner(deviceId: string, userId: string, now: number): string | undefined {
    const row = this.db
      .prepare(`SELECT user_id FROM device_activity a WHERE device_id=? AND user_id<>?
      AND (EXISTS(SELECT 1 FROM sessions s WHERE s.hash=a.session_hash AND s.user_id=a.user_id AND s.expires>?)
        OR EXISTS(SELECT 1 FROM native_sessions n WHERE n.hash=a.session_hash AND n.user_id=a.user_id AND n.expires>?))`)
      .get(normalizeDeviceId(deviceId), userId, now, now) as { user_id: string } | undefined;
    return row?.user_id;
  }
  /** The installations this person is using now, whose sign-in is still current. */
  activeDevices(userId: string, now = Date.now()): Set<string> {
    const rows = this.db
      .prepare(`SELECT device_id FROM device_activity a WHERE user_id=? AND beat_at>? AND used_at>?
      AND (EXISTS(SELECT 1 FROM sessions s WHERE s.hash=a.session_hash AND s.user_id=a.user_id AND s.expires>?)
        OR EXISTS(SELECT 1 FROM native_sessions n WHERE n.hash=a.session_hash AND n.user_id=a.user_id AND n.expires>?))`)
      .all(userId, now - deviceBeatTtl, now - deviceIdleMs, now, now) as { device_id: string }[];
    return new Set(rows.map((row) => row.device_id));
  }
  // END device activity
  /** Every registered device in this environment, with the person it belongs to. */
  allNativeDevices(environment: "sandbox" | "production", now = Date.now()) {
    return this.db
      .prepare(
        `SELECT d.user_id AS userId,d.device_id AS deviceId,d.token,d.environment FROM native_devices d
         JOIN native_sessions s ON s.hash=d.session_hash AND s.expires>?
         WHERE d.environment=?`,
      )
      .all(now, environment) as {
      userId: string;
      deviceId: string;
      token: string;
      environment: "sandbox" | "production";
    }[];
  }
  registerLiveActivity(
    userId: string,
    sessionHash: string,
    rawDeviceId: string,
    token: string,
    environment: "sandbox" | "production",
    armed: string[],
    armedAt: number,
  ) {
    const deviceId = normalizeDeviceId(rawDeviceId);
    this.accounts.pruneNativeAuth();
    const conflicts = this.db
      .prepare(
        "SELECT user_id FROM live_activities WHERE device_id=? OR (token=? AND environment=?)",
      )
      .all(deviceId, token, environment) as { user_id: string }[];
    if (conflicts.some((row) => row.user_id !== userId))
      throw httpError(
        409,
        "This device's Live Activity belongs to another household member. Sign out there first.",
      );
    // A new token replaces the device's previous activity and replays the current state.
    this.database.transaction(() => {
      const previous = this.liveActivityContext(userId, sessionHash, deviceId);
      const pending = previous && armedAt - previous.armedAt < ARMED_MS ? previous.armed : [];
      const merged = [...new Set([...pending, ...armed])];
      const since = armed.length || !previous ? armedAt : previous.armedAt;
      this.db
        .prepare("DELETE FROM live_activities WHERE token=? AND environment=? AND device_id<>?")
        .run(token, environment, deviceId);
      this.db
        .prepare(`INSERT INTO live_activities(device_id,user_id,session_hash,token,environment,armed,armed_at) VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(device_id) DO UPDATE SET
        last_state=CASE WHEN session_hash=excluded.session_hash THEN last_state ELSE NULL END,
        sent_state=CASE WHEN session_hash=excluded.session_hash AND token=excluded.token THEN sent_state ELSE NULL END,
        sent_at=CASE WHEN session_hash=excluded.session_hash AND token=excluded.token THEN sent_at ELSE 0 END,
        session_hash=excluded.session_hash,token=excluded.token,environment=excluded.environment,
        armed=excluded.armed,armed_at=excluded.armed_at,failures=0,retry_at=0`)
        .run(deviceId, userId, sessionHash, token, environment, JSON.stringify(merged), since);
    });
  }
  /** Only the native session that owns this activity can reuse its device's grace and history. */
  liveActivityContext(userId: string, sessionHash: string, rawDeviceId: string) {
    const deviceId = normalizeDeviceId(rawDeviceId);
    const row = this.db
      .prepare(
        "SELECT armed,armed_at,last_state FROM live_activities WHERE user_id=? AND session_hash=? AND device_id=?",
      )
      .get(userId, sessionHash, deviceId) as
      | { armed: string; armed_at: number; last_state: string | null }
      | undefined;
    return row
      ? {
          armed: JSON.parse(row.armed) as string[],
          armedAt: row.armed_at,
          lastState: row.last_state ? (JSON.parse(row.last_state) as LiveState) : undefined,
        }
      : undefined;
  }
  /** Whether this registration still stands, read again just before an update is sent to it. */
  holdsLiveActivity({
    userId,
    deviceId,
    token,
  }: Pick<LiveActivityRegistration, "userId" | "deviceId" | "token">) {
    return !!this.db
      .prepare("SELECT 1 FROM live_activities WHERE user_id=? AND device_id=? AND token=?")
      .get(userId, deviceId, token);
  }
  /** Returns whether that activity was still registered. */
  removeLiveActivity(userId: string, rawDeviceId: string, token: string) {
    const deviceId = normalizeDeviceId(rawDeviceId);
    return (
      this.db
        .prepare("DELETE FROM live_activities WHERE user_id=? AND device_id=? AND token=?")
        .run(userId, deviceId, token).changes > 0
    );
  }
  /**
   * The app dismissed or ended its activity. When that activity was still registered, the device's
   * start record is marked in the same step, so no worker pass in between starts it again; the
   * worker then records what is running as covered. Late cleanup of an activity the server already
   * ended marks nothing, so newer work can still start.
   */
  dismissLiveActivity(userId: string, rawDeviceId: string, token: string) {
    const deviceId = normalizeDeviceId(rawDeviceId);
    this.database.transaction(() => {
      if (this.removeLiveActivity(userId, deviceId, token))
        this.db
          .prepare("UPDATE live_activity_starts SET dismissed=1 WHERE user_id=? AND device_id=?")
          .run(userId, deviceId);
    });
  }
  liveActivities(
    environment: "sandbox" | "production",
    now = Date.now(),
  ): LiveActivityRegistration[] {
    this.accounts.pruneNativeAuth();
    return (
      this.db
        .prepare("SELECT * FROM live_activities WHERE environment=? AND retry_at<=?")
        .all(environment, now) as {
        device_id: string;
        user_id: string;
        token: string;
        environment: "sandbox" | "production";
        armed: string;
        armed_at: number;
        last_state: string | null;
        sent_state: string | null;
        sent_at: number;
        failures: number;
      }[]
    ).map((row) => ({
      deviceId: row.device_id,
      userId: row.user_id,
      token: row.token,
      environment: row.environment,
      armed: JSON.parse(row.armed) as string[],
      armedAt: row.armed_at,
      ...(row.last_state ? { lastState: JSON.parse(row.last_state) as LiveState } : {}),
      ...(row.sent_state ? { sentState: JSON.parse(row.sent_state) as LiveState } : {}),
      sentAt: row.sent_at,
      failures: row.failures,
    }));
  }
  /** Records what the worker last saw. Bots seen past starting leave the armed list. A token replaced meanwhile is untouched. */
  liveActivityObserved(rawDeviceId: string, token: string, state: LiveState, progressed: string[]) {
    const deviceId = normalizeDeviceId(rawDeviceId);
    const row = this.db
      .prepare("SELECT armed FROM live_activities WHERE device_id=? AND token=?")
      .get(deviceId, token) as { armed: string } | undefined;
    if (!row) return;
    const armed = (JSON.parse(row.armed) as string[]).filter((id) => !progressed.includes(id));
    this.db
      .prepare("UPDATE live_activities SET last_state=?,armed=? WHERE device_id=? AND token=?")
      .run(JSON.stringify(state), JSON.stringify(armed), deviceId, token);
  }
  liveActivitySent(rawDeviceId: string, token: string, state: LiveState, sentAt: number) {
    const deviceId = normalizeDeviceId(rawDeviceId);
    this.db
      .prepare(
        "UPDATE live_activities SET sent_state=?,sent_at=?,failures=0,retry_at=0 WHERE device_id=? AND token=?",
      )
      .run(JSON.stringify(state), sentAt, deviceId, token);
  }
  /** Every installation with a Live Activity the worker updates, including ones backing off. */
  liveActivityDevices() {
    return new Set(
      (
        this.db.prepare("SELECT device_id FROM live_activities").all() as { device_id: string }[]
      ).map((row) => row.device_id),
    );
  }
  /**
   * The token is the device's, not the account's, so whoever registers it now holds it: an account
   * that signed out offline must not keep starting activities on this device.
   */
  registerLiveActivityStart(
    userId: string,
    sessionHash: string,
    rawDeviceId: string,
    token: string,
    environment: "sandbox" | "production",
    scope: string,
  ) {
    const deviceId = normalizeDeviceId(rawDeviceId);
    this.accounts.pruneNativeAuth();
    const conflict = this.db
      .prepare("SELECT user_id FROM live_activity_starts WHERE device_id=?")
      .get(deviceId) as { user_id: string } | undefined;
    if (conflict && conflict.user_id !== userId)
      throw httpError(
        409,
        "This device's Live Activity belongs to another household member. Sign out there first.",
      );
    this.database.transaction(() => {
      this.db
        .prepare(
          "DELETE FROM live_activity_starts WHERE token=? AND environment=? AND device_id<>?",
        )
        .run(token, environment, deviceId);
      this.db
        .prepare(`INSERT INTO live_activity_starts(device_id,user_id,session_hash,token,environment,scope) VALUES(?,?,?,?,?,?)
        ON CONFLICT(device_id) DO UPDATE SET session_hash=excluded.session_hash,token=excluded.token,environment=excluded.environment,
        scope=excluded.scope,failures=0,retry_at=0`)
        .run(deviceId, userId, sessionHash, token, environment, scope);
    });
  }
  removeLiveActivityStart(userId: string, rawDeviceId: string) {
    const deviceId = normalizeDeviceId(rawDeviceId);
    this.db
      .prepare("DELETE FROM live_activity_starts WHERE user_id=? AND device_id=?")
      .run(userId, deviceId);
  }
  liveActivityStarts(
    environment: "sandbox" | "production",
    now = Date.now(),
  ): LiveActivityStartRegistration[] {
    this.accounts.pruneNativeAuth();
    return (
      this.db
        .prepare("SELECT * FROM live_activity_starts WHERE environment=? AND retry_at<=?")
        .all(environment, now) as StartRow[]
    ).map(startRegistration);
  }
  /** The current registration, read again just before a start is sent. */
  liveActivityStart(rawDeviceId: string): LiveActivityStartRegistration | undefined {
    const deviceId = normalizeDeviceId(rawDeviceId);
    const row = this.db
      .prepare("SELECT * FROM live_activity_starts WHERE device_id=?")
      .get(deviceId) as StartRow | undefined;
    return row && startRegistration(row);
  }
  /** The app is starting its own activity after a send, so the worker leaves this device alone for a while. */
  liveActivityStartedLocally(
    userId: string,
    sessionHash: string,
    rawDeviceId: string,
    now: number,
  ) {
    const deviceId = normalizeDeviceId(rawDeviceId);
    this.db
      .prepare(
        "UPDATE live_activity_starts SET local_at=? WHERE user_id=? AND session_hash=? AND device_id=?",
      )
      .run(now, userId, sessionHash, deviceId);
  }
  /** Records the assistants the device's activity shows now, or `[]` once nothing is running. */
  liveActivityStartCovered(rawDeviceId: string, token: string, started: CoveredRun[]) {
    const deviceId = normalizeDeviceId(rawDeviceId);
    this.db
      .prepare(
        "UPDATE live_activity_starts SET started=?,dismissed=0,failures=0,retry_at=0 WHERE device_id=? AND token=?",
      )
      .run(JSON.stringify(started), deviceId, token);
  }
  liveActivityStartFailed(rawDeviceId: string, token: string, now: number) {
    const deviceId = normalizeDeviceId(rawDeviceId);
    this.db
      .prepare(
        "UPDATE live_activity_starts SET failures=failures+1,retry_at=?+min(300000,15000*(1<<min(failures,5))) WHERE device_id=? AND token=?",
      )
      .run(now, deviceId, token);
  }
  removeLiveActivityStartToken(rawDeviceId: string, token: string) {
    const deviceId = normalizeDeviceId(rawDeviceId);
    this.db
      .prepare("DELETE FROM live_activity_starts WHERE device_id=? AND token=?")
      .run(deviceId, token);
  }
  /** Backs off a failing token: 15 seconds, doubling to five minutes. */
  liveActivityFailed(rawDeviceId: string, token: string, now: number) {
    const deviceId = normalizeDeviceId(rawDeviceId);
    this.db
      .prepare(
        "UPDATE live_activities SET failures=failures+1,retry_at=?+min(300000,15000*(1<<min(failures,5))) WHERE device_id=? AND token=?",
      )
      .run(now, deviceId, token);
  }
}
