# Command sandbox policies

WildBots for Mac runs each assistant command under `sandbox-exec` with a Seatbelt profile built
by `SandboxPolicy.build` in `Sources/WildBotsMacCore/SandboxPolicy.swift`.

## Provenance

These files are copied unchanged from [openai/codex](https://github.com/openai/codex) at commit
`748ab55ca7de0b647d9a7a9d9a8e70e00f28666d`, under the Apache License 2.0 (`CODEX-LICENSE`):

| File                                        | Used                                                                |
| ------------------------------------------- | ------------------------------------------------------------------- |
| `seatbelt_base_policy.sbpl`                 | Yes: closed by default, process, sysctl, PTY and minimal Mach rules |
| `seatbelt_read_only_platform_defaults.sbpl` | Yes: the minimal system read list                                   |
| `seatbelt_network_policy.sbpl`              | Yes: TLS, DNS and network configuration lookups                     |

`tools/embed-policies.sh` turns the used files into `Sources/WildBotsMacCore/EmbeddedPolicies.swift`.
`EmbeddedPolicyTests` fails if the Swift constants and these files differ, so edit the `.sbpl`
files and rerun the script; never edit the generated Swift.

## WildBots modifications

The vendored text is not edited. `SandboxPolicy.build` appends these rules after it. Seatbelt
applies the last matching rule, so the denies at the end win.

- **Network:** outbound to IP addresses, inbound and bind on local IP, and the mDNSResponder
  socket for DNS. Codex's full-network mode allows all `network-outbound`, which includes Unix
  domain sockets; WildBots does not, so a command cannot reach ssh-agent, Docker or other local
  daemons.
- **Developer tools (read/execute only):** `/opt/homebrew`, `/usr/local` (excluding `var` except
  `var/homebrew/linked`; `etc` stays readable for tool configs), `/Library/Developer`,
  `/Library/Frameworks`, `/System/Library`, `/System/Cryptexes`, `/Applications/Xcode*.app`, the
  active developer directory, and `ToolFolders.readable` in home. Never add credential folders.
- **Certificates:** read-only PEM export of Apple's system roots via `CURL_CA_BUNDLE`,
  `SSL_CERT_FILE` and similar variables. TrustEvaluationAgent stays denied. Apple's built-in
  `python3` ignores those variables unless named.
- **Ancestors:** metadata only (stat, never list) for the folders above each granted folder, tool
  folder, the temporary folder, the certificate file and the home folder.
- **Granted folders:** read, write and map executables.
- **Private temporary folder:** read/write, one per command, `0700`, deleted afterwards (`TMPDIR`).
  Per-user macOS temp (used by bare `mktemp` and `xcrun` shims) stays denied, so the developer
  directory's `usr/bin` comes first on `PATH`.
- **Denies:** `appleevent-send`; the app's own Application Support folder and preferences file,
  `~/Library/Keychains`, `~/Library/LaunchAgents`, `/Library/LaunchAgents`, `/Library/LaunchDaemons`
  and `/Library/Keychains`; and, inside every granted folder and the temporary folder, the
  protected paths in `ProtectedPaths.patterns` (`.ssh`, `.gnupg`, `.aws`, `.netrc`, `.config/gh`,
  `.config/op`, `.config/rclone`, `.config/sops`, `.config/containers/auth.json`,
  `.codex/auth.json`, `.claude/.credentials.json`, `.pgpass`, `.my.cnf`, `.pypirc`, `.vault-token`,
  `.terraform.d/credentials.tfrc.json`, Keychains, browser profiles, Mail, Messages, this app's
  settings and others), matched case-insensitively because APFS usually is.

`SandboxProbeTests` runs the real `sandbox-exec` with the generated policy and is the merge gate
for any change here.
