import type { Control } from 'loxone-ts-client';
import { categoryName, roomName } from '../model/place';
import { normalize, words } from '../model/text';

/**
 * How dangerous operating a control is:
 * - `normal`: lights, blinds, heating, music: done when allowed.
 * - `confirm`: doors, gates, alarms, windows, sauna, bulk commands to central blocks: done only after
 *   the person confirms it in their client (MCP elicitation), never on the model's word alone.
 * - `blocked`: care and smoke alarms, access codes: never through MCP.
 */
export type Risk = 'normal' | 'confirm' | 'blocked';

const BLOCKED_TYPES = new Set(['AalEmergency', 'AalSmartAlarm', 'SmokeAlarm', 'NfcCodeTouch']);
const CONFIRM_TYPES = new Set([
  'Alarm',
  'CentralAlarm',
  'AlarmChain',
  'Gate',
  'CentralGate',
  'Window',
  'CentralWindow',
  'Intercom',
  'IntercomV2',
  'Sauna',
]);
/** Words in a name that make a switch or button a door, gate or lock (EN, NL, DE). */
const ACCESS_WORDS = new Set([
  'door', 'frontdoor', 'gate', 'garage', 'lock', 'unlock', 'entrance',
  'deur', 'voordeur', 'achterdeur', 'zijdeur', 'poort', 'garagedeur', 'garagepoort', 'slot', 'hek', 'toegang', 'deuropener',
  'tur', 'haustur', 'tor', 'garagentor', 'schloss', 'turoffner', 'eingang', 'zugang',
  'nuki',
]);
const ACCESS_ICON = /door|gate|garage|lock|key|tuer|tor/i;
/** Commands that act on several controls of a central block at once. */
const BULK_COMMAND = /^selectedcontrols\//i;

/** How dangerous operating this control is (before the policy's own lists). */
export function riskOf(control: Control): Risk {
  const type = control.type;
  if (BLOCKED_TYPES.has(type)) return 'blocked';
  if (CONFIRM_TYPES.has(type)) return 'confirm';
  if (['Switch', 'Pushbutton', 'TimedSwitch', 'PulseAt', 'Gate', 'UpDownLeftRight'].includes(type)) {
    const name = words(control.name).concat(control.parent ? words(control.parent.name) : []);
    if (name.some((w) => ACCESS_WORDS.has(w))) return 'confirm';
    if (ACCESS_ICON.test(control.defaultIcon ?? '')) return 'confirm';
  }
  return 'normal';
}

/** What the owner of the server allows the assistant to do. Set once, not by the model. */
export interface McpPolicy {
  /** Whether anything may be operated at all (off: read only). */
  control: boolean;
  /** What may be operated: everything, or only these rooms / categories / controls (by name or id). */
  controllable: 'all' | { rooms?: string[]; categories?: string[]; controls?: string[] };
  /** Controls never operated (by id or name), whatever else allows. */
  blocked?: string[];
  /** Further controls that need the person's confirmation (by id or name). */
  confirm?: string[];
  /** Whether doors, gates, alarms and other `confirm` controls may be operated (always with confirmation). */
  risky: boolean;
  /**
   * When the client cannot ask the person (no elicitation): refuse `confirm` actions (default), or
   * rely on the client's own approval of each tool call.
   */
  withoutConfirmation: 'refuse' | 'client-approval';
  /** The most controls one call may operate. */
  maxTargets: number;
}

export const DEFAULT_POLICY: McpPolicy = {
  control: false,
  controllable: 'all',
  risky: false,
  withoutConfirmation: 'refuse',
  maxTargets: 20,
};

/** A policy with every missing part filled from the default. */
export function completePolicy(policy: Partial<McpPolicy> | undefined): McpPolicy {
  return { ...DEFAULT_POLICY, ...(policy ?? {}) };
}

/** Whether a control is named in a list (by its id, its name, or `Name [Room]`). */
export function listed(list: readonly string[] | undefined, control: Control): boolean {
  if (!list?.length) return false;
  const id = control.uuidAction.toLowerCase();
  const name = normalize(control.name);
  const room = normalize(roomName(control) ?? '');
  return list.some((entry) => {
    const e = entry.trim();
    if (e.toLowerCase() === id) return true;
    const m = /^(.*?)\s*\[(.+)\]\s*$/.exec(e);
    if (m) return normalize(m[1]!) === name && normalize(m[2]!) === room;
    return normalize(e) === name;
  });
}

/** The verdict on operating a control. */
export type Verdict = { allowed: true; confirm: boolean; risk: Risk } | { allowed: false; reason: string; risk: Risk };

/**
 * Whether the policy lets this control be operated with this command, and whether the person must
 * confirm it first. `canControl` is the caller's scope (an OAuth grant may be read-only).
 */
export function judge(policy: McpPolicy, control: Control, command: string | undefined, canControl: boolean): Verdict {
  let risk = riskOf(control);
  if (listed(policy.blocked, control)) risk = 'blocked';
  else if (risk === 'normal' && (listed(policy.confirm, control) || (command !== undefined && BULK_COMMAND.test(command)))) risk = 'confirm';

  if (!canControl) return { allowed: false, risk, reason: 'this connection was signed in read-only' };
  if (!policy.control) return { allowed: false, risk, reason: 'operating devices is switched off on the server (read only)' };
  if (risk === 'blocked') return { allowed: false, risk, reason: 'this kind of control is never operated through MCP (safety)' };
  if (!inScope(policy, control)) return { allowed: false, risk, reason: 'this control is not in what the server allows to be operated' };
  if (risk === 'confirm' && !policy.risky) {
    return { allowed: false, risk, reason: 'doors, gates, alarms and similar are not allowed on the server' };
  }
  if (control.isLocked) return { allowed: false, risk, reason: 'the control is locked in Loxone' };
  return { allowed: true, risk, confirm: risk === 'confirm' };
}

function inScope(policy: McpPolicy, control: Control): boolean {
  if (policy.controllable === 'all') return true;
  const { rooms, categories, controls } = policy.controllable;
  const room = normalize(roomName(control) ?? '');
  const category = normalize(categoryName(control) ?? '');
  if (rooms?.some((r) => normalize(r) === room)) return true;
  if (categories?.some((c) => normalize(c) === category)) return true;
  if (listed(controls, control)) return true;
  if (control.parent && listed(controls, control.parent)) return true;
  return false;
}
