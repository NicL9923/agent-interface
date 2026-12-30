/** What a harness puts before the name of a tool that came from an MCP server. */
const SERVER = /^(?:mcp__\S+?__|mcp_[^_\s]+_|[^/\s]+\/)(?=\S)/;

/**
 * A tool's name as people read it: "mcp__wildbots__action_confirm" is "Action confirm". Names that
 * are already words stay as sent. `toolTitle` in ios/AgentInterface/WorkTapeView.swift mirrors this,
 * and both are held to Vectors/ui-parity.json.
 */
export function toolTitle(name: string) {
  const own = name.trim().replace(SERVER, "");
  // A dot joins words in "calendar.create_event", and belongs to one in "Read notes.txt".
  const words = own.replace(/\s/.test(own) ? /_+/g : /[_.]+/g, " ").trim();
  const first = words[0];
  return first ? first.toUpperCase() + words.slice(1) : name;
}
