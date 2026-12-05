import type { Control } from 'loxone-ts-client';

/**
 * The room a control is in. A sub-control (a lighting controller's light) usually has no room of
 * its own and is in its parent's; a control without a room (Loxone's "Unassigned") has none.
 */
export function roomName(control: Control): string | undefined {
  if (control.raw.room) return control.room?.name;
  return control.parent ? roomName(control.parent) : undefined;
}

/** The category a control is in (its parent's for a sub-control without one). */
export function categoryName(control: Control): string | undefined {
  if (control.raw.cat) return control.category?.name;
  return control.parent ? categoryName(control.parent) : undefined;
}
