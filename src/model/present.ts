import type { Control, State } from 'loxone-ts-client';
import { actionsOf, describeAction, specOf } from '../catalog/actions';
import { categoryName, roomName } from './place';
import { kindsOfType } from './vocabulary';

/** `Plafondlamp [Woonkamer]`: how a control is named to the model (and how it may name it back). */
export function reference(control: Control): string {
  const name = control.parent ? `${control.parent.name} / ${control.name}` : control.name;
  const room = roomName(control);
  const base = room ? `${name} [${room}]` : name;
  const qualifier = sameNamed(control);
  return qualifier ? `${base} (${qualifier})` : base;
}

/**
 * What tells a control apart from others with its name in its room (a lighting controller and a
 * presence detector both called "Woonkamer"): its kind, else its type, else its id. Undefined when
 * the name is unique there.
 */
function sameNamed(control: Control): string | undefined {
  const pool = control.parent ? [...control.parent.subControls.values()] : (control.room?.controls ?? []);
  const others = pool.filter((c) => c !== control && c.name === control.name);
  if (!others.length) return undefined;
  const kind = (c: Control) => kindsOfType(c.type)[0]?.id ?? c.type;
  if (!others.some((c) => kind(c) === kind(control))) return kind(control);
  if (!others.some((c) => c.type === control.type)) return control.type;
  return control.uuid.slice(0, 8);
}

const pct = (v: number | undefined) => (v === undefined ? undefined : `${Math.round(v * 100)}%`);

function num(control: Control, state: string): number | undefined {
  return control.getState(state)?.numericValue;
}

function fmt(control: Control, state: string): string | undefined {
  return control.getState(state)?.formatted;
}

function json<T>(control: Control, state: string): T | undefined {
  return control.getState(state)?.json<T>();
}

function onOff(v: number | undefined): string | undefined {
  return v === undefined ? undefined : v !== 0 ? 'on' : 'off';
}

function moving(direction: number | undefined, up: string, down: string): string {
  return direction === undefined || direction === 0 ? '' : direction > 0 ? `, ${up}` : `, ${down}`;
}

/** A mood of a lighting controller. */
export interface Mood {
  id: number;
  name: string;
}

/** The moods a lighting controller offers (from its `moodList`). */
export function moodsOf(control: Control): Mood[] {
  const list = json<Array<{ id: number | string; name: string }>>(control, 'moodList') ?? [];
  return list.map((m) => ({ id: Number(m.id), name: String(m.name) })).filter((m) => Number.isFinite(m.id));
}

/** The names of the moods that are on now. */
export function activeMoodNames(control: Control): string[] | undefined {
  const active = json<Array<number | string>>(control, 'activeMoods');
  if (!active) return undefined;
  const moods = moodsOf(control);
  return active.map((id) => moods.find((m) => m.id === Number(id))?.name ?? `mood ${id}`);
}

/**
 * The current state of a control in a few words: `on, 80%`, `45% closed`, `21.3°C → 21.0°C`.
 * Read from the states each type is known by; other types show their first few states.
 */
export function summary(control: Control): string {
  const text = specificSummary(control);
  if (text !== undefined) return text;
  const parts: string[] = [];
  for (const state of control.states) {
    const value = shortValue(state);
    if (value === undefined) continue;
    parts.push(`${state.name} ${value}`);
    if (parts.length === 3) break;
  }
  return parts.length ? parts.join(', ') : 'no value yet';
}

function specificSummary(c: Control): string | undefined {
  switch (c.type) {
    case 'Switch':
    case 'Pushbutton':
    case 'InfoOnlyDigital':
    case 'PresenceDetector': {
      const v = num(c, 'active');
      if (v === undefined) return undefined;
      if (c.type === 'InfoOnlyDigital') {
        const text = c.details['text'] as { on?: string; off?: string } | undefined;
        const label = v !== 0 ? text?.on : text?.off;
        if (label) return label;
      }
      return onOff(v);
    }
    case 'TimedSwitch': {
      const v = num(c, 'deactivationDelay');
      if (v === undefined) return undefined;
      return v === 0 ? 'off' : v === -1 ? 'on (permanently)' : `on (${Math.round(v)} s left)`;
    }
    case 'Dimmer':
    case 'EIBDimmer': {
      const v = num(c, 'position');
      return v === undefined ? undefined : v > 0 ? `on, ${Math.round(v)}%` : 'off';
    }
    case 'ColorPickerV2':
      return fmt(c, 'color');
    case 'LightControllerV2': {
      const names = activeMoodNames(c);
      return names ? `mood: ${names.join(' + ') || 'none'}` : undefined;
    }
    case 'Jalousie':
    case 'CentralJalousie': {
      const v = num(c, 'position');
      if (v === undefined) return undefined;
      const state = v <= 0.005 ? 'open (up)' : v >= 0.995 ? 'closed (down)' : `${pct(v)} closed`;
      const dir = num(c, 'up') ? ', moving up' : num(c, 'down') ? ', moving down' : '';
      return state + dir;
    }
    case 'Gate':
    case 'CentralGate': {
      const v = num(c, 'position');
      if (v === undefined) return undefined;
      const state = v <= 0.005 ? 'closed' : v >= 0.995 ? 'open' : `${pct(v)} open`;
      return state + moving(num(c, 'active'), 'opening', 'closing');
    }
    case 'Window': {
      const v = num(c, 'position');
      if (v === undefined) return undefined;
      const state = v <= 0.005 ? 'closed' : v >= 0.995 ? 'open' : `${pct(v)} open`;
      return state + moving(num(c, 'direction'), 'opening', 'closing');
    }
    case 'IRoomControllerV2': {
      const actual = fmt(c, 'tempActual');
      const target = fmt(c, 'tempTarget');
      if (actual === undefined && target === undefined) return undefined;
      const mode = ['economy', 'comfort', 'building protection', 'manual'][num(c, 'activeMode') ?? -1];
      // Switched off (or no schedule running): the controller reports no mode and a target of 0.
      if (!mode && !num(c, 'tempTarget')) return `${actual ?? '?'} (off, no target)`;
      return `${actual ?? '?'} (target ${target ?? '?'}${mode ? `, ${mode}` : ''})`;
    }
    case 'WindowMonitor': {
      const open = num(c, 'numOpen');
      if (open === undefined) return undefined;
      const tilted = num(c, 'numTilted') ?? 0;
      const unlocked = num(c, 'numUnlocked') ?? 0;
      const parts = [open && `${open} open`, tilted && `${tilted} tilted`, unlocked && `${unlocked} unlocked`].filter(Boolean);
      return parts.length ? parts.join(', ') : 'all closed';
    }
    case 'IRCV2Daytimer':
    case 'Daytimer':
    case 'IRCDaytimer':
      return 'schedule (set in the Loxone app)';
    case 'InfoOnlyAnalog':
      return fmt(c, 'value');
    case 'InfoOnlyText':
      return fmt(c, 'text');
    case 'TextState':
      return textAndIcon(c);
    case 'Alarm':
    case 'CentralAlarm': {
      const armed = num(c, 'armed');
      if (armed === undefined) return undefined;
      const level = num(c, 'level') ?? 0;
      return level > 0 ? `ALARM (level ${level})` : armed ? 'armed' : 'disarmed';
    }
    case 'SmokeAlarm': {
      const level = num(c, 'level');
      return level === undefined ? undefined : level > 0 ? `ALARM (level ${level})` : 'quiet';
    }
    case 'Meter': {
      const actual = fmt(c, 'actual');
      const total = fmt(c, 'total');
      return actual === undefined ? undefined : total ? `${actual} (total ${total})` : actual;
    }
    default:
      return undefined;
  }
}

function textAndIcon(c: Control): string | undefined {
  const raw = c.getState('textAndIcon')?.json<{ text?: string }>();
  return raw?.text ?? fmt(c, 'textAndIcon');
}

/** States that carry the control's measured value, so its unit (`%.1f°`) applies to them. */
const MEASURED = /^(value|actual|total|temp|tempActual|tempTarget|position|power|energy)/i;

/**
 * A state's value as text: a text state as it is; a number with the control's format only when it is
 * the measured value (a mode or a timestamp of the same control is not "8.0°"), else plainly.
 */
export function stateValue(state: State): string | undefined {
  if (state.textValue !== undefined) return state.textValue;
  const n = state.numericValue;
  if (n === undefined) return undefined;
  if (MEASURED.test(state.name)) return state.formatted;
  return String(Math.round(n * 100) / 100);
}

/** A state's value for a summary (JSON and long texts left out). */
function shortValue(state: State): string | undefined {
  const value = stateValue(state);
  if (value === undefined || value === '') return undefined;
  if (/^[[{]/.test(value) || value.length > 60) return undefined;
  return value;
}

/** How long ago, said simply: `just now`, `5 min ago`, `3 h ago`, `2 d ago`. */
export function ago(date: Date, now: number): string {
  const s = Math.max(0, Math.round((now - date.getTime()) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

/**
 * When a control last changed, honestly: a change seen while connected has its time; a value that
 * came in with the first burst is only known to be "unchanged since" the connection.
 */
export function freshness(control: Control, connectedAt: Date | undefined, now: number): string | undefined {
  let latest: Date | undefined;
  for (const state of control.states) {
    const at = state.updatedAt;
    if (at && (!latest || at > latest)) latest = at;
  }
  if (!latest) return undefined;
  if (connectedAt && latest.getTime() - connectedAt.getTime() < 5_000) return `unchanged since ${connectedAt.toISOString()}`;
  return `changed ${ago(latest, now)}`;
}

/** Everything about one control, for `describe`. */
export function describeControl(
  control: Control,
  context: { connectedAt: Date | undefined; now: number; canControl: (control: Control) => string | true; risk: (control: Control) => string },
): string {
  const lines: string[] = [];
  const spec = specOf(control.type);
  lines.push(`${reference(control)}`);
  lines.push(`type: ${control.type}${spec ? ` (${spec.description})` : ''}`);
  const category = categoryName(control);
  if (category) lines.push(`category: ${category}`);
  lines.push(`state: ${summary(control)}`);
  const fresh = freshness(control, context.connectedAt, context.now);
  if (fresh) lines.push(`last change: ${fresh}`);
  if (control.isLocked) lines.push(`LOCKED${control.lockStatus.reason ? `: ${control.lockStatus.reason}` : ''} (cannot be operated)`);
  if (control.isSecured) lines.push('secured: needs the visualisation password (asked from the user, never from you)');

  const states = control.states
    .map((s) => {
      const value = stateValue(s);
      if (value === undefined) return undefined;
      const doc = spec?.states.find((d) => d.state === s.name)?.doc;
      const shown = value.length > 200 ? `${value.slice(0, 200)}…` : value;
      return `  ${s.name} = ${shown}${doc ? `  (${doc})` : ''}`;
    })
    .filter((s): s is string => s !== undefined);
  if (states.length) lines.push('states:', ...states);

  if (control.type === 'LightControllerV2') {
    const moods = moodsOf(control);
    if (moods.length) lines.push(`moods: ${moods.map((m) => m.name).join(', ')}`);
  }

  const actions = actionsOf(control.type);
  if (actions.length) {
    const allowed = context.canControl(control);
    lines.push(`risk: ${context.risk(control)}`);
    lines.push(allowed === true ? 'actions (use the control tool):' : `actions (not allowed for you now: ${allowed}):`);
    for (const action of actions) lines.push(`  ${describeAction(action)}`);
  } else {
    lines.push('actions: none (read-only)');
  }

  const subs = [...control.subControls.values()];
  if (subs.length) {
    lines.push('parts:');
    for (const sub of subs) lines.push(`  ${sub.name} (${sub.type}): ${summary(sub)}`);
  }
  lines.push(`id: ${control.uuidAction}`);
  return lines.join('\n');
}
