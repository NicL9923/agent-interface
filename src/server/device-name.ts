import type { FastifyRequest } from "fastify";

/** The header in which the app says which kind of Apple device it runs on. */
export const DEVICE_HEADER = "x-wildbots-device";

const system = (agent: string) =>
  /iPhone/.test(agent)
    ? "iPhone"
    : /iPad/.test(agent)
      ? "iPad"
      : /Android/.test(agent)
        ? "Android"
        : /Windows/.test(agent)
          ? "Windows"
          : /CrOS/.test(agent)
            ? "ChromeOS"
            : /Macintosh|Mac OS X/.test(agent)
              ? "Mac"
              : /Linux/.test(agent)
                ? "Linux"
                : undefined;
const browser = (agent: string) =>
  /Edg(e|A|iOS)?\//.test(agent)
    ? "Edge"
    : /OPR\//.test(agent)
      ? "Opera"
      : /Firefox\/|FxiOS\//.test(agent)
        ? "Firefox"
        : /Chrome\/|CriOS\//.test(agent)
          ? "Chrome"
          : /Safari\//.test(agent)
            ? "Safari"
            : undefined;

/**
 * A plain name for the browser or device behind a request, for the person's own list of sign-ins.
 * Only fixed words leave this function, so a caller cannot write text into that list. Undefined
 * when an app request does not say, as from its background tasks, so an earlier name is kept.
 */
export function deviceName(req: FastifyRequest, kind: "web" | "ios"): string | undefined {
  if (kind === "ios") {
    const device = /^(iPhone|iPad|Mac)$/.exec(String(req.headers[DEVICE_HEADER] ?? ""))?.[1];
    return device && `WildBots on ${device}`;
  }
  const agent = req.headers["user-agent"] ?? "";
  const names = [browser(agent), system(agent)];
  if (names[0] && names[1]) return names.join(" on ");
  return names[0] ?? (names[1] ? `Browser on ${names[1]}` : undefined);
}
