import type { Control } from 'loxone-ts-client';
import type { LoxoneHome } from '../home/LoxoneHome';
import { reference, summary } from '../model/present';
import { judge } from '../safety/policy';
import { SCOPE_CONTROL, type Confirmer, type ToolContext } from './context';

/** One control and the command it is to get. */
export interface Step {
  control: Control;
  command: string;
  /** What the step does, in words (`setPosition 40`), for the person and the audit log. */
  label: string;
}

/** The result as MCP tool content. */
export interface ToolResult {
  [key: string]: unknown;
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

export const text = (body: string, isError = false): ToolResult => ({ content: [{ type: 'text', text: body }], ...(isError ? { isError } : {}) });

/** More controls than this in one call need the person's confirmation, whatever they are. */
const BULK_CONFIRM = 5;
/** How long to wait for the Miniserver to show a change after a command. */
const CHANGE_WAIT_MS = 3_000;

/**
 * Carries out steps with every safeguard: the policy judges each one (all or nothing), the person
 * confirms risky or bulk steps in their client, a secured control gets its visualisation password
 * from the person, and each result shows the state before and after, as the Miniserver reports it.
 * `dryRun` stops after judging and says what would happen.
 */
export async function operate(
  context: ToolContext,
  confirmer: Confirmer,
  home: LoxoneHome,
  tool: string,
  steps: Step[],
  dryRun: boolean,
): Promise<ToolResult> {
  const policy = context.policy();
  const canControl = context.principal.scopes.has(SCOPE_CONTROL);
  if (steps.length > policy.maxTargets) {
    return text(`Too many controls in one call (${steps.length}; at most ${policy.maxTargets}). Use a central control or split the request.`, true);
  }

  const verdicts = steps.map((step) => ({ step, verdict: judge(policy, step.control, step.command, canControl) }));
  const refused = verdicts.filter((v) => !v.verdict.allowed);
  if (refused.length) {
    for (const { step, verdict } of refused) {
      context.audit({ tool, target: reference(step.control), action: step.label, command: step.command, outcome: 'refused', detail: 'reason' in verdict ? verdict.reason : '' });
    }
    const lines = refused.map(({ step, verdict }) => `- ${reference(step.control)}: ${'reason' in verdict ? verdict.reason : ''}`);
    return text(`Nothing was done. Not allowed:\n${lines.join('\n')}`, true);
  }

  const needsConfirm = verdicts.some((v) => v.verdict.allowed && v.verdict.confirm) || steps.length > BULK_CONFIRM;
  const secured = steps.filter((s) => s.control.isSecured);

  if (dryRun) {
    const lines = verdicts.map(
      ({ step, verdict }) =>
        `- ${reference(step.control)}: ${step.label} (command ${step.command}; now ${summary(step.control)}; risk ${verdict.risk}${step.control.isSecured ? '; secured' : ''})`,
    );
    for (const { step } of verdicts) context.audit({ tool, target: reference(step.control), action: step.label, command: step.command, outcome: 'dry-run' });
    const notes = [needsConfirm ? 'The person would be asked to confirm first.' : '', secured.length ? 'The person would be asked for the visualisation password.' : '']
      .filter(Boolean)
      .join(' ');
    return text(`Dry run, nothing was done. Would do:\n${lines.join('\n')}${notes ? `\n${notes}` : ''}`);
  }

  if (needsConfirm) {
    const what = steps.map((s) => `${s.label}: ${reference(s.control)}`).join('\n');
    const answer = confirmer.canConfirm() ? await confirmer.confirm(`The assistant wants to do this in your home:\n${what}\n\nAllow it?`) : 'unavailable';
    if (answer === 'declined') {
      for (const s of steps) context.audit({ tool, target: reference(s.control), action: s.label, command: s.command, outcome: 'declined' });
      return text('The person declined. Nothing was done. Do not try again unless they ask.');
    }
    if (answer === 'unavailable' && policy.withoutConfirmation !== 'client-approval') {
      for (const s of steps) context.audit({ tool, target: reference(s.control), action: s.label, command: s.command, outcome: 'refused', detail: 'client cannot ask for confirmation' });
      return text(
        'Nothing was done: this needs the person to confirm it, and this client cannot ask them (no MCP elicitation). They can do it in the Loxone app.',
        true,
      );
    }
  }

  let visuPassword: string | undefined;
  if (secured.length) {
    visuPassword = await confirmer.visuPassword(
      `${secured.map((s) => reference(s.control)).join(', ')} is secured. Enter the visualisation password to allow: ${secured.map((s) => s.label).join(', ')}.`,
      (password) => home.checkVisuPassword(password),
    );
    if (visuPassword === undefined) {
      for (const s of secured) context.audit({ tool, target: reference(s.control), action: s.label, command: s.command, outcome: 'declined', detail: 'no visualisation password' });
      return text('Nothing was done: the secured control needs the visualisation password, and it was not given (or this client cannot open the page to enter it).', true);
    }
  }

  const lines: string[] = [];
  let failed = false;
  for (const step of steps) {
    const before = summary(step.control);
    const change = home.waitForChange(step.control, CHANGE_WAIT_MS, () => summary(step.control) !== before);
    try {
      await home.send(step.control, step.command, step.control.isSecured ? visuPassword : undefined);
    } catch (error) {
      failed = true;
      const message = (error as Error).message;
      context.audit({ tool, target: reference(step.control), action: step.label, command: step.command, outcome: 'failed', detail: message, before });
      lines.push(`- ${reference(step.control)}: FAILED (${message})`);
      continue;
    }
    const changed = await change;
    const after = summary(step.control);
    context.audit({ tool, target: reference(step.control), action: step.label, command: step.command, outcome: 'done', before, after });
    lines.push(
      `- ${reference(step.control)}: ${step.label}. ${before} → ${after}${changed ? '' : ' (no change reported within 3 s: it may still be moving, or it was already so)'}`,
    );
  }
  return text(lines.join('\n'), failed);
}
