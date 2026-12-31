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
    explains: 'Shoppers can order first and send their artwork later.',
  },
  'm5.copy-setup': { name: 'Copy a setup', explains: 'Stores copy the setup of one product to other products.' },
  'm5.production-tools': {
    name: 'Many orders at once',
    explains: 'Stores download print sheets and artwork for several orders in one go.',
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
  const plans = `${planList(feature)} plan`.trim();
  if (typeof audience === 'number') return `${plans} and ${audience}% of other stores`;
  return (
    known({ plan: plans, test_stores: `${plans} and test stores`, everyone: 'Every store' }, audience) ??
    `something this dashboard doesn’t know (${JSON.stringify(audience)})`
  );
}
/** The same, also while it is paused. */
export const nowText = (feature: FeatureId, { audience, paused }: { audience: unknown; paused: boolean }) =>
  paused ? `Paused. Only the ${planList(feature)} plan has it` : whoText(feature, audience);
const featureName = (feature: string) => known(featureNames, feature)?.name ?? feature;
export const setupNames: Record<SetupStep, string> = {
  product: 'A product is live',
  theme: 'Theme connected',
  test: 'First order or test',
  'order-card': 'Card on the order page',
};
export const productStates: Record<StoreProduct['state'], string> = {
  live: 'Live',
  draft: 'Not published',
  publishing: 'Publishing now',
  stopped: 'Publishing stopped',
  off: 'Taken off',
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
    : { name: 'Not known', note: 'not seen yet' };
}

/** Why a store has a feature, in a list of stores. */
export function whyText({ why, given, plan, start }: Pick<FeatureStore, 'why' | 'given' | 'plan' | 'start'>): string {
  if (why === 'plan') return `On ${planText(plan).name}${given ? ', also given by us' : ''}`;
  if (why === 'share') return 'In the share';
  if (why === 'everyone') return 'Every store has it';
  if (why === 'test_stores') return 'Our test store';
  return start?.group ? `Given: ${start.group}` : 'Given by us';
}

export function featureReason({ why, on, exception }: StoreFeature, plan: KnownPlan | null): string {
  if (plan?.plan === 'none') return 'the store has no active plan';
  if (why === 'given' || why === 'taken')
    return `${on ? 'extra' : 'blocked'} for this store${exception?.until ? ` until ${formatDay(exception.until)}` : ''}`;
  if (why === 'test_stores') return 'because it is a test store';
  if (why === 'everyone') return 'on for every store';
  if (why === 'share') return 'in the share we chose';
  if (why === 'paused') return 'we paused it, and it comes back when we resume it';
  if (why === 'plan-unknown')
    return `${exception && !exception.ended ? 'extra for this store, but it ' : ''}depends on the plan, which we don’t know`;
  return `${on ? 'part of' : 'not in'} ${plan ? planNames[plan.plan] : 'the plan'}`;
}
export const limitText = (limit: number | null | undefined) =>
  limit === undefined ? 'Not known' : limit === null ? 'No limit' : count(limit, 'product');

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
  n > 1 ? `${n} ${many}` : `Order ${subject ?? 'without a known number'} ${one}`;
const stop = (status: keyof typeof STORE_STOP_WORDS): ProblemWords => {
  const { title, what, todo, next = 'Nothing to do' } = STORE_STOP_WORDS[status];
  return { title: () => title, area: 'Shopify', next, what, todo, action: null };
};
export const problemWords: Record<ProblemKind, ProblemWords> = {
  'order-unmatched': {
    area: 'Order',
    next: 'Ask them to check before they make anything',
    title: (subject, n) => orders(subject, n, 'has no design', 'orders have no design'),
    what: 'Insignia couldn’t match the order to what the shopper designed.',
    todo: 'Ask the store to look in Shopify before they make anything.',
    action: 'handled',
  },
  'order-changed': {
    area: 'Order',
    next: 'Ask them to check what to make',
    title: (subject, n) => orders(subject, n, 'was changed in Shopify', 'orders were changed in Shopify'),
    what: 'The store changed the order, and it no longer fits the design.',
    todo: 'Ask the store to check what they should make.',
    action: 'handled',
  },
  'order-unread': {
    area: 'Order',
    next: 'One press, we do the rest',
    subjectBeside: true,
    title: (_, n) => (n > 1 ? `${n} orders couldn’t be read` : 'An order couldn’t be read'),
    what: 'We tried for 7 days. The store doesn’t see this order in Insignia.',
    todo: `Try once more. If it comes back: ${COPY_REPORT}`,
    action: 'retry',
  },
  'publish-stopped': {
    area: 'Publishing',
    next: 'Ask them to finish it in Insignia',
    subjectBeside: true,
    title: (_, n) => (n > 1 ? `Publishing stopped for ${n} products` : 'Publishing stopped'),
    what: 'The change isn’t live yet.',
    todo: 'Ask the store to open the product in Insignia; the page there says how to finish it.',
    action: null,
  },
  'publish-conflict': {
    area: 'Publishing',
    next: 'Ask them to open the product in Insignia',
    subjectBeside: true,
    title: (_, n) => (n > 1 ? `Publishing failed for ${n} products` : 'Publishing failed'),
    what: 'Something else changed Insignia’s fields on this product.',
    todo: `Ask the store to open the product in Insignia; the page there says what to do. If that doesn’t help: ${COPY_REPORT}`,
    action: null,
  },
  'connection-lost': {
    area: 'Connection',
    next: 'Ask them to open Insignia once',
    title: () => 'Connection with a store lost',
    what: 'Insignia can’t read orders or change products there.',
    todo: 'Ask the store to open Insignia once. That repairs it.',
    action: null,
  },
  'shopify-unreachable': {
    area: 'Shopify',
    next: 'Look at shopifystatus.com',
    title: () => 'Shopify can’t be reached',
    what: 'New orders appear later in Insignia. None get lost.',
    todo: `Look at shopifystatus.com. If all is well there: ${COPY_REPORT}`,
    action: null,
  },
  'store-frozen': stop(402),
  'store-locked': stop(423),
  'store-blocked': stop(403),
  'store-closed': stop(404),
  'email-uncertain': {
    area: 'Email',
    next: 'Ask them to send the upload link',
    title: (subject, n) =>
      n > 1
        ? `${n} artwork emails may not have arrived`
        : `Artwork email ${subject ? `for ${subject} ` : ''}may not have arrived`,
    what: 'We don’t send it again, because the customer could get it twice.',
    todo: 'Ask the store to copy the upload link from the order and send it to their customer.',
    action: 'handled',
  },
  'message-failed': {
    area: 'Message',
    next: COPY_REPORT_SHORT,
    title: (_, n) =>
      n > 1 ? `${n} messages from Shopify weren’t processed` : 'A message from Shopify wasn’t processed',
    what: 'It isn’t about an order; those we find ourselves.',
    todo: COPY_REPORT,
    action: null,
  },
  'file-cleanup': {
    area: 'Files',
    next: 'One press, we do the rest',
    title: (subject) => `${subject ?? 'Files'} couldn’t be deleted`,
    what: 'Old artwork is still stored. The store and shoppers don’t notice.',
    todo: 'Try again.',
    action: 'retry',
  },
  'erasure-held': {
    area: 'Deletion',
    next: COPY_REPORT_SHORT,
    title: () => 'Store data not deleted yet',
    what: 'Shopify asked us to delete it within 30 days. Insignia stopped to be safe, because its own check didn’t pass.',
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
            : `took the end date off ${name} for ${whom}`;
        return `gave ${name} to ${whom}, ${change.until ? `until ${formatDay(change.until)}` : 'without an end date'}`;
      }
      if (change.to === 'default') return `let the plan decide about ${name} again`;
      return `turned ${change.to} ${name}${change.until ? ` until ${formatDay(change.until)}` : ''}`;
    }
    case 'products':
      if (change.to === 'default') return 'let the plan decide the number of products again';
      return `${change.to === 'unlimited' ? 'took off the product limit' : `set the limit to ${count(change.to, 'product')}`}${
        change.until ? ` until ${formatDay(change.until)}` : ''
      }`;
    case 'test-store':
      return change.to === 'on' ? 'marked it as a test store' : 'took off the test store mark';
    case 'statistics':
      return change.erase ? 'turned off statistics and had the old ones deleted' : 'turned off statistics';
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
        return change.to === 'sent' ? `passed on ${about}` : `took back that ${about} was passed on`;
      }
      const message = `the message to the store${subject ? ` about ${subject}` : ''}`;
      return change.to === 'sent' ? `marked ${message} as sent` : `took back that ${message} was sent`;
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
const AUDIENCE_MARKS = { plan: 'only the plan', test_stores: 'our test stores', everyone: 'all stores' };

export type Explained = { title: string; now: string; after: string; happens: string[]; button: string };
/** Beside the field for the last day of what a store got from us. */
export const LAST_DAY = 'After it the plan decides again. Insignia doesn’t warn the store.';

export const takingAway: Record<FeatureId, string[]> = {
  'm5.logo-later': [
    'New shoppers must send their artwork before they order.',
    'Orders that were already placed keep working.',
    'A product that allows orders without artwork stays live, but can’t be published again until the store turns that off.',
  ],
  'm5.copy-setup': ['The copy button stops working for the store.', 'Copies that were made stay.'],
  'm5.production-tools': ['The store can still download sheets and artwork per order.'],
};
const giving: Record<FeatureId, string[]> = {
  'm5.logo-later': ['The store can turn it on per product. Shoppers see it after the store publishes that product.'],
  'm5.copy-setup': ['The copy button works the next time the store opens Insignia.'],
  'm5.production-tools': ['The buttons on the order list work the next time the store opens Insignia.'],
};
/** The pages that a store sees know only the plan as a reason. */
const PRO_WORDS =
  'The store pays for Pro, but Insignia tells it there that this is “part of Insignia Pro”. So tell the store yourself.';
const onOff = (on: boolean | null) => (on === null ? 'Not known' : on ? 'On' : 'Off');

/** Whether it is a test store, and who says so. */
export const testStoreText = ({ markedTest, developmentStore }: Pick<StoreDetail, 'markedTest' | 'developmentStore'>) =>
  [developmentStore && 'Shopify says it’s a development store', markedTest && 'Marked by us']
    .filter(Boolean)
    .join('. ') || 'No';

/** When a report that is passed on at that moment needs us again. No problem: it is an error from PostHog. */
export function reportReturns(problem: Pick<Problem, 'dueAt'> | null, at: Date): string {
  if (!problem) return 'It comes back if it’s still seen more than 7 days later.';
  if (!problem.dueAt) return 'It goes away once it’s solved.';
  return isPressing(problem, at)
    ? 'It comes back 7 days later, unless it’s solved.'
    : 'It comes back 7 days before Shopify’s 30 days are over.';
}

function explainReport(to: 'sent' | 'again', { problem, error }: ChangeContext, now: Date): Explained {
  const words = error && explainError(error.title, error.detail);
  const about = words ? words.title : problem ? problemTitle(problem) : '';
  if (to === 'again')
    return {
      title: 'Not passed on',
      now: about,
      after: 'Needs you',
      happens: ['It counts again as something that needs you.'],
      button: 'Put back in To do',
    };
  return {
    title: 'I’ve passed on the report',
    now: about,
    after: 'Passed on',
    happens: ['Insignia sends nothing itself.', reportReturns(problem, now)],
    button: 'Passed on',
  };
}

/** What the confirmation says. `context` comes from the same read as the version that is saved over. */
export function explainChange(change: OtherChange, context: ChangeContext, now: Date): Explained {
  const store = context.store ? shortDomain(context.store.domain) : '';
  const storeKind = (markedTest = context.store?.markedTest) =>
    markedTest
      ? 'Test store'
      : context.store?.developmentStore
        ? 'Test store, because Shopify says it’s a development store'
        : 'Ordinary store';
  switch (change.action) {
    case 'feature': {
      const { name } = featureNames[change.feature];
      const current = context.store?.features.find(({ feature }) => feature === change.feature);
      const now = current
        ? `${onOff(current.on)}, ${featureReason(current, context.store?.plan ?? null)}`
        : 'Not known';
      if (change.to === 'default')
        return {
          title: `Let the plan decide about “${name}”`,
          now,
          after: 'As for other stores: by plan and by what is set on Features',
          happens: ['The store may lose or get the feature within a minute.'],
          button: 'Let the plan decide',
        };
      const on = change.to === 'on';
      return {
        title: `Turn ${change.to} “${name}”`,
        now,
        after: `${on ? 'On' : 'Off'}, only for ${store}`,
        happens: [
          'It works within a minute.',
          ...(on ? giving : takingAway)[change.feature],
          ...(!on && context.store?.plan?.plan === 'pro' && planList(change.feature).includes('Pro')
            ? [PRO_WORDS]
            : []),
          ...(context.store?.plan?.plan === 'none'
            ? ['The store has no active plan, so it gets nothing until it chooses one.']
            : []),
          'The store’s plan and what it pays stay the same.',
        ],
        button: `Turn ${change.to}`,
      };
    }
    case 'products': {
      const after =
        change.to === 'default' ? 'What the plan includes' : limitText(change.to === 'unlimited' ? null : change.to);
      return {
        title: change.to === 'default' ? 'Let the plan decide the number of products' : 'Change the number of products',
        now: `${limitText(context.store?.productLimit.limit)}, ${count(context.store?.liveProducts ?? 0, 'product')} live`,
        after,
        happens: [
          'It works within a minute.',
          'With more live products than this, shoppers can customize only the ones that the store chooses. Until it chooses, the best sellers stay.',
          'Orders that were already placed keep working.',
        ],
        button: 'Change it',
      };
    }
    case 'test-store':
      return change.to === 'on'
        ? {
            title: 'Mark as a test store',
            now: storeKind(),
            after: storeKind(true),
            happens: [
              ...(context.store?.test ? [] : ['It moves from Live to Test in this dashboard.']),
              'It gets every feature that Features gives to our test stores.',
              'Its use counts as a test in our statistics.',
              'Shoppers and the store see no difference.',
            ],
            button: 'Mark as a test store',
          }
        : {
            title: 'Take off the test store mark',
            now: storeKind(),
            after: storeKind(false),
            happens: [
              'It loses features that only test stores have.',
              ...(context.store?.developmentStore
                ? ['It stays in Test, and its use still counts as a test in our statistics.']
                : context.store?.test
                  ? ['It moves from Test to Live in this dashboard.', 'Its use counts in our statistics from now on.']
                  : []),
            ],
            button: 'Take off the mark',
          };
    case 'statistics':
      return {
        title: 'Turn off statistics',
        now: context.store?.statistics ? 'On' : 'Off already',
        after: 'Off for the whole store',
        happens: [
          'We measure nothing more about this store, its staff and its shoppers.',
          'The store can turn it on again in its own Settings, so tell them.',
        ],
        button: 'Turn off',
      };
    case 'retry':
      return {
        title: 'Try again',
        now: context.problem ? problemTitle(context.problem) : '',
        after:
          context.problem?.kind === 'order-unread'
            ? 'Tried again within a few minutes, and then for another 7 days'
            : 'Tried again within a few minutes',
        happens: ['If it keeps failing, it comes back here.'],
        button: 'Try again',
      };
    case 'handled':
      return {
        title: 'Mark as handled',
        now: context.problem ? problemTitle(context.problem) : '',
        after: 'Off the list',
        happens: [
          'Do this after the store has checked it.',
          'Nothing changes for the store or its customer.',
          ...(context.problem?.kind === 'email-uncertain'
            ? []
            : ['In Insignia the store still sees the order as “Needs review”.']),
        ],
        button: 'Mark as handled',
      };
    case 'asked':
      if (context.error || (context.problem && toldTo(context.problem.kind) === 'report'))
        return explainReport(change.to, context, now);
      return {
        title: change.to === 'sent' ? 'I’ve sent the message' : 'Put it back in To do',
        now: context.problem ? problemTitle(context.problem) : '',
        after: change.to === 'sent' ? 'Waiting for the store' : 'Needs you',
        happens:
          change.to === 'sent'
            ? ['Insignia sends nothing itself.', 'It goes away once it’s solved, and comes back if it happens again.']
            : ['It counts again as something that needs you.'],
        button: change.to === 'sent' ? 'I’ve sent it' : 'Put back in To do',
      };
  }
}
/** Shopify answered that the store itself is out of use. A blocked one may be about our access. */
export const isStoreStop = ({ kind }: Pick<Problem, 'kind'>) => kind.startsWith('store-') && kind !== 'store-blocked';
export const problemTitle = (problem: Problem) => problemWords[problem.kind].title(problem.subject, 1);
export const problemWait = (problem: Problem) =>
  problem.retriesUntil
    ? `We keep trying until ${formatMoment(problem.retriesUntil)}. Nothing to do.`
    : isStoreStop(problem)
      ? problemWords[problem.kind].todo
      : 'We try again every 5 minutes. Nothing to do.';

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
