import type Home from '@lucide/astro/icons/house';

/** A page in the menu. `to`: its address with the choice of this page. */
export type Screen = { href: string; to?: string | false; name: string; icon?: typeof Home; open?: number };
/** Pages under one name, which folds. */
export type ScreenGroup = { name: string; icon: typeof Home; parts: Screen[] };
