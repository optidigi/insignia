import { MAX_GROUP_NAME } from '@insignia/contracts';

/** What the address of `/groups` can ask about a group. Without one of these, ticked stores are added to a group. */
export const GROUP_ACTIONS = ['rename', 'delete', 'out', 'added'] as const;
export type GroupAction = (typeof GROUP_ACTIONS)[number];
/** Null when nothing is left of it, or when it is too long. */
export function readGroupName(value: string | null): string | null {
  const name = (value ?? '').replace(/[\s\p{C}]+/gu, ' ').trim();
  return name && [...name].length <= MAX_GROUP_NAME ? name : null;
}

/** Groups aren't in the log, so the address says what was saved: `made:<id>`. */
const told = {
  made: (name: string) => `“${name}” is a group now`,
  added: (name: string) => `Added to “${name}”`,
  out: (name: string) => `Taken out of “${name}”`,
  renamed: (name: string) => `The group is called “${name}” now`,
  deleted: () => 'The group is deleted',
};
export const groupSaved = (what: keyof typeof told, id: string) => `${what}:${id}`;
export function groupText(saved: string, groups: readonly { id: string; name: string }[]) {
  const [what = '', id = ''] = saved.split(':');
  if (!Object.hasOwn(told, what)) return null;
  const group = groups.find((one) => one.id === id);
  if (what !== 'deleted' && !group) return null;
  return {
    says: told[what as keyof typeof told](group?.name ?? ''),
    show: what === 'made' || what === 'added' ? id : null,
  };
}
