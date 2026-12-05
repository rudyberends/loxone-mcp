'use strict';
// A small Loxone home, parsed by loxone-ts-client as a real structure file would be, with values set
// through real state events: what the tools see from a live Miniserver.
const { StructureModel, ValueEvent, TextEvent } = require('loxone-ts-client');

let next = 1;
const uuid = () => {
  const n = (next++).toString(16).padStart(8, '0');
  return `${n}-0000-0001-ffff000000000000`;
};

const ROOMS = { woonkamer: 'Woonkamer', keuken: 'Keuken', garage: 'Garage', slaapkamer: 'Slaapkamer' };
const CATS = { licht: 'Verlichting', zon: 'Beschaduwing', klimaat: 'Klimaat', veilig: 'Beveiliging' };

function control(type, name, room, cat, states, extra = {}) {
  const id = uuid();
  const s = {};
  for (const st of states) s[st] = uuid();
  return [id, { name, type, uuidAction: id, ...(room ? { room } : {}), ...(cat ? { cat } : {}), states: s, ...extra }];
}

function buildHome() {
  next = 1;
  const rooms = {};
  const roomIds = {};
  for (const [k, name] of Object.entries(ROOMS)) {
    const id = uuid();
    roomIds[k] = id;
    rooms[id] = { uuid: id, name };
  }
  const cats = {};
  const catIds = {};
  for (const [k, name] of Object.entries(CATS)) {
    const id = uuid();
    catIds[k] = id;
    cats[id] = { uuid: id, name };
  }
  const [plafondId, plafond] = control('Dimmer', 'Plafondlamp', undefined, undefined, ['position', 'min', 'max', 'step']);
  const [leesId, lees] = control('Switch', 'Leeslamp', undefined, undefined, ['active']);
  const controls = Object.fromEntries([
    control('LightControllerV2', 'Lichtsturing', roomIds.woonkamer, catIds.licht, ['activeMoods', 'moodList'], {
      subControls: { [plafondId]: plafond, [leesId]: lees },
    }),
    control('Jalousie', 'Rolluik voor', roomIds.woonkamer, catIds.zon, ['position', 'shadePosition', 'up', 'down', 'autoActive']),
    control('IRoomControllerV2', 'Klimaat woonkamer', roomIds.woonkamer, catIds.klimaat, ['tempActual', 'tempTarget', 'comfortTemperature', 'activeMode', 'operatingMode'], {
      details: { format: '%.1f°' },
    }),
    control('Switch', 'Lamp keuken', roomIds.keuken, catIds.licht, ['active']),
    control('Dimmer', 'Spots', roomIds.keuken, catIds.licht, ['position', 'min', 'max', 'step']),
    control('Switch', 'Koffiezetapparaat', roomIds.keuken, undefined, ['active']),
    control('Gate', 'Garagedeur', roomIds.garage, catIds.veilig, ['position', 'active']),
    control('Pushbutton', 'Deuropener', roomIds.garage, catIds.veilig, ['active']),
    control('Switch', 'Kluis', roomIds.slaapkamer, catIds.veilig, ['active'], { isSecured: true }),
    control('Alarm', 'Inbraakalarm', undefined, catIds.veilig, ['armed', 'level']),
    control('SmokeAlarm', 'Rookmelder', roomIds.keuken, catIds.veilig, ['level']),
    control('InfoOnlyAnalog', 'Buitentemperatuur', undefined, catIds.klimaat, ['value'], { details: { format: '%.1f°C' } }),
    control('Jalousie', 'Rolluik slaapkamer', roomIds.slaapkamer, catIds.zon, ['position', 'shadePosition', 'up', 'down', 'autoActive']),
    // Named like the room's lighting controller, as Loxone Config often does.
    control('PresenceDetector', 'Lichtsturing', roomIds.woonkamer, undefined, ['active']),
  ]);
  const raw = { lastModified: '2026-12-05 10:00:00', msInfo: { msName: 'Test Miniserver', swVersion: '13.0.0.0' }, rooms, cats, controls };
  return StructureModel.parse(raw);
}

function valueEvent(value) {
  const b = Buffer.alloc(24);
  b.writeDoubleLE(value, 16);
  return ValueEvent.parse(b, 0);
}

function textEvent(text) {
  const t = Buffer.from(text, 'utf8');
  const b = Buffer.alloc(36 + t.length);
  b.writeUInt32LE(t.length, 32);
  t.copy(b, 36);
  return TextEvent.parse(b, 0);
}

/** Sets a control's state (number or text) as a state event would. */
function setState(structure, name, state, value) {
  const c = [...structure.controls.values()].find((x) => x.name === name);
  if (!c) throw new Error(`no control ${name}`);
  const s = c.getState(state);
  if (!s) throw new Error(`no state ${name}.${state}`);
  s.latestEvent = typeof value === 'string' ? textEvent(value) : valueEvent(value);
  return c;
}

/** Fills in the values of a lived-in evening. */
function liveHome() {
  const s = buildHome();
  setState(s, 'Lichtsturing', 'moodList', JSON.stringify([{ id: 1, name: 'Avond' }, { id: 2, name: 'Lezen' }, { id: 778, name: 'Uit' }]));
  setState(s, 'Lichtsturing', 'activeMoods', '[1]');
  setState(s, 'Plafondlamp', 'position', 80);
  setState(s, 'Leeslamp', 'active', 1);
  setState(s, 'Rolluik voor', 'position', 0.45);
  setState(s, 'Rolluik slaapkamer', 'position', 0);
  setState(s, 'Klimaat woonkamer', 'tempActual', 21.3);
  setState(s, 'Klimaat woonkamer', 'tempTarget', 21);
  setState(s, 'Klimaat woonkamer', 'activeMode', 1);
  setState(s, 'Lamp keuken', 'active', 1);
  setState(s, 'Spots', 'position', 0);
  setState(s, 'Garagedeur', 'position', 0);
  setState(s, 'Inbraakalarm', 'armed', 0);
  setState(s, 'Inbraakalarm', 'level', 0);
  setState(s, 'Rookmelder', 'level', 0);
  setState(s, 'Buitentemperatuur', 'value', 4.25);
  return s;
}

/**
 * A stand-in for LoxoneHome: the same surface the tools use, over the test structure. Commands are
 * recorded; `apply` (optional) turns a command into a state change, as the Miniserver would.
 */
class FakeHome {
  constructor(structure, apply) {
    const { Resolver } = require('../dist/model/resolve');
    this.structure = structure;
    this.resolver = new Resolver(structure);
    this.connectedAt = new Date(Date.now() - 3_600_000);
    this.info = { name: 'Test Miniserver', firmware: '13.0.0.0' };
    this.sent = [];
    this.apply = apply;
    this.visuPassword = 'geheim';
  }
  async send(control, command, visuPassword) {
    if (control.isSecured && visuPassword !== this.visuPassword) throw new Error('the visualisation password was wrong');
    this.sent.push({ name: control.name, command, visuPassword });
    this.apply?.(this.structure, control, command);
  }
  async checkVisuPassword(p) {
    return p === this.visuPassword;
  }
  async waitForChange() {
    return Boolean(this.apply);
  }
}

module.exports = { buildHome, liveHome, setState, FakeHome };
