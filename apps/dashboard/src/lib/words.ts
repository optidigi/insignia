import { plansWith } from '@insignia/application';
import { COPY_REPORT, COPY_REPORT_SHORT, explainError, STORE_STOP_WORDS } from '@insignia/observability/error-words';
import type { MarkedChange } from '../data/marks.ts';
import type {
  ChangeContext,
  FeatureId,
  FeatureStore,
  FoundStore,
  KnownPlan,
  LoggedChange,
  OtherChange,
  Plan,
  Problem,
  ProblemKind,
  SetupStep,
  StoreDetail,
  StoreFeature,
  StoreProduct,
} from '../data/types.ts';
import { count, formatDay, formatMoment, shortDomain } from './format.ts';
import { toldTo } from './messages.ts';
import { isPressing } from './problems.ts';

export const featureNames: Record<FeatureId, { name: string; explains: string }> = {
  'm5.logo-later': {
    name: 'Artwork after the order',
    explains: 'Shoppers order first and send artwork later.',
  },
  'm5.copy-setup': { name: 'Copy a setup', explains: 'Copy one product’s setup to other products.' },
  'm5.production-tools': {
    name: 'Many orders at once',
    explains: 'Download print sheets and artwork for several orders at once.',
  },
};
export const planNames: Record<Plan, string> = { none: 'No plan', free: 'Free', standard: 'Standard', pro: 'Pro' };
/** The log can also name what isn't there anymore, or not yet. */
const known = <Value>(names: Record<string, Value>, name: unknown): Value | undefined =>
  typeof name === 'string' && Object.hasOwn(names, name) ? names[name] : undefined;
/** The plans that have a feature, such as "Standard and Pro". */
export const planList = (feature: FeatureId) =>
  plansWith(feature)
    .map((plan) => planNames[plan])
    .join(' and ');
/** Who has a feature, in a few words. */
export function whoText(feature: FeatureId, audience: unknown): string {
  const plans = planList(feature);
  if (typeof audience === 'number') return `${plans} and ${audience}% of other stores`;
  return (
    known({ plan: plans, test_stores: `${plans} and test stores`, everyone: 'Every store' }, audience) ??
    `Unknown setting (${JSON.stringify(audience)})`
  );
}
/** The same, also while it is paused. */
export const nowText = (feature: FeatureId, { audience, paused }: { audience: unknown; paused: boolean }) =>
  paused ? `Paused. Only ${planList(feature)} has it` : whoText(feature, audience);
const featureName = (feature: string) => known(featureNames, feature)?.name ?? feature;
export const setupNames: Record<SetupStep, string> = {
  product: 'Product live',
  theme: 'Theme connected',
  test: 'First order (or test order)',
  'order-card': 'Card on the order page',
};
export const productStates: Record<StoreProduct['state'], string> = {
  live: 'Live',
  draft: 'Not published',
  publishing: 'Publishing now',
  stopped: 'Publishing stopped',
  off: 'Taken offline',
  deleted: 'Deleted in Shopify',
};

/** A plan that others pay for. */
export const isGift = ({ plan, paid }: KnownPlan) => paid === false && (plan === 'standard' || plan === 'pro');
export function planText(plan: KnownPlan | null): { name: string; note: string } {
  return plan
    ? {
        name: `${planNames[plan.plan]}${isGift(plan) ? ', free of charge' : ''}`,
        note: `seen on ${formatDay(plan.at)}`,
      }
    : { name: 'Unknown', note: 'not seen yet' };
}

/** Why a store has a feature, in a list of stores. */
export function whyText({ why, given, plan, start }: Pick<FeatureStore, 'why' | 'given' | 'plan' | 'start'>): string {
  if (why === 'plan') return `On ${planText(plan).name}${given ? ', also given by us' : ''}`;
  if (why === 'share') return 'In the chosen percentage';
  if (why === 'everyone') return 'Every store has it';
  if (why === 'test_stores') return 'Test store';
  return start?.group ? `Given: ${start.group}` : 'Given by us';
}

export function featureReason({ why, on, paused, exception }: StoreFeature, plan: KnownPlan | null): string {
  if (plan?.plan === 'none') return 'no active plan';
  if (why === 'given' || why === 'taken')
    return `${on ? 'given by us' : 'turned off by us'}${exception?.until ? ` until ${formatDay(exception.until)}` : ''}`;
  if (why === 'test_stores') return 'test store';
  if (why === 'everyone') return 'every store has it';
  if (why === 'share') return 'in the chosen percentage';
  if (why === 'paused') return 'paused by us';
  if (why === 'plan-unknown') return `${exception && !exception.ended ? 'given by us, ' : ''}plan unknown`;
  return `${on ? 'part of' : 'not in'} ${plan ? planNames[plan.plan] : 'the plan'}${!on && paused ? ', paused by us' : ''}`;
}
export const limitText = (limit: number | null | undefined) =>
  limit === undefined ? 'Unknown' : limit === null ? 'No limit' : count(limit, 'product');

/** After "On", "Ended" or a limit. */
export const exceptionEnd = ({ until, ended }: { until: string | null; ended: boolean }) =>
  until ? `${ended ? ' on' : ' until'} ${formatDay(until)}` : ', no end date';

/** What a problem is about, in one word. */
export type Area = 'Order' | 'Publishing' | 'Connection' | 'Shopify' | 'Email' | 'Message' | 'Files' | 'Deletion';
type ProblemWords = {
  /** `n` is the number of these problems at one store. */
  title: (subject: string | null, n: number) => string;
  area: Area;
  /** The next step, short enough for a list. */
  next: string;
  /** The title leaves the subject out, because it can be long. */
  subjectBeside?: true;
  what: string;
  /** What to do while it needs us. */
  todo: string;
  action: 'handled' | 'retry' | null;
};
const orders = (subject: string | null, n: number, one: string, many: string) =>
  n > 1 ? `${n} ${many}` : `${subject ? `Order ${subject}` : 'An order'} ${one}`;
const stop = (status: keyof typeof STORE_STOP_WORDS): ProblemWords => {
  const { title, what, todo, next = 'Nothing to do' } = STORE_STOP_WORDS[status];
  return { title: () => title, area: 'Shopify', next, what, todo, action: null };
};
export const problemWords: Record<ProblemKind, ProblemWords> = {
  'order-unmatched': {
    area: 'Order',
    next: 'Ask the store to check the order',
    title: (subject, n) => orders(subject, n, 'has no design', 'orders have no design'),
    what: 'The design can’t be found in Insignia.',
    todo: 'Ask the store to check the order in Shopify before making it.',
    action: 'handled',
  },
  'order-changed': {
    area: 'Order',
    next: 'Ask the store to check the order',
    title: (subject, n) => orders(subject, n, 'was changed in Shopify', 'orders were changed in Shopify'),
    what: 'Order and design no longer match.',
    todo: 'Ask the store to check the order before making it.',
    action: 'handled',
  },
  'order-unread': {
    area: 'Order',
    next: '',
    subjectBeside: true,
    title: (_, n) => (n > 1 ? `${n} orders couldn’t be read` : 'An order couldn’t be read'),
    what: 'The order is missing in Insignia. Tried for 7 days.',
    todo: `Try again. If it fails again: ${COPY_REPORT}`,
    action: 'retry',
  },
  'publish-stopped': {
    area: 'Publishing',
    next: 'Ask the store to open the product in Insignia',
    subjectBeside: true,
    title: (_, n) => (n > 1 ? `Publishing stopped for ${n} products` : 'Publishing stopped'),
    what: 'The change isn’t live yet.',
    todo: 'Ask the store to open the product in Insignia.',
    action: null,
  },
  'publish-conflict': {
    area: 'Publishing',
    next: 'Ask the store to open the product in Insignia',
    subjectBeside: true,
    title: (_, n) => (n > 1 ? `Publishing failed for ${n} products` : 'Publishing failed'),
    what: 'The product was changed outside Insignia.',
    todo: `Ask the store to open the product in Insignia. If that doesn’t help: ${COPY_REPORT}`,
    action: null,
  },
  'connection-lost': {
    area: 'Connection',
    next: 'Ask the store to open Insignia once',
    title: () => 'Connection with a store lost',
    what: 'Insignia can’t read orders or change products at this store.',
    todo: 'Ask the store to open Insignia once. That repairs it.',
    action: null,
  },
  'shopify-unreachable': {
    area: 'Shopify',
    next: 'Check shopifystatus.com',
    title: () => 'Shopify can’t be reached',
    what: 'New orders come in later. None get lost.',
    todo: `Check shopifystatus.com. If Shopify works: ${COPY_REPORT}`,
    action: null,
  },
  'store-frozen': stop(402),
  'store-locked': stop(423),
  'store-blocked': stop(403),
  'store-closed': stop(404),
  'email-uncertain': {
    area: 'Email',
    next: 'Ask the store to send the upload link',
    title: (subject, n) =>
      n > 1
        ? `${n} artwork emails may not have arrived`
        : `Artwork email ${subject ? `for ${subject} ` : ''}may not have arrived`,
    what: 'Not sent again, so the customer doesn’t get it twice.',
    todo: 'Ask the store to send the customer the upload link from the order.',
    action: 'handled',
  },
  'message-failed': {
    area: 'Message',
    next: COPY_REPORT_SHORT,
    title: (_, n) =>
      n > 1 ? `${n} messages from Shopify weren’t processed` : 'A message from Shopify wasn’t processed',
    what: 'It isn’t about an order.',
    todo: COPY_REPORT,
    action: null,
  },
  'file-cleanup': {
    area: 'Files',
    next: '',
    title: (subject) => `${subject ?? 'Files'} couldn’t be deleted`,
    what: 'Old artwork is still stored.',
    todo: 'Try again.',
    action: 'retry',
  },
  'erasure-held': {
    area: 'Deletion',
    next: COPY_REPORT_SHORT,
    title: () => 'Store data not deleted yet',
    what: 'Must be deleted within 30 days. Insignia’s own check stopped it.',
    todo: COPY_REPORT,
    action: null,
  },
};
type Told = Pick<LoggedChange, 'at' | 'store' | 'change' | 'was' | 'subject' | 'report'>;
/** What someone did, after their name. `whom`: the store, or how many of them, where the text says that. */
export function changeText(
  { at, store, change, was, subject, report }: Told,
  whom = store ? shortDomain(store.domain) : 'a store',
): string {
  switch (change.action) {
    case 'feature': {
      const name = `“${featureName(change.feature)}”`;
      const given = was?.on === true;
      if (change.to === 'default' && given) return `took back ${name} from ${whom}`;
      if (change.to === 'on') {
        const isLasting = given && !(was.until && Date.parse(was.until) <= Date.parse(at));
        if (isLasting)
          return change.until
            ? `changed the end date of ${name} for ${whom} to ${formatDay(change.until)}`
            : `removed the end date of ${name} for ${whom}`;
        return `gave ${name} to ${whom}, ${change.until ? `until ${formatDay(change.until)}` : 'without an end date'}`;
      }
      if (change.to === 'default') return `reset ${name} to the plan`;
      return `turned ${change.to} ${name}${change.until ? ` until ${formatDay(change.until)}` : ''}`;
    }
    case 'products':
      if (change.to === 'default') return 'reset the number of products to the plan';
      return `${change.to === 'unlimited' ? 'removed the product limit' : `set the limit to ${count(change.to, 'product')}`}${
        change.until ? ` until ${formatDay(change.until)}` : ''
      }`;
    case 'test-store':
      return change.to === 'on' ? 'marked it as a test store' : 'unmarked it as a test store';
    case 'statistics':
      return change.erase ? 'turned off statistics and deleted the old ones' : 'turned off statistics';
    case 'audience':
      return `set “${featureName(change.feature)}” to: ${whoText(change.feature, change.to)}`;
    case 'pause':
      return `${change.to === 'on' ? 'paused' : 'resumed'} “${featureName(change.feature)}”`;
    case 'retry':
      return `tried again${subject ? `: ${subject}` : ''}`;
    case 'handled':
      return `marked${subject ? ` ${subject}` : ' an order'} as handled`;
    case 'asked': {
      if (report) {
        const about = `the report${subject ? ` about ${subject}` : ''}`;
        return `marked ${about} as ${change.to === 'sent' ? 'sent' : 'not sent'}`;
      }
      const message = `the message to the store${subject ? ` about ${subject}` : ''}`;
      return `marked ${message} as ${change.to === 'sent' ? 'sent' : 'not sent'}`;
    }
  }
}

/** A change on a chart, in a few words. `own`: the chart is about one store. */
export function markText(change: MarkedChange, own = false): string {
  const name = featureName(change.feature);
  if (change.what === 'audience') {
    const to = typeof change.to === 'number' ? `${change.to}% of stores` : AUDIENCE_MARKS[change.to];
    return `${name}: ${to}`;
  }
  if (!('stores' in change)) return `${name}: ${change.what}`;
  const { stores, group } = change;
  const [first] = stores;
  const who = own
    ? 'this store'
    : (group ?? (first && stores.length === 1 ? shortDomain(first.domain) : count(stores.length, 'store')));
  const did = { given: '', off: 'off for ', ended: 'taken back from ', free: 'no longer off for ' }[change.what];
  return `${name}: ${did}${who}`;
}
const AUDIENCE_MARKS = { plan: 'only by plan', test_stores: 'test stores', everyone: 'all stores' };

export type Explained = { title: string; now: string; after: string; happens: string[]; button: string };
/** Beside the field for the last day of what a store got from us. */
export const LAST_DAY = 'After that, the plan decides. The store gets no message.';

export const takingAway: Record<FeatureId, string[]> = {
  'm5.logo-later': [
    'Shoppers must send artwork before they order.',
    'Existing orders keep working.',
    'Products with this option stay live. To publish them again, the store must turn it off.',
  ],
  'm5.copy-setup': ['The copy button stops working.', 'Existing copies stay.'],
  'm5.production-tools': ['Downloads per order still work.'],
};
/** The pages that a store sees know only the plan as a reason. */
const PRO_WORDS = 'This store pays for Pro, but will read “part of Insignia Pro”. Tell the store yourself.';
const onOff = (on: boolean | null) => (on === null ? 'Unknown' : on ? 'On' : 'Off');

/** Whether it is a test store, and who says so. */
export const testStoreText = ({ markedTest, developmentStore }: Pick<StoreDetail, 'markedTest' | 'developmentStore'>) =>
  [developmentStore && 'Development store at Shopify', markedTest && 'Marked by us'].filter(Boolean).join('. ') || 'No';

/** When a report that is passed on at that moment needs us again. No problem: it is an error from PostHog. */
export function reportReturns(problem: Pick<Problem, 'dueAt'> | null, at: Date): string {
  if (!problem) return 'Comes back if it still happens after 7 days.';
  if (!problem.dueAt) return 'Goes away when solved.';
  return isPressing(problem, at) ? 'Comes back after 7 days if not solved.' : 'Comes back 7 days before the deadline.';
}

function explainReport(to: 'sent' | 'again', { problem, error }: ChangeContext, now: Date): Explained {
  const words = error && explainError(error.title, error.detail);
  const about = words ? words.title : problem ? problemTitle(problem) : '';
  if (to === 'again')
    return {
      title: 'Report not sent',
      now: about,
      after: 'Needs you',
      happens: [],
      button: 'Put back in To do',
    };
  return {
    title: 'I’ve sent the report',
    now: about,
    after: 'Report sent',
    happens: ['Insignia doesn’t send it for you.', reportReturns(problem, now)],
    button: 'I’ve sent it',
  };
}

/** What the confirmation says. `context` comes from the same read as the version that is saved over. */
export function explainChange(change: OtherChange, context: ChangeContext, now: Date): Explained {
  const store = context.store ? shortDomain(context.store.domain) : '';
  // A store that left has no features and counts nothing new. Erasing its data also deletes our mark.
  const left = Boolean(context.store?.uninstalledAt);
  const storeKind = (markedTest = context.store?.markedTest) =>
    markedTest
      ? 'Test store'
      : context.store?.developmentStore
        ? 'Test store (development store at Shopify)'
        : 'Real store';
  switch (change.action) {
    case 'feature': {
      const { name } = featureNames[change.feature];
      const current = context.store?.features.find(({ feature }) => feature === change.feature);
      const now = current ? `${onOff(current.on)}, ${featureReason(current, context.store?.plan ?? null)}` : 'Unknown';
      if (change.to === 'default')
        return {
          title: `Reset “${name}” to the plan`,
          now,
          after: 'Same as other stores: by plan and Features settings',
          happens: ['The store may get or lose it, within a minute.'],
          button: 'Reset to plan',
        };
      return {
        title: `Turn off “${name}”`,
        now,
        after: `Off, only for ${store}`,
        happens: [
          'Takes up to a minute.',
          ...takingAway[change.feature],
          ...(context.store?.plan?.plan === 'pro' && planList(change.feature).includes('Pro') ? [PRO_WORDS] : []),
          'Plan and price stay the same.',
        ],
        button: 'Turn off',
      };
    }
    case 'products': {
      const after =
        change.to === 'default' ? 'As in the plan' : limitText(change.to === 'unlimited' ? null : change.to);
      return {
        title: change.to === 'default' ? 'Reset the number of products to the plan' : 'Change the number of products',
        now: `${limitText(context.store?.productLimit.limit)}, ${count(context.store?.liveProducts ?? 0, 'product')} live`,
        after,
        happens: [
          'Takes up to a minute.',
          'Above this number, shoppers can customize only the products the store chooses. Until it chooses: the best sellers.',
          'Existing orders keep working.',
        ],
        button: 'Change',
      };
    }
    case 'test-store':
      return change.to === 'on'
        ? {
            title: 'Mark as a test store',
            now: storeKind(),
            after: storeKind(true),
            happens: [
              ...(context.store?.test ? [] : ['Moves from Live to Test.']),
              ...(left
                ? ['If it installs Insignia again before its data is deleted, it gets the features for test stores.']
                : [
                    'Gets the features for test stores.',
                    'Counts as a test in the statistics.',
                    'The store and shoppers notice nothing.',
                  ]),
            ],
            button: 'Mark as a test store',
          }
        : {
            title: 'Unmark as a test store',
            now: storeKind(),
            after: storeKind(false),
            happens: [
              ...(left ? [] : ['Loses the features for test stores.']),
              ...(context.store?.developmentStore
                ? ['Stays in Test.']
                : context.store?.test
                  ? ['Moves from Test to Live.', ...(left ? [] : ['Counts in the statistics from now on.'])]
                  : []),
            ],
            button: 'Unmark',
          };
    case 'statistics':
      return {
        title: 'Turn off statistics',
        now: context.store?.statistics ? 'On' : 'Off',
        after: 'Off',
        happens: ['Nothing more is measured at this store.', 'Only the store can turn it on again. Tell them.'],
        button: 'Turn off',
      };
    case 'retry':
      return {
        title: 'Try again',
        now: context.problem ? problemTitle(context.problem) : '',
        after:
          context.problem?.kind === 'order-unread'
            ? 'Insignia tries again for 7 days'
            : 'Insignia tries again within a few minutes',
        happens: ['Comes back here if it fails.'],
        button: 'Try again',
      };
    case 'handled':
      return {
        title: 'Mark as handled',
        now: context.problem ? problemTitle(context.problem) : '',
        after: 'Off the list',
        happens: [
          'Only after the store has checked it.',
          'The store and its customer notice nothing.',
          ...(context.problem?.kind === 'email-uncertain' ? [] : ['The store still sees “Needs review”.']),
        ],
        button: 'Mark as handled',
      };
    case 'asked':
      if (context.error || (context.problem && toldTo(context.problem.kind) === 'report'))
        return explainReport(change.to, context, now);
      return {
        title: change.to === 'sent' ? 'I’ve sent the message' : 'Put back in To do',
        now: context.problem ? problemTitle(context.problem) : '',
        after: change.to === 'sent' ? 'Waiting for the store' : 'Needs you',
        happens: change.to === 'sent' ? ['Insignia doesn’t send it for you.', 'Goes away when solved.'] : [],
        button: change.to === 'sent' ? 'I’ve sent it' : 'Put back in To do',
      };
  }
}
/** Shopify answered that the store itself is out of use. A blocked one may be about our access. */
export const isStoreStop = ({ kind }: Pick<Problem, 'kind'>) => kind.startsWith('store-') && kind !== 'store-blocked';
export const problemTitle = (problem: Problem) => problemWords[problem.kind].title(problem.subject, 1);
export const problemWait = (problem: Problem) =>
  problem.retriesUntil
    ? `Nothing. Insignia keeps trying until ${formatMoment(problem.retriesUntil)}.`
    : isStoreStop(problem)
      ? problemWords[problem.kind].todo
      : 'Nothing. Insignia tries again every 5 minutes.';

/** One word for how a store is doing. */
export function storeState({
  uninstalledAt,
  problems,
  waiting,
  liveProducts,
  lastOrderAt,
}: Omit<FoundStore, 'id' | 'domain'>): {
  kind: 'good' | 'bad' | 'wait' | 'none';
  name: string;
} {
  if (problems) return { kind: 'bad', name: problems > 1 ? `${problems} problems` : 'Needs you' };
  if (waiting) return { kind: 'wait', name: 'Waiting for the store' };
  if (uninstalledAt) return { kind: 'none', name: 'Removed' };
  if (!liveProducts) return { kind: 'wait', name: 'Not live' };
  return lastOrderAt ? { kind: 'good', name: 'Working' } : { kind: 'wait', name: 'No order yet' };
}
