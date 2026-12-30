import { updateCopies, type CopyOwner } from "./offline-copies";
import { clearTransfers } from "./pending-uploads";
import { SESSION_MAX_AGE_MS } from "../shared/session";
import {
  clearBrainDumps,
  authEpochKey,
  localRead,
  localRemove,
  localSave,
  signInHintKey,
  themeKey,
} from "./storage";

/**
 * Which account this browser acts for, shared across tabs via one record in localStorage.
 * When any tab signs in, signs out, or sees a refused/switched session, it updates the record.
 * Other tabs hear the `storage` event (or notice on focus/pageshow/request), advance their
 * generation, clear in-memory caches via `onAccountEnd` hooks, and remount account screens.
 */
export type AuthEpoch = {
  id: string;
  at: number;
  signedOut?: true | undefined;
  user?: string | undefined;
};

function parseEpoch(text: string): AuthEpoch | null {
  try {
    const value: unknown = JSON.parse(text);
    if (!value || typeof value !== "object") return null;
    const record = value as Record<string, unknown>;
    if (
      typeof record.id !== "string" ||
      typeof record.at !== "number" ||
      (record.user !== undefined && typeof record.user !== "string")
    )
      return null;
    return record as AuthEpoch;
  } catch {
    return null;
  }
}

function readStored() {
  try {
    return localStorage.getItem(authEpochKey) ?? "";
  } catch {
    return "";
  }
}

let unwritten: { over: string; text: string } | undefined;
function stored() {
  const now = readStored();
  return unwritten?.over === now ? unwritten.text : now;
}

function store(text: string) {
  try {
    if (text) localStorage.setItem(authEpochKey, text);
    else localStorage.removeItem(authEpochKey);
  } catch {
    /* Kept in memory below. */
  }
  const now = readStored();
  unwritten = now === text ? undefined : { over: now, text };
  return stored();
}

const newId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
type Settled = Pick<AuthEpoch, "signedOut" | "user">;
const settledText = (fields: Settled) =>
  JSON.stringify({
    id: newId(),
    at: Date.now(),
    ...(fields.signedOut ? { signedOut: true } : {}),
    ...(fields.user ? { user: fields.user } : {}),
  } satisfies AuthEpoch);

const initial = stored();
let held = initial;
let seen = initial;
let generation = 0;
let guarding = false;
let addressFor: { user?: string } | null | undefined;
const listeners = new Set<() => void>();
const endHooks = new Set<() => void>();

const accountOf = (record: AuthEpoch | null) =>
  !record || record.signedOut ? null : { ...(record.user ? { user: record.user } : {}) };

export const accountEpoch = {
  get current() {
    return generation;
  },
};
export const accountGeneration = () => generation;

/** Registers cleanup to run whenever the active account generation ends. */
export function onAccountEnd(hook: () => void) {
  endHooks.add(hook);
}

export function offlineOwner(): CopyOwner | null {
  const record = parseEpoch(stored());
  const hint = readHint();
  if (!record?.user || record.signedOut || hint?.user !== record.user || !Array.isArray(hint.bots))
    return null;
  return { session: record.id, user: record.user, until: hint.until, bots: hint.bots };
}
function pruneCopies() {
  if (typeof indexedDB !== "undefined")
    void updateCopies(offlineOwner).catch(() => {
      /* Private browsing may disallow device storage. */
    });
}

function end() {
  pruneCopies();
  generation++;
  for (const hook of endHooks) hook();
}

function notify() {
  for (const listener of [...listeners]) listener();
}

/** Whether the account record still reads `text`, as when public/boot.js started its read. */
export const accountRecordIs = (text: string) => stored() === text;

/** Compares the stored record with the one this tab acts under, ending the generation on change. */
export function checkAccount() {
  const now = stored();
  if (now === seen) return;
  seen = now;
  if (now !== held) {
    if (guarding) end();
    else held = now;
  }
  notify();
}

/** A request, stream event, or upload made for an account this tab no longer acts for. */
export class AccountChanged extends Error {
  override name = "AbortError";
  constructor() {
    super("This browser signed in or out. Loading again.");
  }
}

export type AccountMark = number;

export function accountMark(): AccountMark {
  if (guarding) {
    checkAccount();
    if (stored() !== held) throw new AccountChanged();
  }
  return generation;
}

export function accountStill(mark: AccountMark) {
  if (!guarding) return mark === generation;
  checkAccount();
  return mark === generation && stored() === held;
}

function heard(event: StorageEvent) {
  if (event.key === authEpochKey || event.key === null) checkAccount();
}

function woke() {
  if (document.visibilityState === "hidden") return;
  checkAccount();
}

/** Watches for account transitions made in other tabs via `storage` and focus/visibility events. */
export function watchAccount(listener: () => void) {
  listeners.add(listener);
  if (listeners.size === 1) {
    window.addEventListener("storage", heard);
    window.addEventListener("pageshow", woke);
    window.addEventListener("focus", woke);
    document.addEventListener("visibilitychange", woke);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size) return;
    guarding = false;
    addressFor = undefined;
    window.removeEventListener("storage", heard);
    window.removeEventListener("pageshow", woke);
    window.removeEventListener("focus", woke);
    document.removeEventListener("visibilitychange", woke);
  };
}

export type AccountStart = { start: "bootstrap" | "signed-out"; leftAccount: boolean };

const addressLeaves = (before: typeof addressFor, next: typeof addressFor) =>
  !!before && !(before.user !== undefined && before.user === next?.user);

export function accountStart(): AccountStart {
  checkAccount();
  const now = stored();
  const record = parseEpoch(now);
  held = seen = now;
  guarding = true;
  const next = accountOf(record);
  const leftAccount = addressLeaves(addressFor, next);
  // A background tab can miss the signed-out record and wake up under another member.
  if (leftAccount && addressFor?.user) {
    clearBrainDumps(addressFor.user);
    clearTransfers(addressFor.user);
  }
  addressFor = next;
  if (record?.signedOut && record.user) {
    clearBrainDumps(record.user);
    clearTransfers(record.user);
  }
  const out = !!record?.signedOut && generation > 0;
  return { start: out ? "signed-out" : "bootstrap", leftAccount };
}

/** Adopts the current stored record before an explicit sign-in request from this tab. */
export function adoptAccount() {
  held = seen = stored();
}

/** Writes a settled account transition and ends this tab's generation. */
export function settleAccount(fields: Settled) {
  const text = store(settledText(fields));
  seen = text;
  end();
  notify();
}

export function accountRefused(hadAccount: boolean) {
  checkAccount();
  forgetSignIn();
  const record = parseEpoch(stored());
  if (stored() !== held) return true;
  if (!hadAccount && (!record || record.signedOut)) return false;
  closeShownNotifications();
  settleAccount({ signedOut: true, user: record?.user });
  return true;
}

export function accountNamed(user: string, drawnByBootstrap: string | undefined) {
  checkAccount();
  const now = stored();
  const record = parseEpoch(now);
  if (now !== held) return false;
  const addressUser = addressFor?.user;
  // A changed cookie can identify a different member before another tab writes its epoch.
  for (const previous of new Set([addressUser, drawnByBootstrap, record?.user])) {
    if (previous && previous !== user) {
      clearBrainDumps(previous);
      clearTransfers(previous);
    }
  }
  if (
    (drawnByBootstrap !== undefined && drawnByBootstrap !== user) ||
    (addressUser !== undefined && addressUser !== user)
  ) {
    leaving();
    forgetSignIn();
    settleAccount({ user });
    return false;
  }
  if (record?.user !== user || record.signedOut) {
    if (record?.user && record.user !== user) leaving();
    held = seen = store(settledText({ user }));
  }
  addressFor = { user };
  return true;
}

export function closeShownNotifications() {
  const container = typeof navigator === "undefined" ? undefined : navigator.serviceWorker;
  if (!container) return;
  void container
    .getRegistration()
    .then((registration) => registration?.getNotifications())
    .then((shownNow) => {
      for (const notification of shownNow ?? []) notification.close();
    })
    .catch(() => {});
}

export function endPushSubscription() {
  const container = typeof navigator === "undefined" ? undefined : navigator.serviceWorker;
  void container
    ?.getRegistration()
    .then((registration) => registration?.pushManager.getSubscription())
    .then((subscription) => subscription?.unsubscribe())
    .catch(() => {});
}

function leaving() {
  closeShownNotifications();
  endPushSubscription();
}

// --- Sign-in hint for linked-chat prefetch ---

export type SignInHint = { until: number; user?: string; bots: string[] };
const MARGIN_MS = 60_000;

function parseHint(value: unknown, at = Date.now()): SignInHint | null {
  if (!value || typeof value !== "object") return null;
  const hint = value as Partial<SignInHint>;
  if (typeof hint.until !== "number" || !Array.isArray(hint.bots)) return null;
  if (hint.user !== undefined && typeof hint.user !== "string") return null;
  return hint.until > at ? (hint as SignInHint) : null;
}

export const readHint = () => parseHint(localRead(signInHintKey));

export function rememberSignIn() {
  // The saved theme belongs to the sign-in it was shown under, so it starts and ends with one.
  localRemove(themeKey);
  localSave(signInHintKey, {
    until: Date.now() + SESSION_MAX_AGE_MS - MARGIN_MS,
    bots: [],
  } satisfies SignInHint);
}

export function rememberChats(user: string, ids: string[]) {
  const hint = readHint();
  if (!hint) return;
  if (hint.user !== undefined && hint.user !== user) return forgetSignIn();
  if (
    hint.user === user &&
    hint.bots.length === ids.length &&
    hint.bots.every((id, index) => id === ids[index])
  )
    return;
  localSave(signInHintKey, { ...hint, user, bots: ids } satisfies SignInHint);
  pruneCopies();
}

export function forgetSignIn() {
  localRemove(signInHintKey);
  localRemove(themeKey);
}
