/** A Mac linked with WildBots for Mac, as its owner sees it. See docs/MacLink.md. */
export interface LinkedMac {
  id: string;
  name: string;
  model: string | null;
  osVersion: string | null;
  appVersion: string | null;
  /** Present only when a newer WildBots for Mac than this Mac runs is available. */
  availableVersion?: string;
  createdAt: string;
  lastSeenAt: string | null;
  online: boolean;
  /** Only while online. */
  state: { paused: boolean; screenLocked: boolean } | null;
  /** Sanitized summary of granted folders and screen permission on this Mac. */
  permissions?: {
    folderCount: number;
    grantedBots: string[];
    screenPermission: string | null;
  };
}
/** The signed-in person's Macs. Unavailable when the server has no Mac link key. */
export type LinkedMacs =
  | { available: true; devices: LinkedMac[] }
  | { available: false; reason: string; devices: [] };
