import type { NativeHarnessKind } from "../shared/harness.js";

/**
 * The one builder of child process environments. The server's own environment holds the vault key,
 * signing keys and provider keys, so a child gets an allowlist of it plus the values its caller
 * names. `ChildEnv` can only be made here, and `child-process.ts`, the only way to start a child,
 * accepts nothing else: handing it `process.env` does not type-check.
 */

/**
 * Ambient names every child may inherit: how to find programs and files, the language and time zone,
 * the terminal, temporary and XDG folders, and the proxy and certificate settings of this network.
 * Never add a credential here; a key a child needs is passed as a value by the code that needs it.
 */
export const INHERITED_ENVIRONMENT =
  /^(?:PATH|HOME|USER|LOGNAME|SHELL|LANG|LANGUAGE|LC_[A-Z_]+|TZ|TERM|COLORTERM|TMPDIR|TMP|TEMP|XDG_[A-Z_]+|DBUS_SESSION_BUS_ADDRESS|(?:HTTP|HTTPS|ALL|NO|FTP)_PROXY|(?:http|https|all|no|ftp)_proxy|SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS|NIX_SSL_CERT_FILE|REQUESTS_CA_BUNDLE|CURL_CA_BUNDLE|GIT_SSL_CAINFO)$/;

/** All a child running as another account takes from this one. */
const LOCALE = /^(?:LANG|LANGUAGE|LC_[A-Z_]+|TZ|TERM)$/;

/** Each CLI's own documented settings (folders and endpoints, never keys), inherited only for it. */
export const DRIVER_ENVIRONMENT: Readonly<Record<NativeHarnessKind, readonly string[]>> = {
  "claude-code": ["CLAUDE_CONFIG_DIR", "ANTHROPIC_BASE_URL", "DISABLE_AUTOUPDATER"],
  codex: [
    "CODEX_HOME",
    "CODEX_CA_CERTIFICATE",
    "OPENAI_BASE_URL",
    "OPENAI_ORGANIZATION",
    "OPENAI_PROJECT",
  ],
  antigravity: ["GEMINI_HOME", "SSH_CONNECTION"],
  grok: ["GROK_HOME"],
  opencode: [],
  pi: ["PI_CODING_AGENT_DIR", "PI_CODING_AGENT_SESSION_DIR", "PI_PACKAGE_DIR", "PI_OFFLINE"],
};

/** The server's own keys. No child ever gets one, however it is asked for. */
export const SERVER_ONLY_ENVIRONMENT: ReadonlySet<string> = new Set([
  "WILDBOTS_VAULT_KEY",
  "VAPID_PRIVATE_KEY",
  "MAC_LINK_KEY",
]);

export interface ChildEnvOptions {
  /**
   * What the child takes from this process: the allowlist, only the language settings (for a child
   * that runs as another account), or nothing.
   */
  inherit?: "allowlist" | "locale" | "nothing" | undefined;
  /** Also inherit this CLI's own settings. */
  driver?: NativeHarnessKind | undefined;
  /** More ambient names this one launch needs. */
  pass?: readonly string[] | undefined;
  /** A driver option's overrides of the inherited values. */
  configured?: Readonly<Record<string, string>> | undefined;
  /** Names to withhold from the inherited and configured values. `values` still apply. */
  unset?: readonly string[] | undefined;
  /** Chosen for this launch, such as the configured sign-in's key. These win. */
  values?: Readonly<Record<string, string>> | undefined;
  /** Where inherited values are read from. Only allowed names are ever copied. */
  source?: NodeJS.ProcessEnv | undefined;
}

function assertChildNames(names: Iterable<string>) {
  for (const name of names)
    if (SERVER_ONLY_ENVIRONMENT.has(name.toUpperCase()))
      throw new Error(`${name} belongs to the server and cannot be given to a child process.`);
}

export class ChildEnv {
  readonly #variables: Readonly<Record<string, string>>;

  private constructor(variables: Record<string, string>) {
    assertChildNames(Object.keys(variables));
    this.#variables = Object.freeze(variables);
  }

  static build({
    inherit = "allowlist",
    driver,
    pass = [],
    configured,
    unset = [],
    values,
    source = process.env,
  }: ChildEnvOptions = {}): ChildEnv {
    const variables: Record<string, string> = {};
    if (inherit !== "nothing") {
      const extra = new Set([...pass, ...(driver ? DRIVER_ENVIRONMENT[driver] : [])]);
      const allowed = inherit === "locale" ? LOCALE : INHERITED_ENVIRONMENT;
      for (const [name, value] of Object.entries(source))
        if (value !== undefined && (allowed.test(name) || extra.has(name))) variables[name] = value;
    }
    Object.assign(variables, configured);
    for (const name of unset) delete variables[name];
    Object.assign(variables, values);
    return new ChildEnv(variables);
  }

  /** A copy of this environment with more chosen values. */
  with(values: Readonly<Record<string, string>>): ChildEnv {
    return new ChildEnv({ ...this.#variables, ...values });
  }

  /** A copy of this environment with these names withheld. */
  without(...names: string[]): ChildEnv {
    const variables = { ...this.#variables };
    for (const name of names) delete variables[name];
    return new ChildEnv(variables);
  }

  get(name: string): string | undefined {
    return this.#variables[name];
  }

  /** A fresh copy, for the spawn call and for reading; changing it changes no child. */
  get variables(): Record<string, string> {
    return { ...this.#variables };
  }
}

export const childEnv = (options?: ChildEnvOptions): ChildEnv => ChildEnv.build(options);
