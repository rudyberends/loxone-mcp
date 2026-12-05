# loxone-mcp

A [Model Context Protocol](https://modelcontextprotocol.io) server for Loxone Miniservers, **Gen1 and Gen2**.
An AI assistant (Claude Desktop, Claude Code, or any MCP client) can use it to find, read and safely
operate a Loxone home.

It connects with [`loxone-ts-client`](https://www.npmjs.com/package/loxone-ts-client), reads the
Structure File, and keeps every state live over the Miniserver's websocket. Loxone's own MCP plugin
needs Loxone Config 17.1 and a Gen2 Miniserver. This server talks to any Miniserver that has a
websocket API.

## What the assistant gets

| Tool | What it does |
| --- | --- |
| `home_overview` | The home at a glance: alarms first, then per room the climate, lights, open windows and presence. Give a room to see everything in it. |
| `find` | Search controls by name, room or kind, in English, Dutch or German (`lamp keuken`, `rolluiken boven`, `Heizung Bad`). Typos are tolerated. |
| `describe` | One control: its state, how fresh that state is, what it can do and whether this connection may do it. |
| `get_states` | The current state of several controls at once. |
| `control` | Run an action (`on`, `setBrightness 40`, `FullDown`, `manualPosition 30`, …) on one or more controls. Supports `dry_run`. Answers with the state before and after. |
| `set_light_mood` | Switch a room's lighting controller to a mood by name (`Avond`, `off`). |

Names come back as `Name [Room]`, or `Controller / Name [Room]` for a sub-control, and the tools
accept them as given. Every state says when it last changed. A value that came with the first burst
after connecting is reported as "unchanged since …", not as fresh.

## Safety

- **Read only by default.** Operating devices is off until the owner switches it on.
- The owner limits what may be operated: all controls, or only some rooms, categories or controls.
  A block list and an extra confirm list are also available.
- **Doors, gates, locks, windows, alarms, intercoms and saunas are risky.** They stay off unless
  allowed, and even then the person must confirm each action. Confirmation goes through MCP
  elicitation, so it comes from the person, not the model. Risky means the control type, or an access
  word (door, gate, lock, deur, poort, slot, Tür, Tor, …) in its name or icon. Emergency, smoke alarm
  and NFC code controls are never operated.
- Actions on more than 5 controls at once need confirmation, and there is a hard maximum per call.
  A call that is not allowed for every target does nothing at all.
- **Visualisation passwords are never seen by the model.** The person types the password on the
  server's own page, opened through a URL elicitation.
- Every action, refusal and dry run goes to an audit log, with the state before and after.

## Sign-in

In `serve` mode, each person signs in with **their own Loxone user** through OAuth 2.1, so the
Miniserver's user rights apply. The OAuth support covers:

- dynamic client registration
- PKCE S256
- rotating refresh tokens
- the protected-resource and authorization-server metadata the MCP spec asks for

The password is used once to get a Loxone token and is not stored. Refresh tokens and client secrets
are kept only as hashes. A person can sign in with read access only (`loxone:read`), or with control
access (`loxone:control`) as well.

## Use

### One person, local (stdio)

```sh
LOXONE_HOST=192.168.1.77 LOXONE_USER=ai LOXONE_PASSWORD=… npx loxone-mcp stdio
```

Claude Code:

```sh
claude mcp add loxone -e LOXONE_HOST=192.168.1.77 -e LOXONE_USER=ai -e LOXONE_PASSWORD=… -- npx loxone-mcp stdio --control
```

### A server for the household (HTTP + OAuth)

```sh
LOXONE_HOST=192.168.1.77 npx loxone-mcp serve --port 8765 --data /var/lib/loxone-mcp
claude mcp add --transport http loxone http://server:8765/mcp
```

The client opens the sign-in page the first time. Behind a reverse proxy, pass `--public-url` and
`--trust-proxy`.

### Connecting to a server on your network (`connect`)

Claude Code and Claude Desktop refuse to sign in to an OAuth server over plain HTTP, unless it is
on `localhost`. A server elsewhere on your LAN (`http://mimic:8080`) therefore needs HTTPS, or the
bridge: `loxone-mcp connect` runs locally over stdio, relays every message to the server, and does
the OAuth sign-in itself.

```sh
claude mcp add mimic -- npx -y loxone-mcp connect http://192.168.1.152:8080
```

Claude Desktop (`claude_desktop_config.json`):

```json
{ "mcpServers": { "mimic": { "command": "npx", "args": ["-y", "loxone-mcp", "connect", "http://192.168.1.152:8080"] } } }
```

The first time, the bridge opens the server's sign-in page in your browser. It keeps the tokens
(never the password) in `~/.config/loxone-mcp/connect/`, readable by you only, and refreshes them.
Confirmations and password pages from the server pass through to your client unchanged. When the
server restarts, the bridge opens a new session without the client noticing.

- `npx loxone-mcp login <url>` signs in ahead of time, from a terminal.
- `npx loxone-mcp logout <url>` revokes the access at the server and deletes the tokens.

The policy is read from `<data>/policy.json` at every call, so a change takes effect at once:

```json
{
  "control": true,
  "controllable": { "rooms": ["Woonkamer", "Keuken"] },
  "blocked": ["Sauna"],
  "confirm": ["Garage light [Garage]"],
  "risky": false,
  "withoutConfirmation": "refuse",
  "maxTargets": 20
}
```

`withoutConfirmation` says what happens when the client cannot ask the person for confirmation
(no elicitation support). `refuse` turns the action down. `client-approval` relies on the client's
own tool-approval prompt.

### Embedded in another program

Mimic hosts it on its own web server and manages the policy,
the signed-in users and the audit log from its admin pages:

```ts
import { FileStore, LoxoneMcp } from 'loxone-mcp';

const mcp = new LoxoneMcp({
  miniserver: () => ({ host: '192.168.1.77', port: 80 }),
  policy: () => myPolicy,
  store: new FileStore('/var/lib/my-host/mcp/state.json'),
  audit: (entry) => myAuditLog.write(entry),
  log,
});
mcp.start();
// in the host's request handler:
if (LoxoneMcp.owns(url.pathname)) return void mcp.handle(request, response);
```

## License

Apache-2.0
