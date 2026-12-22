/**
 * The two Google services WildBots can read, through Google's own remote MCP servers.
 *
 * Everything an assistant may do is in `tools`: WildBots talks to Google itself and forwards only
 * these names with only these arguments. Google's servers also list tools that send, change and
 * delete; none of them is here, so no session can reach one.
 *
 * Endpoints, scopes and tool names: developers.google.com/workspace/calendar/api/guides/configure-mcp-server
 * and developers.google.com/workspace/gmail/api/guides/configure-mcp-server, read 2026-12-22.
 * `/mcp/v1self` is Google's endpoint for hosts that cannot answer its approval prompts.
 */
import type { GoogleService } from "../../shared/google.js";

interface GoogleTool {
  /** The name assistants call. */
  name: string;
  /** Google's name for it. */
  remote: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const text = (description: string, maxLength = 1_000) => ({
  type: "string",
  maxLength,
  description,
});
const id = (description: string) => ({ ...text(description), minLength: 1 });
const pageSize = (max: number) => ({
  type: "integer",
  minimum: 1,
  maximum: max,
  description: `Results per page, at most ${max}. Start small.`,
});
const pageToken = text("The nextPageToken from the previous page.", 2_000);
const timestamp = (bound: string) =>
  text(`${bound} of the time range, ISO 8601 such as 2026-05-01T00:00:00-05:00.`, 40);
const messageFormat = {
  type: "string",
  enum: ["PLAIN_TEXT", "MINIMAL", "METADATA_ONLY"],
  description: "How much to return. PLAIN_TEXT includes the body.",
};
const object = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

export const GOOGLE_SERVICE_SPECS: Record<
  GoogleService,
  { name: string; access: string; url: string; scopes: string[]; tools: GoogleTool[] }
> = {
  calendar: {
    name: "Google Calendar",
    access: "Reads your calendars and events. It can't add, change or delete anything.",
    url: "https://calendarmcp.googleapis.com/mcp/v1self",
    scopes: [
      "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
      "https://www.googleapis.com/auth/calendar.events.readonly",
    ],
    tools: [
      {
        name: "google_calendar_list_calendars",
        remote: "list_calendars",
        description: "List the member's Google calendars and their IDs. Read only.",
        inputSchema: object({ pageSize: pageSize(250), pageToken }),
      },
      {
        name: "google_calendar_list_events",
        remote: "list_events",
        description:
          "List events on one of the member's Google calendars, the primary one by default. Read only.",
        inputSchema: object({
          calendarId: text("A calendar ID from google_calendar_list_calendars."),
          startTime: timestamp("Start"),
          endTime: timestamp("End"),
          timeZone: text("IANA time zone for dates without an offset.", 64),
          fullText: text("Only events whose text holds every one of these words."),
          orderBy: { type: "string", enum: ["default", "startTime"], description: "Sort order." },
          pageSize: pageSize(250),
          pageToken,
        }),
      },
      {
        name: "google_calendar_get_event",
        remote: "get_event",
        description: "Read one Google Calendar event. Read only.",
        inputSchema: object(
          {
            eventId: id("An event ID from a list or search."),
            calendarId: text("The calendar that holds it. Leave out for the primary one."),
          },
          ["eventId"],
        ),
      },
      {
        name: "google_calendar_search_events",
        remote: "search_events",
        description: "Search the member's Google Calendar events by keyword. Read only.",
        inputSchema: object(
          { query: id("Words to search for."), pageSize: pageSize(50), pageToken },
          ["query"],
        ),
      },
    ],
  },
  gmail: {
    name: "Gmail",
    access: "Reads your email. It can't send, change or delete anything.",
    url: "https://gmailmcp.googleapis.com/mcp/v1self",
    scopes: ["https://www.googleapis.com/auth/gmail.readonly"],
    tools: [
      {
        name: "gmail_search_threads",
        remote: "search_threads",
        description: "Search the member's Gmail conversations. Read only.",
        inputSchema: object({
          query: text("Gmail search syntax, such as newer_than:2d is:unread."),
          pageSize: pageSize(50),
          pageToken,
        }),
      },
      {
        name: "gmail_get_thread",
        remote: "get_thread",
        description: "Read one Gmail conversation. Read only.",
        inputSchema: object({ threadId: id("A thread ID from a search."), messageFormat }, [
          "threadId",
        ]),
      },
      {
        name: "gmail_get_message",
        remote: "get_message",
        description: "Read one Gmail message. Read only.",
        inputSchema: object({ messageId: id("A message ID from a thread."), messageFormat }, [
          "messageId",
        ]),
      },
      {
        name: "gmail_list_labels",
        remote: "list_labels",
        description: "List the member's Gmail labels. Read only.",
        inputSchema: object({}),
      },
    ],
  },
};

/** Added as a custom connection, these would skip everything above. */
export const GOOGLE_PERSONAL_MCP_HOSTS: readonly string[] = Object.values(GOOGLE_SERVICE_SPECS).map(
  (spec) => new URL(spec.url).hostname,
);
