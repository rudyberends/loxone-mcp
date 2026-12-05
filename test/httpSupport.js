'use strict';
// A loxone-mcp HTTP server on a free port, with a fake home: for the HTTP and connect tests.
const http = require('node:http');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { OAuthServer } = require('../dist/auth/OAuthServer');
const { StateKeeper } = require('../dist/auth/state');
const { McpHttpHandler } = require('../dist/http/McpHttpHandler');
const { registerTools } = require('../dist/tools/tools');
const { completePolicy } = require('../dist/safety/policy');
const { liveHome, setState, FakeHome } = require('./support');

/** What the fake Miniserver does with a command. */
function apply(structure, control, command) {
  if (control.type === 'Dimmer' && /^\d+$/.test(command)) setState(structure, control.name, 'position', Number(command));
  if (control.type === 'Switch' || control.type === 'Pushbutton') setState(structure, control.name, 'active', command === 'off' ? 0 : 1);
  if (control.type === 'Gate' && command === 'open') setState(structure, control.name, 'position', 1);
  if (control.type === 'LightControllerV2') setState(structure, control.name, 'activeMoods', `[${command.split('/')[1]}]`);
}

async function startServer() {
  const persisted = { value: undefined };
  const store = { load: () => persisted.value, save: (s) => (persisted.value = JSON.parse(JSON.stringify(s))) };
  const oauth = new OAuthServer(new StateKeeper(store), undefined);
  const home = new FakeHome(liveHome(), apply);
  const policy = { control: true, risky: true };
  const audits = [];
  const handler = new McpHttpHandler(oauth, {
    serverName: 'Test home',
    signIn: async (user, password) => (user === 'rudy' && password === 'pw' ? { ok: true } : { ok: false, reason: 'wrong' }),
    controlAllowed: () => policy.control,
    buildServer: (principal, confirmer) => {
      const server = new McpServer({ name: 'loxone-mcp', version: 'test' });
      registerTools(server, {
        home: async () => home,
        principal,
        policy: () => completePolicy(policy),
        confirmer: (call) => confirmer(server, call.requestId),
        audit: (e) => audits.push(e),
        now: Date.now,
      });
      return server;
    },
  });
  const server = http.createServer((req, res) => {
    void handler.handle(req, res).then((handled) => {
      if (!handled) res.writeHead(404).end();
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    home,
    handler,
    oauth,
    policy,
    audits,
    persisted,
    close: async () => {
      await handler.close();
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
    },
  };
}

module.exports = { startServer, apply };
