import generated from './control-specs.json';

/** One parameter of an action: a number (optionally bounded and whole) or a piece of text. */
export interface ActionParam {
  name: string;
  kind: 'number' | 'text';
  min?: number;
  max?: number;
  integer?: boolean;
  doc?: string;
}

/** A command a control takes, as a template (`manualPosition/{percent}`) with its parameters. */
export interface ActionSpec {
  name: string;
  template: string;
  params: ActionParam[];
  doc: string;
}

/** What is known about a state of a control type (for describing it). */
export interface StateSpec {
  state: string;
  kind: string;
  doc: string;
}

export interface ControlSpec {
  type: string;
  description: string;
  actions: ActionSpec[];
  states: StateSpec[];
}

const num = (name: string, min?: number, max?: number, doc?: string): ActionParam => ({
  name,
  kind: 'number',
  ...(min !== undefined ? { min } : {}),
  ...(max !== undefined ? { max } : {}),
  ...(doc ? { doc } : {}),
});

const act = (name: string, template: string, doc: string, params: ActionParam[] = []): ActionSpec => ({ name, template, params, doc });

/**
 * The control types loxone-ts-client wraps by hand (so they are not in its generated specs). Their
 * commands are written out here, from the Loxone structure-file documentation.
 */
const HANDWRITTEN: ControlSpec[] = [
  {
    type: 'Switch',
    description: 'On/off switch.',
    actions: [act('on', 'on', 'Switches on.'), act('off', 'off', 'Switches off.'), act('pulse', 'pulse', 'Toggles once (a short pulse).')],
    states: [{ state: 'active', kind: 'boolean', doc: 'Whether it is on.' }],
  },
  {
    type: 'Pushbutton',
    description: 'Push button (a pulse, or held on/off).',
    actions: [act('pulse', 'pulse', 'A short press.'), act('on', 'on', 'Holds it on.'), act('off', 'off', 'Releases it.')],
    states: [{ state: 'active', kind: 'boolean', doc: 'Whether it is pressed / on.' }],
  },
  ...['Dimmer', 'EIBDimmer'].map(
    (type): ControlSpec => ({
      type,
      description: 'Dimmable light.',
      actions: [
        act('on', 'on', 'Switches on (at the last brightness).'),
        act('off', 'off', 'Switches off.'),
        act('setBrightness', '{position}', 'Sets the brightness in percent (0 = off).', [num('position', 0, 100, 'percent')]),
      ],
      states: [{ state: 'position', kind: 'number', doc: 'Brightness in percent (0 = off).' }],
    }),
  ),
  {
    type: 'Jalousie',
    description: 'Blind, shade or roller shutter. Position 0 % = fully up/open, 100 % = fully down/closed.',
    actions: [
      act('fullUp', 'FullUp', 'Moves fully up (open).'),
      act('fullDown', 'FullDown', 'Moves fully down (closed).'),
      act('stop', 'stop', 'Stops moving.'),
      act('shade', 'shade', 'Moves to the shading position.'),
      act('setPosition', 'manualPosition/{percent}', 'Moves to a position: 0 = fully up, 100 = fully down.', [num('percent', 0, 100)]),
      act('setSlats', 'manualLamelle/{percent}', 'Sets the slat angle in percent (venetian blinds only).', [num('percent', 0, 100)]),
      act('enableAuto', 'auto', 'Turns automatic shading on.'),
      act('disableAuto', 'NoAuto', 'Turns automatic shading off.'),
    ],
    states: [
      { state: 'position', kind: 'number', doc: '0 = fully up/open, 1 = fully down/closed.' },
      { state: 'shadePosition', kind: 'number', doc: 'Slat position, 0..1.' },
      { state: 'up', kind: 'boolean', doc: 'Moving up.' },
      { state: 'down', kind: 'boolean', doc: 'Moving down.' },
      { state: 'autoActive', kind: 'boolean', doc: 'Automatic shading on.' },
    ],
  },
  {
    type: 'Gate',
    description: 'Gate or garage door. Position 0 = closed, 1 = open.',
    actions: [
      act('open', 'open', 'Opens.'),
      act('close', 'close', 'Closes.'),
      act('stop', 'stop', 'Stops.'),
      act('partiallyOpen', 'PartiallyOpen', 'Opens partially (when configured).'),
    ],
    states: [
      { state: 'position', kind: 'number', doc: '0 = closed, 1 = fully open.' },
      { state: 'active', kind: 'number', doc: '-1 = closing, 0 = still, 1 = opening.' },
    ],
  },
  {
    type: 'Window',
    description: 'Motorised window. Position 0 = closed, 1 = open.',
    actions: [
      act('open', 'fullopen', 'Opens fully.'),
      act('close', 'fullclose', 'Closes fully.'),
      act('stop', 'stop', 'Stops.'),
      act('slightlyOpen', 'slightlyOpen', 'Opens slightly.'),
      act('setPosition', 'moveToPosition/{percent}', 'Moves to a position in percent (0 = closed).', [num('percent', 0, 100)]),
    ],
    states: [
      { state: 'position', kind: 'number', doc: '0 = closed, 1 = fully open.' },
      { state: 'direction', kind: 'number', doc: '-1 = closing, 0 = still, 1 = opening.' },
    ],
  },
  {
    type: 'ColorPickerV2',
    description: 'Colour light.',
    actions: [
      act('setColor', 'hsv({hue},{saturation},{brightness})', 'Sets a colour (hue 0-360, saturation and brightness 0-100).', [
        num('hue', 0, 360),
        num('saturation', 0, 100),
        num('brightness', 0, 100),
      ]),
      act('setWhite', 'temp({brightness},{kelvin})', 'Sets white light: brightness 0-100 and colour temperature in kelvin (2700-6500).', [
        num('brightness', 0, 100),
        num('kelvin', 2000, 6500),
      ]),
      act('setBrightness', 'setBrightness/{brightness}', 'Sets the brightness, keeping the colour.', [num('brightness', 0, 100)]),
    ],
    states: [{ state: 'color', kind: 'text', doc: 'The colour: hsv(h,s,v) or temp(brightness,kelvin).' }],
  },
  {
    type: 'LightControllerV2',
    description: 'Lighting controller of a room: its lights and moods (scenes).',
    actions: [
      act('mood', 'changeTo/{moodId}', 'Switches to a mood (use set_light_mood to pick one by name).', [num('moodId')]),
      act('allOff', 'changeTo/778', 'Switches every light of the controller off (the "Off" mood).'),
      act('addMood', 'addMood/{moodId}', 'Adds a mood to the active ones.', [num('moodId')]),
      act('removeMood', 'removeMood/{moodId}', 'Removes a mood from the active ones.', [num('moodId')]),
      act('nextMood', 'plus', 'Next mood.'),
      act('previousMood', 'minus', 'Previous mood.'),
    ],
    states: [
      { state: 'activeMoods', kind: 'text', doc: 'JSON array of the active mood ids.' },
      { state: 'moodList', kind: 'text', doc: 'JSON array of the moods: { id, name, ... }.' },
    ],
  },
  {
    type: 'IRoomControllerV2',
    description: 'Room climate controller (heating/cooling) of a room.',
    actions: [
      act('setComfortTemperature', 'setComfortTemperature/{temperature}', 'Sets the comfort temperature (°C) the schedule heats to.', [num('temperature', 5, 40)]),
      act('override', 'override/{mode}/{seconds}/{temperature}', 'Temporarily holds a temperature: mode 3 = manual, for `seconds`, at `temperature` °C.', [
        num('mode', 0, 5),
        num('seconds', 60, 604800),
        num('temperature', 5, 40),
      ]),
      act('stopOverride', 'stopOverride', 'Ends a temporary override; the schedule takes over again.'),
      act('setOperatingMode', 'setOperatingMode/{mode}', 'Sets the operating mode (0 = auto, 1 = auto heating, 2 = auto cooling, 3 = heating only, 4 = cooling only).', [
        num('mode', 0, 4),
      ]),
    ],
    states: [
      { state: 'tempActual', kind: 'number', doc: 'Measured room temperature (°C).' },
      { state: 'tempTarget', kind: 'number', doc: 'Target temperature now (°C).' },
      { state: 'comfortTemperature', kind: 'number', doc: 'Comfort temperature (°C).' },
      { state: 'activeMode', kind: 'number', doc: 'Active mode: 0 = economy, 1 = comfort, 2 = building protection, 3 = manual; other values (with target 0) = off.' },
      { state: 'operatingMode', kind: 'number', doc: 'Operating mode.' },
    ],
  },
  {
    type: 'InfoOnlyAnalog',
    description: 'A value shown in the app (a sensor reading).',
    actions: [],
    states: [{ state: 'value', kind: 'number', doc: 'The value.' }],
  },
  {
    type: 'InfoOnlyDigital',
    description: 'An on/off state shown in the app (a contact or sensor).',
    actions: [],
    states: [{ state: 'active', kind: 'boolean', doc: 'Whether it is on.' }],
  },
  {
    type: 'InfoOnlyText',
    description: 'A text shown in the app.',
    actions: [],
    states: [{ state: 'text', kind: 'text', doc: 'The text.' }],
  },
];

const SPECS = new Map<string, ControlSpec>();
for (const spec of [...(generated as ControlSpec[]), ...HANDWRITTEN]) SPECS.set(spec.type, spec);

/** The spec of a control type, when known. */
export function specOf(type: string): ControlSpec | undefined {
  return SPECS.get(type);
}

/** The actions a control type takes (none when unknown or read-only). */
export function actionsOf(type: string): ActionSpec[] {
  return SPECS.get(type)?.actions ?? [];
}

/** Finds an action by its name or its command (case and punctuation ignored). */
export function findAction(type: string, name: string): ActionSpec | undefined {
  const wanted = squash(name);
  const actions = actionsOf(type);
  return (
    actions.find((a) => squash(a.name) === wanted) ??
    actions.find((a) => squash(a.template.split('/')[0] ?? '') === wanted && a.params.length === 0) ??
    actions.find((a) => squash(a.template.split('/')[0] ?? '') === wanted)
  );
}

/** The arguments given for an action: a single `value` or named `params`. */
export interface ActionArgs {
  value?: number | string | boolean;
  params?: Record<string, number | string | boolean>;
}

/** Why the arguments do not fit the action (the model gets this back to correct itself). */
export class ActionArgumentError extends Error {}

/**
 * Builds the command for an action from its arguments: each `{param}` of the template filled in,
 * numbers checked (and rounded where whole), text escaped for the URL.
 */
export function buildCommand(action: ActionSpec, args: ActionArgs): string {
  const values = new Map<string, number | string | boolean>(Object.entries(args.params ?? {}));
  if (args.value !== undefined) {
    const free = action.params.filter((p) => !values.has(p.name));
    if (free.length !== 1) {
      throw new ActionArgumentError(
        action.params.length === 0
          ? `"${action.name}" takes no value`
          : `"${action.name}" takes ${action.params.map((p) => p.name).join(', ')}: give them as params`,
      );
    }
    values.set(free[0]!.name, args.value);
  }
  let command = action.template;
  for (const param of action.params) {
    const raw = values.get(param.name);
    if (raw === undefined) throw new ActionArgumentError(`"${action.name}" needs ${describeParam(param)}`);
    command = command.replace(`{${param.name}}`, formatParam(action, param, raw));
  }
  return command;
}

function formatParam(action: ActionSpec, param: ActionParam, raw: number | string | boolean): string {
  if (param.kind === 'text') return encodeURIComponent(String(raw));
  const value = typeof raw === 'boolean' ? (raw ? 1 : 0) : typeof raw === 'number' ? raw : Number(String(raw).replace(',', '.'));
  if (!Number.isFinite(value)) throw new ActionArgumentError(`"${action.name}": ${param.name} must be a number, not "${String(raw)}"`);
  if ((param.min !== undefined && value < param.min) || (param.max !== undefined && value > param.max)) {
    throw new ActionArgumentError(`"${action.name}": ${param.name} must be ${range(param)}, not ${value}`);
  }
  return String(param.integer ? Math.round(value) : Math.round(value * 1000) / 1000);
}

/** `percent (0-100)`, `name (text)`. */
export function describeParam(param: ActionParam): string {
  if (param.kind === 'text') return `${param.name} (text)`;
  const r = range(param);
  return r ? `${param.name} (${r})` : param.name;
}

/** `setPosition(percent 0-100) — Moves to …`. */
export function describeAction(action: ActionSpec): string {
  const params = action.params.map(describeParam).join(', ');
  return `${action.name}${params ? `(${params})` : ''}: ${action.doc}`;
}

function range(param: ActionParam): string {
  if (param.min !== undefined && param.max !== undefined) return `${param.min}-${param.max}`;
  if (param.min !== undefined) return `≥ ${param.min}`;
  if (param.max !== undefined) return `≤ ${param.max}`;
  return '';
}

function squash(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]/g, '');
}
