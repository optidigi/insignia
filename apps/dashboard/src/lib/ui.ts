/** The looks of a button, also for a link that looks like one. After shadcn/ui's button. */
const BASE =
  'inline-flex shrink-0 items-center justify-center gap-1.5 rounded-md font-medium whitespace-nowrap transition-colors select-none disabled:pointer-events-none disabled:opacity-60 [&_svg]:size-4 [&_svg]:shrink-0';
const LOOKS = {
  primary: 'bg-primary text-primary-foreground hover:bg-primary/85',
  outline: 'border border-input bg-background hover:bg-muted dark:bg-transparent dark:hover:bg-muted',
  ghost: 'hover:bg-muted',
} as const;
const SIZES = {
  md: 'h-9 px-3.5 text-sm max-lg:h-11',
  sm: 'h-8 px-2.5 text-[0.8125rem] max-lg:h-11 max-lg:px-3.5 max-lg:text-sm',
  icon: 'size-9 max-lg:size-11',
} as const;

export const button = (look: keyof typeof LOOKS = 'outline', size: keyof typeof SIZES = 'sm') =>
  `${BASE} ${LOOKS[look]} ${SIZES[size]}`;
