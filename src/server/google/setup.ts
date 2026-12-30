/** The steps a household administrator follows once to create the Google client. */
import { isIP } from "node:net";
import type { GoogleSetup, GoogleSetupStep } from "../../shared/google.js";
import { isLoopbackHost } from "../net/safe-http.js";
import { GOOGLE_SERVICE_SPECS } from "./services.js";

export const googleRedirectUri = (origin: string) => `${origin}/google/callback`;

/** Why Google will refuse this server's address, by its published redirect URI rules. */
export function redirectProblem(origin: string): string | undefined {
  const { protocol, hostname } = new URL(origin);
  if (isLoopbackHost(hostname)) return undefined;
  if (protocol !== "https:")
    return "Google only accepts an https address. Serve WildBots over https, then set this up.";
  if (isIP(hostname.replace(/^\[|\]$/g, "")))
    return "Google doesn't accept a bare IP address. Give WildBots a domain name, then set this up.";
  const ending = hostname.split(".").at(-1)!;
  if (!hostname.includes(".") || ["local", "lan", "internal", "home", "arpa"].includes(ending))
    return "Google only accepts public domain names, not .local or .lan ones. Give WildBots a public domain name, then set this up.";
  return undefined;
}

const scopes = Object.values(GOOGLE_SERVICE_SPECS).flatMap((spec) => spec.scopes);
const enable = (label: string, api: string) => ({
  label,
  url: `https://console.cloud.google.com/flows/enableapi?apiid=${api}`,
});
const console_ = (label: string, path: string) => ({
  label,
  url: `https://console.cloud.google.com/${path}`,
});

function steps(redirectUri: string): GoogleSetupStep[] {
  return [
    {
      title: "Make a Google Cloud project",
      detail:
        "Open the Google Cloud console and create a project. Any name works, such as WildBots home. Keep that project selected for every step below.",
      links: [console_("Create a project", "projectcreate")],
    },
    {
      title: "Turn on four services",
      detail: "Open each link and choose Enable.",
      links: [
        enable("Google Calendar API", "calendar-json.googleapis.com"),
        enable("Calendar MCP API", "calendarmcp.googleapis.com"),
        enable("Gmail API", "gmail.googleapis.com"),
        enable("Gmail MCP API", "gmailmcp.googleapis.com"),
      ],
    },
    {
      title: "Describe the app",
      detail:
        "Under Branding, enter an app name and your email address. Under Audience, choose External. Choose Internal only if everyone here uses the same Google Workspace.",
      links: [console_("Branding", "auth/branding"), console_("Audience", "auth/audience")],
    },
    {
      title: "Add the read-only permissions",
      detail:
        "Under Data access, choose Add or remove scopes, paste these lines, then Update and Save.",
      links: [console_("Data access", "auth/scopes")],
      copy: { label: "Copy permissions", text: scopes.join("\n") },
    },
    {
      title: "Publish the app",
      detail:
        "Under Audience, choose Publish app until it says In production. Left in Testing, Google signs everyone out every 7 days. A household doesn't need Google's review: each person sees a warning that Google hasn't verified the app, chooses Advanced, then continues.",
      links: [console_("Audience", "auth/audience")],
    },
    {
      title: "Create the client",
      detail:
        "Create a client of type Web application. Tick Use this client for an AI-powered agent. Under Authorized redirect URIs, add this exact address.",
      links: [console_("Create a client", "auth/clients/create")],
      copy: { label: "Copy redirect address", text: redirectUri },
    },
    {
      title: "Enter the client ID and secret below",
      detail: "Google shows the secret only once, so copy it straight away.",
    },
  ];
}

export function googleSetup(origin: string, clientId: string | undefined): GoogleSetup {
  const redirectUri = googleRedirectUri(origin);
  const problem = redirectProblem(origin);
  return {
    ...(clientId ? { clientId } : {}),
    redirectUri,
    ...(problem ? { redirectProblem: problem } : {}),
    steps: steps(redirectUri),
  };
}
