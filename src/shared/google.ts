export const GOOGLE_SERVICES = ["calendar", "gmail"] as const;
export type GoogleService = (typeof GOOGLE_SERVICES)[number];

export interface GoogleServiceConnection {
  service: GoogleService;
  name: string;
  /** `reconnect`: saved, but Google no longer accepts it. */
  status: "not_connected" | "connected" | "reconnect";
  /** What WildBots may read, in plain words. */
  access: string;
  /** The Google account's email address. */
  account?: string;
  /** Why someone must reconnect, or what will soon need it. */
  detail?: string;
}

export interface GoogleSetupStep {
  title: string;
  detail: string;
  links?: { label: string; url: string }[];
  /** Text to paste into Google, such as the redirect address. */
  copy?: { label: string; text: string };
}

/** What a household administrator needs to create the Google client. The secret is never sent back. */
export interface GoogleSetup {
  clientId?: string;
  redirectUri: string;
  /** Why Google will refuse this server's address. */
  redirectProblem?: string;
  steps: GoogleSetupStep[];
}

export interface GoogleStatus {
  /** Whether an administrator has saved the household's Google client. */
  configured: boolean;
  /** Present only for a household administrator. */
  setup?: GoogleSetup;
  /** Whether this person has a personal assistant, the only kind that can read these. */
  hasPersonalAssistant: boolean;
  services: GoogleServiceConnection[];
  /** What happened to the last change, when there is something to say. */
  message?: string;
}
