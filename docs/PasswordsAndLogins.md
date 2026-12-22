# Passwords and logins

Open assistant settings > **Access** on the web or in the native app to inspect
saved login metadata, add a login, or confirm removal of a local entry.

Ownership follows the assistant's household visibility (shared or personal).
Usernames, website origins and labels are visible metadata. The local vault
encrypts stored login secrets and optional TOTP seeds at rest with AES-256-GCM
(`WILDBOTS_VAULT_KEY`). Because the server holds that key on its host, this is
not a separate encryption boundary against a host operator. Raw secrets are
never exposed to `secret_get`, catalog responses, or chat transcripts, and are
redacted from logs.

When an assistant requests a login, the conversation shows the exact website and
masked input fields. **Save login and continue** sends the answer directly to the
pending request. The server stores and fills the login on the shared browser via
model-blind MCP tools (`vault_list_logins`, `vault_login_fill`, and
`vault_totp_fill`), verifying an exact origin match inside the browser page
before filling. One-time verification codes (`vault_request_code`, which asks a
household member for a code and fills it directly into the matching browser page
without exposing it to the model) and named secret requests use the same inline
path. Login and code cards are headed by the host, which the server takes from
the requested address. The assistant's names, reasons and hints appear only
labelled as its own words. Only the member whose task asked can answer a login,
code or secret card.

An assistant can ask for a login by address, without a browser page, using
`vault_request_login`. Use this for a private network device, a service the
browser cannot reach directly, or a login with no browser form. The tool takes an
exact origin such as `https://comet-pro-kvm.mesh.wildflowersranch.com`, a short
name (`label`), and a one-sentence reason (`purpose`). Origins are `http` or
`https` with an ASCII host or IPv4 address and an optional port, with no path,
query or credentials. The card shows the address, name, reason, the requesting
assistant and household member, and encrypted storage details. Only the member
whose task asked can save or cancel it; others see who it is waiting for. The
answer repeats the address the card showed. The server saves the login in the
assistant's encrypted vault and gives the assistant a handle and the username,
never the password. Saving does not open, check or sign in to the address, and
filling still requires an exact origin match. Scheduled runs have no interactive
prompt, so the tool refuses and tells the assistant not to ask in chat.

These fields never become chat messages or drafts. They clear on submission,
backgrounding and dismissal. While an answer is on its way, the card locks its
fields and says **Sending securely…**. Once the server takes it, the card
confirms, for example "Login saved. Ranch hand is continuing.", then folds to
that one line, which stays a moment after the request clears. An uncertain
result disables resubmission of the same request; **Refresh request** checks its
current state. An answer that arrives after the request closed is not used, and
the card says so.

To correct the assistant instead of answering, send a message. The composer says
"Or reply here instead…" while a request waits. The server admits the message
first, then closes that conversation's open requests, so the waiting tool
returns and the assistant reads the message next. The tool tells the assistant
that nothing was saved and that it may ask again with the corrected details. An
answer already being sent wins over a message that arrives at the same moment,
so each request has one outcome. A login asked for by address stays with the
member whose task asked: another member's message does not close it, and their
composer says it waits for that person. Questions from the assistant and computer
handoff requests close the same way; answers already chosen on a question are
kept. Approvals keep their own decision. Management failures ask you to reload
and review saved entries before entering anything again.

The server binds answers to the current assistant, session, request ID and
supported method. While waiting for input, the assistant releases the shared
computer lock and reacquires it after checking control and recovery state before
continuing. Website checks and secret redaction still apply to credential
filling.

Access checks and fixed secret-safe errors follow the
[OWASP secrets management guidance](https://cheatsheetseries.owasp.org/cheatsheets/Secrets_Management_Cheat_Sheet.html).
The local encryption boundary is described above because protecting stored data
also depends on key access, as explained in the
[OWASP cryptographic storage guidance](https://cheatsheetseries.owasp.org/cheatsheets/Cryptographic_Storage_Cheat_Sheet.html).
