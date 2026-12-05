'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const { ElicitRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
const { LoginFlow, mcpUrl, tokenFileFor } = require('../dist/connect/LoginFlow');
const { RemoteBridge, signOut } = require('../dist/connect/RemoteBridge');
const { startServer } = require('./httpSupport');

const textOf = (result) => result.content.map((c) => c.text).join('\n');

/** The person at the browser: signs in as rudy, and the browser follows the redirect to the callback. */
function browser(opened, { control = true } = {}) {
  return async (url) => {
    opened.push(url);
    const page = await (await fetch(url)).text();
    const request = /name="request" value="([^"]+)"/.exec(page)[1];
    const fields = { request, username: 'rudy', password: 'pw', decision: 'allow', ...(control ? { control: '1' } : {}) };
    const done = await fetch(new URL('/oauth/authorize', url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields),
      redirect: 'manual',
    });
    const callback = await fetch(done.headers.get('location'));
    assert.equal(callback.status, 200);
    assert.match(await callback.text(), /Signed in/);
  };
}

/** A client (as Claude Code would be) talking to the bridge, which talks to the server. */
async function bridged(s, file, opened, onElicit = async () => ({ action: 'accept' })) {
  const [clientSide, bridgeSide] = InMemoryTransport.createLinkedPair();
  const login = new LoginFlow(mcpUrl(s.base), file, { openBrowser: browser(opened) });
  const bridge = new RemoteBridge(bridgeSide, login);
  await bridge.start();
  const client = new Client({ name: 'Claude Code', version: '1' }, { capabilities: { elicitation: { form: {}, url: {} } } });
  client.setRequestHandler(ElicitRequestSchema, async (request) => onElicit(request.params));
  await client.connect(clientSide);
  return { client, bridge, login };
}

const tempFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'loxone-mcp-connect-')), 'server.json');

test('connect: the server URL, and one private token file per server', () => {
  assert.equal(mcpUrl('mimic.local:8080').href, 'http://mimic.local:8080/mcp');
  assert.equal(mcpUrl('https://home.example.com/').href, 'https://home.example.com/mcp');
  assert.equal(mcpUrl('http://mimic.local:8080/custom/mcp').href, 'http://mimic.local:8080/custom/mcp');
  assert.notEqual(tokenFileFor('http://a:8080/mcp', '/x'), tokenFileFor('http://b:8080/mcp', '/x'));
});

test('connect: signs in once through the browser over plain HTTP, relays the tools and keeps only tokens', async () => {
  const s = await startServer();
  const file = tempFile();
  const opened = [];
  try {
    const first = await bridged(s, file, opened);
    assert.equal(opened.length, 1, 'the sign-in page was opened');
    assert.match(opened[0].href, /\/oauth\/authorize\?/);
    const tools = (await first.client.listTools()).tools.map((t) => t.name);
    assert.ok(tools.includes('find') && tools.includes('control'));
    assert.match(textOf(await first.client.callTool({ name: 'get_states', arguments: { targets: ['Garagedeur'] } })), /Garagedeur \[Garage\]: closed/);
    await first.client.close();
    await first.bridge.close();

    const saved = fs.readFileSync(file, 'utf8');
    assert.ok(JSON.parse(saved).tokens.refresh_token);
    assert.doesNotMatch(saved, /"pw"|password/);
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);

    // A second start uses the kept token: no browser.
    const second = await bridged(s, file, opened);
    assert.match(textOf(await second.client.callTool({ name: 'find', arguments: { query: 'garagedeur' } })), /Garagedeur/);
    assert.equal(opened.length, 1);
    await second.client.close();
    await second.bridge.close();
  } finally {
    await s.close();
  }
});

test('connect: the server losing the session is unseen; confirmations pass through to the person', async () => {
  const s = await startServer();
  const opened = [];
  const asked = [];
  try {
    const { client, bridge } = await bridged(s, tempFile(), opened, async (params) => {
      asked.push(params.message);
      return { action: 'accept' };
    });
    // The server forgets every session of the grant (as after a restart).
    for (const id of Object.keys(s.persisted.value.grants)) await s.handler.dropGrant(id);
    const result = await client.callTool({ name: 'control', arguments: { target: 'garagedeur', action: 'open' } });
    assert.match(textOf(result), /Garagedeur \[Garage\]: open\. closed → open/);
    assert.match(asked[0], /open: Garagedeur \[Garage\]/);
    assert.equal(opened.length, 1, 'no new sign-in for a new session');
    await client.close();
    await bridge.close();
  } finally {
    await s.close();
  }
});

test('connect: logout revokes the grant at the server and forgets the token', async () => {
  const s = await startServer();
  const file = tempFile();
  try {
    const { client, bridge, login } = await bridged(s, file, []);
    await client.close();
    await bridge.close();
    const revoked = [];
    s.oauth.onRevoked = (id, user) => revoked.push(user);
    await signOut(login);
    assert.deepEqual(revoked, ['rudy'], 'the server was told, so it can let go of the Loxone user');
    assert.deepEqual(Object.keys(s.persisted.value.grants), []);
    assert.equal(fs.existsSync(file), false);
  } finally {
    await s.close();
  }
});
