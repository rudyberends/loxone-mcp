import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Control } from 'loxone-ts-client';
import { z } from 'zod';
import { ActionArgumentError, actionsOf, buildCommand, describeAction, findAction } from '../catalog/actions';
import type { LoxoneHome } from '../home/LoxoneHome';
import { roomName } from '../model/place';
import { activeMoodNames, describeControl, freshness, moodsOf, reference, summary } from '../model/present';
import { listMatches, looksLike, type Resolution } from '../model/resolve';
import { normalize, phraseScore, words } from '../model/text';
import { KIND_IDS, kindOf } from '../model/vocabulary';
import { judge } from '../safety/policy';
import { SCOPE_CONTROL, type ToolContext } from './context';
import { operate, text, type Step, type ToolResult } from './operate';

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

/** The core's tools: find and read everything, and operate it within the policy. */
export function registerTools(server: McpServer, context: ToolContext): void {
  server.registerTool(
    'home_overview',
    {
      title: 'Home overview',
      description:
        'Start here. What is going on in the home now, per room: temperatures, lights that are on, blinds, open windows and gates, alarms, presence. Give a room to list everything in it.',
      inputSchema: { room: z.string().optional().describe('A room name (any spelling) to list all its controls.') },
      annotations: READ_ONLY,
    },
    ({ room }) => guarded(context, async (home) => overview(context, home, room)),
  );

  server.registerTool(
    'find',
    {
      title: 'Find controls',
      description:
        `Finds controls by name, room and kind, in any language ("lamp keuken", "Rollladen Bad", "thermostat bedroom"). Returns "Name [Room]" references to use with the other tools, with their state. Kinds: ${KIND_IDS.join(', ')}.`,
      inputSchema: {
        query: z.string().optional().describe('Words to look for; empty lists everything in the room/kind.'),
        room: z.string().optional(),
        kind: z.string().optional().describe(`One of: ${KIND_IDS.join(', ')} (or a word for it in English, Dutch or German).`),
        limit: z.number().int().min(1).max(100).optional().describe('Default 25.'),
      },
      annotations: READ_ONLY,
    },
    ({ query, room, kind, limit }) =>
      guarded(context, async (home) => {
        if (room && !home.resolver.room(room)) return text(`No room "${room}". Rooms: ${roomList(home)}.`, true);
        const matches = home.resolver.search(query, { ...(room ? { room } : {}), ...(kind ? { kind } : {}), limit: limit ?? 25 });
        if (!matches.length) {
          return text(`Nothing found${query ? ` for "${query}"` : ''}${room ? ` in ${room}` : ''}${kind ? ` of kind ${kind}` : ''}. Rooms: ${roomList(home)}. Kinds: ${KIND_IDS.join(', ')}.`);
        }
        return text(matches.map((m) => `- ${reference(m.control)} (${m.control.type}): ${summary(m.control)}`).join('\n'));
      }),
  );

  server.registerTool(
    'describe',
    {
      title: 'Describe a control',
      description: 'Everything about one control: all its states with their meaning, when it last changed, its parts, and the actions it takes (with parameters) and whether you may use them.',
      inputSchema: { target: z.string().describe('"Name [Room]" as other tools return it, a name, or an id.') },
      annotations: READ_ONLY,
    },
    ({ target }) =>
      guarded(context, async (home) =>
        withControl(home, target, (control) =>
          text(
            describeControl(control, {
              connectedAt: home.connectedAt,
              now: context.now(),
              canControl: (c) => {
                const v = judge(context.policy(), c, undefined, context.principal.scopes.has(SCOPE_CONTROL));
                return v.allowed ? true : v.reason;
              },
              risk: (c) => {
                const v = judge(context.policy(), c, undefined, true);
                return v.risk === 'confirm' ? 'needs the person to confirm' : v.risk === 'blocked' ? 'never through MCP' : 'normal';
              },
            }),
          ),
        ),
      ),
  );

  server.registerTool(
    'get_states',
    {
      title: 'Read states',
      description: 'The current state of several controls at once, each with how fresh it is.',
      inputSchema: { targets: z.array(z.string()).min(1).max(50).describe('"Name [Room]" references, names or ids.') },
      annotations: READ_ONLY,
    },
    ({ targets }) =>
      guarded(context, async (home) => {
        const lines = targets.map((t) => {
          const r = home.resolver.resolve(t);
          if ('found' in r) {
            const fresh = freshness(r.found, home.connectedAt, context.now());
            return `- ${reference(r.found)}: ${summary(r.found)}${fresh ? ` (${fresh})` : ''}`;
          }
          if ('ambiguous' in r) return `- "${t}": several match: ${r.ambiguous.map((m) => reference(m.control)).join('; ')}`;
          return `- "${t}": not found`;
        });
        return text(lines.join('\n'));
      }),
  );

  server.registerTool(
    'control',
    {
      title: 'Operate a control',
      description:
        'Operates one or more controls with an action from describe (e.g. on, off, setBrightness, setPosition, fullUp, setComfortTemperature). Doors, gates, alarms and more than 5 controls at once are only done after the person confirms in their client; secured controls ask the person for the visualisation password. Use dry_run to check first. Returns the state before and after.',
      inputSchema: {
        target: z.union([z.string(), z.array(z.string()).min(1)]).describe('"Name [Room]", a name or an id; or a list of them.'),
        action: z.string().describe('An action name from describe.'),
        value: z.union([z.number(), z.string(), z.boolean()]).optional().describe('The value for an action with one parameter (e.g. 40 for setPosition).'),
        params: z.record(z.string(), z.union([z.number(), z.string(), z.boolean()])).optional().describe('Named parameters for an action with several.'),
        dry_run: z.boolean().optional().describe('Only check and say what would happen.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    ({ target, action, value, params, dry_run }, call) =>
      guarded(context, async (home) => {
        const targets = Array.isArray(target) ? target : [target];
        const steps: Step[] = [];
        const problems: string[] = [];
        for (const t of targets) {
          const r = home.resolver.resolve(t);
          const control = 'found' in r ? r.found : undefined;
          if (!control) {
            problems.push(unresolved(t, r));
            continue;
          }
          const spec = findAction(control.type, action);
          if (!spec) {
            const actions = actionsOf(control.type);
            problems.push(
              actions.length
                ? `${reference(control)} (${control.type}) has no action "${action}". Its actions:\n${actions.map((a) => `  ${describeAction(a)}`).join('\n')}`
                : `${reference(control)} (${control.type}) is read-only.`,
            );
            continue;
          }
          try {
            const command = buildCommand(spec, { ...(value !== undefined ? { value } : {}), ...(params ? { params } : {}) });
            const shown = value !== undefined ? ` ${String(value)}` : params ? ` ${JSON.stringify(params)}` : '';
            steps.push({ control, command, label: `${spec.name}${shown}` });
          } catch (error) {
            if (!(error instanceof ActionArgumentError)) throw error;
            problems.push(`${reference(control)}: ${error.message}. ${describeAction(spec)}`);
          }
        }
        if (problems.length) return text(`Nothing was done.\n${problems.join('\n')}`, true);
        return operate(context, context.confirmer(call), home, 'control', steps, dry_run ?? false);
      }),
  );

  server.registerTool(
    'set_light_mood',
    {
      title: 'Set a light mood',
      description: 'Switches a room\'s lighting controller to a mood (scene) by its name, e.g. "Avond", "Off", "Gemütlich". Give the room or the lighting controller.',
      inputSchema: {
        target: z.string().describe('A room name or a lighting controller.'),
        mood: z.string().describe('The mood name; "off" switches all lights of the controller off.'),
        dry_run: z.boolean().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    ({ target, mood, dry_run }, call) =>
      guarded(context, async (home) => {
        const controller = lightingController(home, target);
        if ('error' in controller) return text(controller.error, true);
        const c = controller.control;
        const moods = moodsOf(c);
        const wanted = normalize(mood);
        const offWords = ['off', 'uit', 'aus', 'all off', 'alles uit', 'alles aus'];
        let id: number | undefined;
        let name = mood;
        if (offWords.includes(wanted)) {
          const off = moods.find((m) => m.id === 778) ?? moods.find((m) => offWords.includes(normalize(m.name)));
          id = off?.id ?? 778;
          name = off?.name ?? 'Off';
        } else {
          const ranked = moods
            .map((m) => ({ m, score: normalize(m.name) === wanted ? 2 : phraseScore(words(mood), words(m.name)) }))
            .filter((x) => x.score > 0)
            .sort((a, b) => b.score - a.score);
          if (!ranked.length) return text(`${reference(c)} has no mood "${mood}". Moods: ${moods.map((m) => m.name).join(', ') || 'none known yet'}.`, true);
          id = ranked[0]!.m.id;
          name = ranked[0]!.m.name;
        }
        return operate(context, context.confirmer(call), home, 'set_light_mood', [{ control: c, command: `changeTo/${id}`, label: `mood ${name}` }], dry_run ?? false);
      }),
  );
}

/** Runs a tool body with the home connected; a connection problem becomes a plain error result. */
async function guarded(context: ToolContext, body: (home: LoxoneHome) => Promise<ToolResult>): Promise<ToolResult> {
  let home: LoxoneHome;
  try {
    home = await context.home();
  } catch (error) {
    return text(`The Miniserver cannot be reached right now: ${(error as Error).message}`, true);
  }
  try {
    return await body(home);
  } catch (error) {
    return text(`Error: ${(error as Error).message}`, true);
  }
}

function withControl(home: LoxoneHome, target: string, body: (control: Control) => ToolResult): ToolResult {
  const r = home.resolver.resolve(target);
  if ('found' in r) return body(r.found);
  return text(unresolved(target, r), true);
}

function unresolved(target: string, r: Resolution): string {
  if ('ambiguous' in r) return `"${target}" matches several controls; name one exactly:\n${listMatches(r.ambiguous)}`;
  if ('missing' in r) {
    return r.suggestions.length ? `No control "${target}". Did you mean:\n${listMatches(r.suggestions)}` : `No control "${target}". Use find to look.`;
  }
  return '';
}

function roomList(home: LoxoneHome): string {
  return [...home.structure.rooms.values()]
    .filter((r) => r.controls.length > 0)
    .map((r) => r.name)
    .join(', ');
}

function lightingController(home: LoxoneHome, target: string): { control: Control } | { error: string } {
  const room = home.resolver.room(target);
  if (room) {
    const controllers = [...home.structure.controls.values()].filter((c) => c.type === 'LightControllerV2' && normalize(roomName(c) ?? '') === room);
    if (controllers.length === 1) return { control: controllers[0]! };
    if (controllers.length > 1) return { error: `${target} has several lighting controllers: ${controllers.map(reference).join('; ')}. Name one.` };
  }
  const r = home.resolver.resolve(target);
  if ('found' in r) {
    if (r.found.type === 'LightControllerV2') return { control: r.found };
    if (r.found.parent?.type === 'LightControllerV2') return { control: r.found.parent };
    return { error: `${reference(r.found)} is a ${r.found.type}, not a lighting controller.` };
  }
  return { error: unresolved(target, r) };
}

/** A dimmer named after something else than a light ("VentiLine ventilatie"). */
function namedOther(c: Control): boolean {
  const name = words(c.name);
  const says = (kindId: string) => kindOf(kindId)?.words.some((w) => name.includes(w)) ?? false;
  return !says('light') && ['climate', 'audio', 'energy', 'blind', 'gate', 'window'].some(says);
}

/** The overview: per room what stands out; with a room, everything in it. */
function overview(context: ToolContext, home: LoxoneHome, room: string | undefined): ToolResult {
  const info = home.info;
  const head = `Miniserver ${info.name ? `"${info.name}"` : ''}${info.firmware ? ` (firmware ${info.firmware})` : ''}. ${
    home.connectedAt ? `Live; values known since ${home.connectedAt.toISOString()}.` : 'Connecting; values may be incomplete.'
  } You are signed in as Loxone user "${context.principal.user}"${context.principal.scopes.has(SCOPE_CONTROL) && context.policy().control ? ' and may operate devices within the server\'s rules' : ' (read only)'}.`;

  const controls = [...home.structure.controls.values()];
  if (room) {
    const r = home.resolver.room(room);
    if (!r) return text(`No room "${room}". Rooms: ${roomList(home)}.`, true);
    const inRoom = controls.filter((c) => !c.parent && normalize(roomName(c) ?? '') === r);
    const lines = inRoom.map((c) => `- ${reference(c)} (${c.type}): ${summary(c)}`);
    return text(`${head}\n\n${lines.join('\n') || 'Nothing in this room.'}`);
  }

  const attention: string[] = [];
  const byRoom = new Map<string, string[]>();
  const add = (c: Control, line: string) => {
    const name = roomName(c) ?? 'No room';
    const list = byRoom.get(name) ?? [];
    list.push(line);
    byRoom.set(name, list);
  };
  for (const c of controls) {
    if (c.parent && c.parent.type !== 'LightControllerV2') continue;
    const s = summary(c);
    switch (c.type) {
      case 'Alarm':
      case 'CentralAlarm':
      case 'SmokeAlarm':
        if (s.startsWith('ALARM')) attention.push(`${reference(c)}: ${s}`);
        else if (c.type !== 'SmokeAlarm') add(c, `alarm ${c.name}: ${s}`);
        break;
      case 'IRoomControllerV2':
        add(c, `climate: ${s}`);
        break;
      case 'LightControllerV2': {
        const moods = activeMoodNames(c);
        if (moods && moods.length && !moods.every((m) => /^(off|uit|aus)$/i.test(m))) add(c, `lights ${c.name}: ${moods.join(' + ')}`);
        break;
      }
      case 'Dimmer':
      case 'EIBDimmer':
      case 'ColorPickerV2':
        if (c.parent) break; // a controller's light: the controller's mood says it
        if (/^on/.test(s) || (c.type === 'ColorPickerV2' && !/,0\)$/.test(s))) add(c, `${namedOther(c) ? 'on' : 'light on'}: ${c.name} (${s})`);
        break;
      case 'Switch':
      case 'TimedSwitch':
        if (c.parent) break;
        if (s.startsWith('on') && looksLike(c, 'light')) add(c, `light on: ${c.name}`);
        break;
      case 'Jalousie':
        if (!s.startsWith('open')) add(c, `blind ${c.name}: ${s}`);
        break;
      case 'Gate':
      case 'Window':
        if (!s.startsWith('closed')) attention.push(`${reference(c)}: ${s}`);
        break;
      case 'WindowMonitor':
        add(c, `windows: ${s}`);
        break;
      case 'PresenceDetector':
        if (s === 'on') add(c, `presence: ${c.name}`);
        break;
      default:
        break;
    }
  }
  const sections = [...byRoom.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([name, lines]) => `## ${name}\n${lines.map((l) => `- ${l}`).join('\n')}`);
  const quiet = [...home.structure.rooms.values()].filter((r) => r.controls.length > 0 && !byRoom.has(r.name)).map((r) => r.name);
  return text(
    [
      head,
      attention.length ? `Attention:\n${attention.map((a) => `- ${a}`).join('\n')}` : '',
      ...sections,
      quiet.length ? `Nothing notable in: ${quiet.join(', ')}.` : '',
      'Use find or home_overview with a room for details.',
    ]
      .filter(Boolean)
      .join('\n\n'),
  );
}

