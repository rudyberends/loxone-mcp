'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildCommand, findAction, ActionArgumentError, actionsOf } = require('../dist/catalog/actions');
const { Resolver } = require('../dist/model/resolve');
const { summary, reference, freshness } = require('../dist/model/present');
const { riskOf, judge, completePolicy } = require('../dist/safety/policy');
const { liveHome, setState } = require('./support');
const { LoxoneHome } = require('../dist/home/LoxoneHome');

const byName = (s, name) => [...s.controls.values()].find((c) => c.name === name);

test('actions: built from the template, checked against their ranges', () => {
  const pos = findAction('Jalousie', 'setPosition');
  assert.equal(buildCommand(pos, { value: 40 }), 'manualPosition/40');
  assert.throws(() => buildCommand(pos, { value: 140 }), ActionArgumentError);
  assert.throws(() => buildCommand(pos, {}), /needs percent/);
  assert.equal(findAction('Jalousie', 'FullUp').template, 'FullUp');
  assert.equal(findAction('Jalousie', 'full up').name, 'fullUp');
  const color = findAction('ColorPickerV2', 'setColor');
  assert.equal(buildCommand(color, { params: { hue: 120, saturation: 50, brightness: 80 } }), 'hsv(120,50,80)');
  assert.throws(() => buildCommand(color, { value: 3 }), /give them as params/);
  const tts = findAction('AudioZoneV2', 'tts');
  if (tts) assert.equal(buildCommand(tts, { value: 'eten is klaar/nu' }), `tts/${encodeURIComponent('eten is klaar/nu')}`);
  assert.ok(actionsOf('Alarm').length > 3, 'generated specs are loaded');
  assert.deepEqual(actionsOf('InfoOnlyAnalog'), []);
});

test('resolve: names, rooms, kinds, sub-controls and typos, in Dutch, German and English', () => {
  const s = liveHome();
  const r = new Resolver(s);
  const found = (q) => {
    const x = r.resolve(q);
    assert.ok('found' in x, `"${q}" should resolve, got ${JSON.stringify(Object.keys(x))}`);
    return x.found.name;
  };
  assert.equal(found('lamp keuken'), 'Lamp keuken');
  assert.equal(found('Rolluik voor [Woonkamer]'), 'Rolluik voor');
  assert.equal(found('rolluik woonkamer'), 'Rolluik voor');
  assert.equal(found('Rollladen Schlafzimmer'.replace('Schlafzimmer', 'slaapkamer')), 'Rolluik slaapkamer');
  assert.equal(found('plafondlmp'), 'Plafondlamp');
  assert.equal(found('Lichtsturing / Plafondlamp'), 'Plafondlamp');
  assert.equal(found('Woonkamer/Plafondlamp'), 'Plafondlamp');
  assert.equal(found('garagedeur'), 'Garagedeur');
  assert.equal(found(byName(s, 'Spots').uuidAction), 'Spots');

  const ambiguous = r.resolve('rolluik');
  assert.ok('ambiguous' in ambiguous);
  assert.equal(ambiguous.ambiguous.length, 2);

  const missing = r.resolve('televisie');
  assert.ok('missing' in missing);

  // A kind word narrows to that kind, also for a Switch named after a lamp.
  const lights = r.search('licht', { room: 'keuken' }).map((m) => m.control.name).sort();
  assert.deepEqual(lights, ['Lamp keuken', 'Spots']);
  assert.deepEqual(r.search(undefined, { kind: 'Jalousie' }).map((m) => m.control.name).sort(), ['Rolluik slaapkamer', 'Rolluik voor']);
  assert.deepEqual(r.search(undefined, { kind: 'zonwering' }).length, 2);
  assert.equal(r.room('woonk'), 'woonkamer');
});

test('present: one-line states that read like the app', () => {
  const s = liveHome();
  assert.equal(summary(byName(s, 'Plafondlamp')), 'on, 80%');
  assert.equal(summary(byName(s, 'Spots')), 'off');
  assert.equal(summary(byName(s, 'Rolluik voor')), '45% closed');
  assert.equal(summary(byName(s, 'Rolluik slaapkamer')), 'open (up)');
  assert.equal(summary(byName(s, 'Lichtsturing')), 'mood: Avond');
  assert.match(summary(byName(s, 'Klimaat woonkamer')), /^21\.3° \(target 21\.0°, comfort\)$/);
  assert.equal(summary(byName(s, 'Garagedeur')), 'closed');
  assert.equal(summary(byName(s, 'Inbraakalarm')), 'disarmed');
  assert.equal(summary(byName(s, 'Buitentemperatuur')), '4.3°C');
  assert.equal(reference(byName(s, 'Plafondlamp')), 'Lichtsturing / Plafondlamp [Woonkamer]');
  assert.equal(reference(byName(s, 'Inbraakalarm')), 'Inbraakalarm');
  setState(s, 'Inbraakalarm', 'level', 3);
  assert.equal(summary(byName(s, 'Inbraakalarm')), 'ALARM (level 3)');
  // A room controller that is switched off reports mode 4 and target 0 (seen on a live Gen1).
  setState(s, 'Klimaat woonkamer', 'activeMode', 4);
  setState(s, 'Klimaat woonkamer', 'tempTarget', 0);
  assert.equal(summary(byName(s, 'Klimaat woonkamer')), '21.3° (off, no target)');
});

test('present: freshness is honest about values that came with the first burst', () => {
  const s = liveHome();
  const lamp = byName(s, 'Lamp keuken');
  const now = Date.now();
  // The value came in when the connection got its states: only "unchanged since" is known.
  assert.match(freshness(lamp, new Date(now), now), /^unchanged since /);
  // A value that came in an hour after connecting is a change seen live.
  assert.equal(freshness(lamp, new Date(now - 3_600_000), now), 'changed just now');
});

test('policy: risk by type, name and icon; nothing allowed by default', () => {
  const s = liveHome();
  assert.equal(riskOf(byName(s, 'Spots')), 'normal');
  assert.equal(riskOf(byName(s, 'Garagedeur')), 'confirm');
  assert.equal(riskOf(byName(s, 'Deuropener')), 'confirm', 'a push button named after a door');
  assert.equal(riskOf(byName(s, 'Inbraakalarm')), 'confirm');
  assert.equal(riskOf(byName(s, 'Rookmelder')), 'blocked');

  const spots = byName(s, 'Spots');
  assert.equal(judge(completePolicy(undefined), spots, 'on', true).allowed, false, 'read only by default');
  const open = completePolicy({ control: true });
  assert.deepEqual(judge(open, spots, 'on', true), { allowed: true, risk: 'normal', confirm: false });
  assert.equal(judge(open, spots, 'on', false).allowed, false, 'a read-only grant cannot operate');
  assert.equal(judge(open, byName(s, 'Garagedeur'), 'open', true).allowed, false, 'risky needs the owner to allow it');
  assert.deepEqual(judge({ ...open, risky: true }, byName(s, 'Garagedeur'), 'open', true), { allowed: true, risk: 'confirm', confirm: true });
  assert.equal(judge({ ...open, risky: true }, byName(s, 'Rookmelder'), 'mute', true).allowed, false, 'blocked stays blocked');

  const kitchenOnly = completePolicy({ control: true, controllable: { rooms: ['keuken'] } });
  assert.equal(judge(kitchenOnly, spots, 'on', true).allowed, true);
  assert.equal(judge(kitchenOnly, byName(s, 'Rolluik voor'), 'FullUp', true).allowed, false);
  // A light of a controller is in its parent's room.
  const livingOnly = completePolicy({ control: true, controllable: { rooms: ['Woonkamer'] } });
  assert.equal(judge(livingOnly, byName(s, 'Plafondlamp'), 'on', true).allowed, true);

  assert.equal(judge({ ...open, blocked: ['Spots [Keuken]'] }, spots, 'on', true).allowed, false);
  assert.equal(judge({ ...open, risky: true, confirm: ['Koffiezetapparaat'] }, byName(s, 'Koffiezetapparaat'), 'on', true).confirm, true);
  assert.equal(judge({ ...open, risky: true }, spots, 'selectedcontrols/a,b/on', true).confirm, true, 'bulk commands need confirmation');
});

test('references: two controls with one name in one room are told apart, and named back exactly', () => {
  const s = liveHome();
  const resolver = new Resolver(s);
  const light = [...s.controls.values()].find((c) => c.type === 'LightControllerV2');
  const presence = [...s.controls.values()].find((c) => c.type === 'PresenceDetector');
  assert.equal(reference(light), 'Lichtsturing [Woonkamer] (light)');
  assert.equal(reference(presence), 'Lichtsturing [Woonkamer] (presence)');
  assert.equal(reference(byName(s, 'Spots')), 'Spots [Keuken]', 'a unique name stays plain');
  assert.equal(resolver.resolve('Lichtsturing [Woonkamer] (presence)').found, presence);
  assert.equal(resolver.resolve('lichtsturing [woonkamer] (light)').found, light);
  const both = resolver.resolve('Lichtsturing [Woonkamer]');
  assert.ok('ambiguous' in both, 'not just the first one');
  assert.deepEqual(both.ambiguous.map((m) => m.control.type).sort(), ['LightControllerV2', 'PresenceDetector']);
});

test('after a command: wait for the state that matters, or for the states to go quiet', async () => {
  const listeners = [];
  const home = new LoxoneHome({ host: 'x', port: 80 }, { user: 'u', password: 'p' }, {});
  home.client = { state: require('loxone-ts-client').ClientState.Ready, subscribe: (_c, cb) => (listeners.push(cb), () => listeners.splice(listeners.indexOf(cb), 1)) };
  const fire = () => [...listeners].forEach((cb) => cb());

  // A first state comes, the one that matters later: wait for it.
  let mood = 'Schemer';
  let t0 = Date.now();
  let waiting = home.waitForChange({}, 3000, () => mood !== 'Schemer');
  fire();
  setTimeout(() => ((mood = 'Uit'), fire()), 300);
  assert.equal(await waiting, true);
  assert.equal(mood, 'Uit');
  assert.ok(Date.now() - t0 < 1000, 'done when it arrived');

  // Something changed but not what we look for (it already was so): done once quiet, not at 3 s.
  t0 = Date.now();
  waiting = home.waitForChange({}, 3000, () => false);
  fire();
  assert.equal(await waiting, true);
  assert.ok(Date.now() - t0 < 1500);

  // Nothing at all: false at the time limit.
  assert.equal(await home.waitForChange({}, 50, () => false), false);
  assert.equal(listeners.length, 0, 'every subscription ended');
});
