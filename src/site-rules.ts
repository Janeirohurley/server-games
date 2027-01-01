/**
 * What the administrators closed on the site: a game (`game:ludo`), one way of
 * playing it (`variant:ludo:classic`), or the
 * chat, the sound or the picture, everywhere (`chat`) or in one game
 * (`chat:ludo`). The site sends the whole list with each check (paid/check.ts);
 * while it does not answer, the last list stays.
 */
export const TALK = ["chat", "voice", "video"] as const;
export type Talk = (typeof TALK)[number];

let closed = new Set<string>();
const tables = new Set<() => void>();

export const isClosed = (rule: string) => closed.has(rule);

export const closedGames = () =>
  [...closed].flatMap((rule) => (rule.startsWith("game:") ? [rule.slice(5)] : []));

export const closedVariants = () => [...closed].filter((rule) => rule.startsWith("variant:"));

export function setClosedRules(rules: string[]) {
  closed = new Set(rules);
  for (const update of [...tables]) update();
}

/** A table is told of every new list; the answer ends that. */
export function onRules(update: () => void): () => void {
  tables.add(update);
  return () => tables.delete(update);
}

/** The known names of a list, in one order: anything else is dropped. */
export const talkList = (value: unknown): Talk[] =>
  Array.isArray(value) ? TALK.filter((name) => value.includes(name)) : [];
