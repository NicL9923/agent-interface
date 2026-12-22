/** A browser or app that is signed in to this person's account. */
export interface SignedInDevice {
  /** Names this sign-in for signing it out. It cannot be used to sign in. */
  id: string;
  /** Plain words for the browser or device, such as "Chrome on Windows". */
  name: string;
  kind: "web" | "ios";
  signedInAt?: string;
  /** Absent for a sign-in that has not been used since this list was added. */
  lastUsedAt?: string;
  /** True for the browser or app asking. */
  current: boolean;
}
