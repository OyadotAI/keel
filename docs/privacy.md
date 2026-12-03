# Privacy and local data

Keel is a local macOS app, not an offline model. This page describes the current code and build
configuration, including what can leave your Mac.

## Agent providers and developer tools

Keel drives the provider CLI installed on your Mac. Claude Code uses your Claude authentication;
prompts, attachments, repository context, and tool results needed for a task can be sent to the
provider under that account's terms. Other configured providers and tools have their own data flows.
Keel does not make those requests private merely by showing them in a native window.

Installing a CLI, plugin, MCP server, or development dependency contacts its download service and
can execute third-party code. Review installation commands and the tools you authorize.

## Crash reports and usage events

### No license or usage report

Oya Factory is free and open source (MIT). It has no license meter and sends no license or usage
report. The optional crash and product-analytics switches below are the only reporting paths.

### Optional crash and product analytics

Reporting depends on the build. `KEEL_SENTRY_DSN`, `KEEL_POSTHOG_KEY`, and `KEEL_POSTHOG_HOST`
are explicit build inputs. Builds without reporting keys leave the corresponding SDK off.
The build script does not borrow configuration from neighboring projects.

When configured, crash reporting and usage reporting are **enabled by default**. Disable either
independently in **Settings → Privacy**. Turning reporting off stops future reporting through that
switch; it does not delete reports already delivered.

App-launched daemons receive the Sentry key only while crash reports are on, so they follow the
same switch; a project already open picks up a change the next time it opens. A daemon manually
launched with `keel serve --sentry-dsn` is a separate, explicit opt-in and is not controlled by the
app's settings.

Error messages the app shows you are reported (once per distinct message per session) after the
desktop shell removes paths, URLs, quoted names, addresses and long identifiers from them.

- **Sentry:** crash diagnostics, app/version tags, UI breadcrumbs, and selected failure events.
  The app disables default PII collection and performance tracing. Its failure-message helper
  redacts paths, URLs, and quoted fragments. Crash diagnostics can still describe the runtime,
  operating system, stack frames, and loaded modules; do not treat them as guaranteed anonymous.
- **PostHog:** explicit usage events with operation names, counts, outcomes, app version, and OS
  information. Automatic screen-view and application-lifecycle capture are disabled. The SDK can
  use a persistent installation identifier; pseudonymous usage is not the same as anonymity.
- **Network metadata:** reporting services can receive ordinary connection metadata, including
  the source IP address. Provider-side retention and processing depend on the service configuration.

Reporting call sites are intended for operation metadata, not prompts, source files, or repository
names. Contributors must preserve that boundary and review any new event properties.

## Data kept on this Mac

- Existing Claude transcripts remain in Claude's local storage. Keel reads discoverable history
  and follows transcript updates; it does not provide cloud history synchronization.
- Keel preferences, pairing records, and project authorizations live under `~/.keel` by default.
  Trust and approved command rules live in private `~/.keel/permissions/` records, outside the
  repository. Test/development daemons can set an absolute `KEEL_PERMISSIONS_DIR` instead.
- Project-local `.keel` data can include attachments, session facts, worktrees, ignored findings,
  and quarantined configuration. Keep these out of public commits unless deliberately reviewed.
- Repository-supplied `.keel/permissions.json` files are ignored. They are not proof that this
  user authorized the repository. After updating from an older version, reapprove trust or rules
  in Settings → Permissions. Keel leaves the old files intact for manual review.
- GitHub and Cloudflare connections use the OS keychain where implemented. Claude account
  authentication remains the provider CLI's responsibility.

## Network access to the daemon

Loopback is the default, and a project's daemon never listens anywhere else. A phone paired in
Settings › Devices reaches the app through one gateway, on Tailscale or the local network, and
only while a device is paired or a pairing code is on screen. Each device holds its own bearer
token and can be revoked. A plain local-network connection is not an encrypted transport;
prefer Tailscale. Pairing grants full control of a powerful developer tool, including running
commands, not a read-only dashboard. Do not expose the gateway to the public internet. The
contract is in [`mobile-api.md`](mobile-api.md).

A third reach, "4G", is optional. With it the computer and the phone
both connect out to a relay Oya runs, and everything between them is end-to-end encrypted: the
relay can see which computer and phone are connected, their addresses, and the timing and size
of what passes, and cannot read or alter the content. That promise holds for a client that
verifies the computer's key from the pairing link; a client whose code the relay itself serves
would depend on trusting the relay. The first client is such a page (the relay serves it at
`/pair`). It runs under a content policy that allows only the files in the deploy, but whoever
controls that deploy could serve script that uses a paired phone's access, including running
commands on the computer; a native app would not have this limit, and removing the phone in
Settings › Devices ends its access. For the same reason a phone paired through the relay does
nothing until it is confirmed on the computer, where both screens show a code taken from the
encrypted session: the pairing link opens a page the relay serves, so redeeming it proves only
that someone saw the link.

4G is paid for through an Oya account, so using it means signing in. Sign-in opens
oyabrowser.com in your browser and returns that account's API key to Oya Factory, which keeps
it in the system keychain and nowhere else. The key is shown to the relay when the computer
connects and every fifteen minutes after, so the relay can ask oyabrowser.com what plan the
account is on; the relay uses it for that request and does not store or log it. It is the
account's own key and can do what the account can: signing out removes it from this computer
but does not cancel it, which is done on oyabrowser.com (Dashboard, API keys). Anyone
holding the key can also read the account's email address and plan. Nothing about an account is sent
unless you choose 4G and sign in.

## The phone app

The Oya Factory app for iPhone and Android shows and steers the lanes on a computer you paired
it with, and nothing else. It has no account of its own and sends no analytics or crash reports.

- **What it keeps:** the pairing (the computer's address and the device token that computer
  issued), your unsent drafts, and whether you have been asked about notifications, in the app's
  own storage on the phone. Deleting the app removes them; removing the phone in Settings ›
  Devices on the computer revokes the token.
- **Camera:** used only while you scan the pairing code. No image is stored or sent.
- **Local network:** used to reach your computer directly on Wi-Fi or Tailscale.
- **Notifications:** if you turn them on, the phone's push token goes to your computer, which
  asks Oya's relay to send a notice when a lane needs you or a turn ends. The notice carries only
  ids (the kind of event, the project's and the lane's); the app turns them into names it already
  has, so no project name, lane name or content passes through the relay, Apple or Google. The
  relay does not store the token. Turning notifications off in the phone's Settings stops them.

## Sharing diagnostics and questions

Screenshots, exported sessions, copied crash reports, and issue attachments can contain private
paths or code. Review and redact them before sharing. Do not upload credentials or complete
private transcripts to public issues.

Contact Mohamed Alkiswani at [mk@getoya.ai](mailto:mk@getoya.ai) for privacy questions or requests
about reports already submitted. For security vulnerabilities, use the [private reporting
instructions](../SECURITY.md).
