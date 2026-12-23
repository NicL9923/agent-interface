import { ApiError } from "../client-api";

/** What to say when a list change did not save, without talk of chat drafts. */
export const listFailure = (what: string, cause: unknown) =>
  `${what} ${
    cause instanceof ApiError && cause.code === "CONNECTION_UNAVAILABLE"
      ? "Check your connection and try again."
      : (cause as Error).message
  }`;
