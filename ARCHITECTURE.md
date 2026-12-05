# Architecture

```
src/
  catalog/   what each control type can do: actions, parameters, ranges, states (control-specs.json + hand-written specs)
  model/     words and names: normalising, fuzzy matching, the EN/NL/DE vocabulary, resolving names, one-line states
  safety/    the policy and the risk of each control; judge() says whether a command may run and how
  home/      LoxoneHome: one live Miniserver connection (loxone-ts-client) per signed-in Loxone user
  tools/     the MCP tools, and operate(): the one path every action takes
  auth/      the OAuth 2.1 authorization server, the sign-in and password pages
  http/      the HTTP handler (metadata, OAuth endpoints, /mcp sessions) and the elicitation confirmer
  store/     FileStore, the default McpStore
  LoxoneMcp.ts  the core a host creates; cli.ts runs it on its own (stdio or serve)
```

## The host

`LoxoneMcp` does not own a port or any files. The host passes in an `McpHost`:

- the Miniserver address
- the policy (read at every call)
- a store for the OAuth state
- an audit sink
- a logger

`cli.ts` is one host. Mimic is another, and mounts `handle()` on its own web server. This follows
the same split as `loxone-homekit`.

## One connection per person

A person signs in on `/oauth/authorize` with their Loxone user and password. The password goes
straight to the Miniserver to get an app token, and is then dropped. The store keeps
`user → token`, so after a restart the connection is rebuilt from the token. Each person's commands
run over their own connection, so the Miniserver applies that user's rights. The policy can only
narrow what the user may do, never widen it.

## Every action goes through `operate()`

`operate()` runs these steps in order:

1. **Size check.** The number of targets must not exceed `maxTargets`.
2. **Judgement.** `judge()` checks every target against the policy and the scope (all or nothing).
3. **Dry run.** A dry run stops here and reports what would happen.
4. **Confirmation.** Risky controls, or more than 5 targets, need the person's confirmation through
   form elicitation.
5. **Password.** A secured control needs its visualisation password, which the person types on the
   server's own page (URL elicitation).
6. **Execution.** Each command is sent, and the change is awaited for a short time. The state before
   and after goes into the result and the audit log.

Each elicitation is tied to its tool call with `relatedRequestId`, so it travels on that call's
stream.

## Names

`Resolver` accepts a UUID, `Name [Room]`, `Parent / Name`, `Room/Name`, or free words. Name matches
come first; kind words ("lamp", "rolluik", "Heizung") filter only when no name matches. If no single
best match stands out by a clear margin, the answer is ambiguous and lists the candidates. Tool
output uses the same `reference()` form, so whatever the model reads, it can pass back.
