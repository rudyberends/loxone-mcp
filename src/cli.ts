#!/usr/bin/env node
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { LoginFlow, mcpUrl, tokenFileFor } from './connect/LoginFlow';
import { RemoteBridge, signInOnce, signOut } from './connect/RemoteBridge';
import type { AuditEntry, McpLog } from './McpHost';
import { LoxoneMcp } from './LoxoneMcp';
import type { McpPolicy } from './safety/policy';
import { FileStore } from './store/FileStore';
import { VERSION } from './version';

const USAGE = `loxone-mcp ${VERSION}: an MCP server for a Loxone Miniserver (Gen1 and Gen2).

  loxone-mcp stdio     one person, for a local client (Claude Desktop, Claude Code)
                       env LOXONE_HOST, LOXONE_USER, LOXONE_PASSWORD
  loxone-mcp serve     an HTTP server with OAuth: each person signs in with their Loxone user
                       env LOXONE_HOST
  loxone-mcp connect <url>
                       a local stdio server that relays to a loxone-mcp server on your network
                       (such as Mimic: http://mimic:8080), signing in with OAuth itself; for
                       clients that refuse OAuth over plain HTTP (Claude Code, Claude Desktop)
  loxone-mcp login <url>   sign in to that server once (opens the browser)
  loxone-mcp logout <url>  sign out: revoke the access and forget the tokens

Options:
  --control            allow operating devices (default: read only)
  --risky              also doors, gates and alarms (always after the person confirms)
  --port <n>           serve: the port (default 8765)
  --data <dir>         serve: where state, policy.json and audit.jsonl live (default ./.loxone-mcp)
  --public-url <url>   serve: the URL clients reach it at (behind a reverse proxy)
  --trust-proxy        serve: trust X-Forwarded-* headers
  --tls                the Miniserver speaks HTTPS (Gen2)

LOXONE_HOST is host or host:port of the Miniserver. serve reads its policy from <data>/policy.json
when there is one (see README); --control/--risky apply when there is none.`;

/** Logs to stderr (stdout is the MCP channel in stdio mode). */
const log: McpLog = {
  debug: () => undefined,
  info: (m, meta) => console.error(`[loxone-mcp] ${m}${meta ? ` ${JSON.stringify(meta)}` : ''}`),
  warn: (m, meta) => console.error(`[loxone-mcp] WARN ${m}${meta ? ` ${JSON.stringify(meta)}` : ''}`),
  error: (m, meta) => console.error(`[loxone-mcp] ERROR ${m}${meta ? ` ${JSON.stringify(meta)}` : ''}`),
};

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      control: { type: 'boolean' },
      risky: { type: 'boolean' },
      port: { type: 'string' },
      data: { type: 'string' },
      'public-url': { type: 'string' },
      'trust-proxy': { type: 'boolean' },
      tls: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
    },
  });
  if (values.version) return void console.log(VERSION);
  const mode = positionals[0];
  if (mode === 'connect' || mode === 'login' || mode === 'logout') {
    if (!positionals[1]) return void console.error(USAGE);
    const url = mcpUrl(positionals[1]);
    const login = new LoginFlow(url, tokenFileFor(url.href), { log });
    if (mode === 'login') return signInOnce(login, log);
    if (mode === 'logout') return signOut(login, log);
    const bridge = new RemoteBridge(new StdioServerTransport(), login, log);
    await bridge.start();
    const stop = () => void bridge.close().finally(() => process.exit(0));
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    return;
  }
  if (values.help || (mode !== 'stdio' && mode !== 'serve')) return void console.error(USAGE);

  const address = miniserver(process.env['LOXONE_HOST'], values.tls ?? process.env['LOXONE_TLS'] === '1');
  const flagPolicy: Partial<McpPolicy> = { control: Boolean(values.control), risky: Boolean(values.risky) };

  if (mode === 'stdio') {
    const user = process.env['LOXONE_USER'];
    const password = process.env['LOXONE_PASSWORD'];
    if (!user || !password) throw new Error('set LOXONE_USER and LOXONE_PASSWORD');
    await LoxoneMcp.serveStdio({ miniserver: () => address, policy: () => flagPolicy, log }, { user, password }, flagPolicy.control ?? false);
    return;
  }

  const dir = path.resolve(values.data ?? '.loxone-mcp');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const policyFile = path.join(dir, 'policy.json');
  const auditFile = path.join(dir, 'audit.jsonl');
  const publicUrl = values['public-url'];
  const mcp = new LoxoneMcp(
    {
      miniserver: () => address,
      policy: () => readPolicy(policyFile) ?? flagPolicy,
      store: new FileStore(path.join(dir, 'state.json')),
      audit: (entry: AuditEntry) => fs.appendFileSync(auditFile, `${JSON.stringify(entry)}\n`, { mode: 0o600 }),
      log,
      ...(publicUrl ? { publicUrl: () => publicUrl } : {}),
    },
    { trustProxy: Boolean(values['trust-proxy']) },
  );
  const port = Number(values.port ?? 8765);
  const server = http.createServer((req, res) => {
    void mcp.handle(req, res).then((handled) => {
      if (!handled) res.writeHead(404, { 'Content-Type': 'text/plain' }).end('loxone-mcp: the MCP endpoint is /mcp\n');
    });
  });
  server.listen(port, () => log.info(`listening on port ${port}; MCP endpoint ${publicUrl ?? `http://<this host>:${port}`}/mcp`));
  mcp.start();
  const stop = () => {
    server.close();
    void mcp.stop().finally(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

function miniserver(value: string | undefined, useTls: boolean) {
  if (!value) throw new Error('set LOXONE_HOST to the Miniserver (host or host:port)');
  const m = /^(.*?)(?::(\d+))?$/.exec(value.replace(/^https?:\/\//, '').replace(/\/+$/, ''))!;
  return { host: m[1]!, port: Number(m[2] ?? (useTls ? 443 : 80)), useTls };
}

function readPolicy(file: string): Partial<McpPolicy> | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<McpPolicy>;
  } catch {
    return undefined;
  }
}

main().catch((error: Error) => {
  log.error(error.message);
  process.exit(1);
});
