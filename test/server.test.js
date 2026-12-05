'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { ElicitRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
const { OAuthServer, acceptableRedirect, redirectMatches } = require('../dist/auth/OAuthServer');
const { StateKeeper } = require('../dist/auth/state');
const { McpHttpHandler } = require('../dist/http/McpHttpHandler');
const { registerTools } = require('../dist/tools/tools');
const { completePolicy } = require('../dist/safety/policy');
const { liveHome, setState, FakeHome } = require('./support');

const REDIRECT = 'http://127.0.0.1:43123/callback';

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

const form = (o) => new URLSearchParams(o).toString();
const post = (url, body, type = 'application/x-www-form-urlencoded') =>
  fetch(url, { method: 'POST', headers: { 'Content-Type': type }, body, redirect: 'manual' });

/** Registers a client and signs in as rudy; returns the token response. */
async function signIn(base, { control = true, scope = 'loxone:read loxone:control' } = {}) {
  const reg = await (await post(`${base}/oauth/register`, JSON.stringify({ client_name: 'Test client', redirect_uris: [REDIRECT] }), 'application/json')).json();
  const verifier = crypto.randomBytes(40).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const q = new URLSearchParams({ response_type: 'code', client_id: reg.client_id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', state: 'xyz', scope });
  const page = await (await fetch(`${base}/oauth/authorize?${q}`)).text();
  const request = /name="request" value="([^"]+)"/.exec(page)[1];
  const fields = { request, username: 'rudy', password: 'pw', decision: 'allow', ...(control ? { control: '1' } : {}) };
  const done = await post(`${base}/oauth/authorize`, form(fields));
  assert.equal(done.status, 302);
  const location = new URL(done.headers.get('location'));
  assert.equal(location.searchParams.get('state'), 'xyz');
  const code = location.searchParams.get('code');
  const tokens = await (await post(`${base}/oauth/token`, form({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: reg.client_id, code_verifier: verifier }))).json();
  return { ...tokens, clientId: reg.client_id, code, verifier };
}

async function connect(base, accessToken, onElicit) {
  const client = new Client({ name: 'test', version: '1' }, { capabilities: { elicitation: { form: {}, url: {} } } });
  client.setRequestHandler(ElicitRequestSchema, async (request) => onElicit(request.params));
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${accessToken}` } } });
  await client.connect(transport);
  return client;
}

const textOf = (result) => result.content.map((c) => c.text).join('\n');

test('redirect URIs: https, loopback http (any port), app schemes; never script or remote http', () => {
  assert.ok(acceptableRedirect('https://claude.ai/api/mcp/auth_callback'));
  assert.ok(acceptableRedirect('http://localhost:33418/callback'));
  assert.ok(acceptableRedirect('cursor://anysphere.cursor-retrieval/oauth/callback'));
  assert.ok(!acceptableRedirect('http://evil.example.com/cb'));
  assert.ok(!acceptableRedirect('javascript:alert(1)'));
  assert.ok(redirectMatches(['http://127.0.0.1/callback'], 'http://127.0.0.1:5555/callback'));
  assert.ok(!redirectMatches(['https://a.example/cb'], 'https://a.example/cb2'));
});

test('OAuth: metadata, sign-in with the Loxone user, PKCE, one-time codes, rotating refresh tokens', async () => {
  const s = await startServer();
  try {
    const unauth = await fetch(`${s.base}/mcp`, { method: 'POST' });
    assert.equal(unauth.status, 401);
    assert.match(unauth.headers.get('www-authenticate'), /resource_metadata="http:\/\/127\.0\.0\.1:\d+\/\.well-known\/oauth-protected-resource\/mcp"/);
    const prm = await (await fetch(`${s.base}/.well-known/oauth-protected-resource/mcp`)).json();
    assert.equal(prm.resource, `${s.base}/mcp`);
    const meta = await (await fetch(`${s.base}/.well-known/oauth-authorization-server`)).json();
    assert.deepEqual(meta.code_challenge_methods_supported, ['S256']);
    assert.equal(meta.registration_endpoint, `${s.base}/oauth/register`);

    // A wrong password shows the page again with an error; no redirect.
    const reg = await (await post(`${s.base}/oauth/register`, JSON.stringify({ client_name: 'X', redirect_uris: [REDIRECT] }), 'application/json')).json();
    const q = new URLSearchParams({ response_type: 'code', client_id: reg.client_id, redirect_uri: REDIRECT, code_challenge: 'a'.repeat(43), code_challenge_method: 'S256' });
    const page = await (await fetch(`${s.base}/oauth/authorize?${q}`, { headers: { 'Accept-Language': 'nl-NL,nl;q=0.9' } })).text();
    assert.match(page, /Verbinden met Test home/);
    const request = /name="request" value="([^"]+)"/.exec(page)[1];
    const wrong = await post(`${s.base}/oauth/authorize`, form({ request, username: 'rudy', password: 'nope', decision: 'allow' }));
    assert.equal(wrong.status, 200);
    assert.match(await wrong.text(), /not right/);
    // No PKCE: back to the client with an error.
    const noPkce = await fetch(`${s.base}/oauth/authorize?${new URLSearchParams({ response_type: 'code', client_id: reg.client_id, redirect_uri: REDIRECT })}`, { redirect: 'manual' });
    assert.equal(noPkce.status, 302);
    assert.match(noPkce.headers.get('location'), /error=invalid_request/);

    const tokens = await signIn(s.base);
    assert.match(tokens.access_token, /^lxa_/);
    assert.equal(tokens.scope, 'loxone:read loxone:control');
    // The code works once.
    const again = await post(`${s.base}/oauth/token`, form({ grant_type: 'authorization_code', code: tokens.code, redirect_uri: REDIRECT, client_id: tokens.clientId, code_verifier: tokens.verifier }));
    assert.equal(again.status, 400);
    assert.equal((await again.json()).error, 'invalid_grant');
    // Refresh rotates: the old refresh token stops working.
    const refreshed = await (await post(`${s.base}/oauth/token`, form({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: tokens.clientId }))).json();
    assert.ok(refreshed.access_token && refreshed.refresh_token !== tokens.refresh_token);
    const stale = await post(`${s.base}/oauth/token`, form({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: tokens.clientId }));
    assert.equal(stale.status, 400);
    // Nothing secret is stored in the clear.
    const stored = JSON.stringify(s.persisted.value);
    assert.ok(!stored.includes(refreshed.refresh_token) && !stored.includes(refreshed.access_token));
  } finally {
    await s.close();
  }
});

test('MCP: read tools over Streamable HTTP with the access token', async () => {
  const s = await startServer();
  try {
    const { access_token } = await signIn(s.base);
    const client = await connect(s.base, access_token, async () => ({ action: 'decline' }));
    const tools = (await client.listTools()).tools.map((t) => t.name).sort();
    assert.deepEqual(tools, ['control', 'describe', 'find', 'get_states', 'home_overview', 'set_light_mood']);

    const overview = textOf(await client.callTool({ name: 'home_overview', arguments: {} }));
    assert.match(overview, /## Woonkamer/);
    assert.match(overview, /climate: 21\.3°/);
    assert.match(overview, /lights Lichtsturing: Avond/);
    assert.match(overview, /blind Rolluik voor: 45% closed/);
    assert.match(overview, /light on: Lamp keuken/);

    const found = textOf(await client.callTool({ name: 'find', arguments: { query: 'rolluiken' } }));
    assert.match(found, /Rolluik voor \[Woonkamer\] \(Jalousie\): 45% closed/);
    assert.match(found, /Rolluik slaapkamer \[Slaapkamer\]/);

    const described = textOf(await client.callTool({ name: 'describe', arguments: { target: 'Rolluik voor [Woonkamer]' } }));
    assert.match(described, /setPosition\(percent \(0-100\)\)/);
    assert.match(described, /risk: normal/);

    const states = textOf(await client.callTool({ name: 'get_states', arguments: { targets: ['spots', 'buitentemperatuur', 'rolluik'] } }));
    assert.match(states, /Spots \[Keuken\]: off/);
    assert.match(states, /Buitentemperatuur: 4\.3°C/);
    assert.match(states, /"rolluik": several match/);
    await client.close();
  } finally {
    await s.close();
  }
});

test('MCP: operating within the policy, with before/after, dry run and refusals', async () => {
  const s = await startServer();
  try {
    const { access_token } = await signIn(s.base);
    const client = await connect(s.base, access_token, async () => ({ action: 'decline' }));

    const dry = await client.callTool({ name: 'control', arguments: { target: 'Spots', action: 'setBrightness', value: 40, dry_run: true } });
    assert.match(textOf(dry), /Dry run, nothing was done/);
    assert.equal(s.home.sent.length, 0);

    const done = await client.callTool({ name: 'control', arguments: { target: 'Spots', action: 'setBrightness', value: 40 } });
    assert.ok(!done.isError, textOf(done));
    assert.match(textOf(done), /Spots \[Keuken\]: setBrightness 40\. off → on, 40%/);
    assert.deepEqual(s.home.sent.at(-1), { name: 'Spots', command: '40', visuPassword: undefined });

    const bad = await client.callTool({ name: 'control', arguments: { target: 'Spots', action: 'setBrightness', value: 400 } });
    assert.ok(bad.isError);
    assert.match(textOf(bad), /must be 0-100/);
    const unknown = await client.callTool({ name: 'control', arguments: { target: 'Rolluik voor', action: 'open' } });
    assert.match(textOf(unknown), /has no action "open"\. Its actions:[\s\S]*fullUp/);

    const mood = await client.callTool({ name: 'set_light_mood', arguments: { target: 'woonkamer', mood: 'lezen' } });
    assert.match(textOf(mood), /mood Lezen\. mood: Avond → mood: Lezen/);

    const smoke = await client.callTool({ name: 'control', arguments: { target: 'Rookmelder', action: 'mute' } });
    assert.ok(smoke.isError);
    assert.match(textOf(smoke), /never operated through MCP/);

    s.policy.control = false;
    const off = await client.callTool({ name: 'control', arguments: { target: 'Spots', action: 'off' } });
    assert.match(textOf(off), /switched off on the server/);
    assert.ok(s.audits.some((a) => a.outcome === 'refused'));
    assert.ok(s.audits.some((a) => a.outcome === 'done' && a.before === 'off' && a.after === 'on, 40%'));
    await client.close();
  } finally {
    await s.close();
  }
});

test('MCP: doors and gates only after the person confirms; secured controls take the password on our own page', async () => {
  const s = await startServer();
  try {
    const { access_token } = await signIn(s.base);
    let answer = 'decline';
    const asked = [];
    const client = await connect(s.base, access_token, async (params) => {
      asked.push(params);
      if (params.mode === 'url') {
        // The person opens the page and types the visualisation password there.
        const page = await (await fetch(params.url)).text();
        assert.match(page, /Kluis/);
        const wrongPw = await post(params.url, form({ password: 'fout', decision: 'allow' }));
        assert.match(await wrongPw.text(), /not right/);
        await post(params.url, form({ password: 'geheim', decision: 'allow' }));
        return { action: 'accept' };
      }
      return { action: answer };
    });

    const declined = await client.callTool({ name: 'control', arguments: { target: 'garagedeur', action: 'open' } });
    assert.match(textOf(declined), /declined/);
    assert.equal(s.home.sent.length, 0);
    assert.match(asked[0].message, /open: Garagedeur \[Garage\]/);

    answer = 'accept';
    const opened = await client.callTool({ name: 'control', arguments: { target: 'garagedeur', action: 'open' } });
    assert.match(textOf(opened), /Garagedeur \[Garage\]: open\. closed → open/);

    const vault = await client.callTool({ name: 'control', arguments: { target: 'Kluis', action: 'on' } });
    assert.ok(!vault.isError, textOf(vault));
    assert.deepEqual(s.home.sent.at(-1), { name: 'Kluis', command: 'on', visuPassword: 'geheim' });
    assert.equal(asked.at(-1).mode, 'url');
    assert.ok(!JSON.stringify(asked).includes('geheim'), 'the password never passes the client');
    await client.close();
  } finally {
    await s.close();
  }
});

test('MCP: a read-only grant cannot operate, whatever the policy', async () => {
  const s = await startServer();
  try {
    const { access_token, scope } = await signIn(s.base, { control: false });
    assert.equal(scope, 'loxone:read');
    const client = await connect(s.base, access_token, async () => ({ action: 'accept' }));
    const r = await client.callTool({ name: 'control', arguments: { target: 'Spots', action: 'on' } });
    assert.match(textOf(r), /signed in read-only/);
    assert.equal(s.home.sent.length, 0);
    await client.close();
  } finally {
    await s.close();
  }
});
