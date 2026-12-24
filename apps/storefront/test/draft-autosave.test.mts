import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { createDraftAutosave } from '../src/designer/draft-autosave.ts';

beforeEach(() => mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 }));
afterEach(() => mock.timers.reset());

const refused = (fields: object) => Object.assign(new Error('refused'), fields);
const failure = refused({ status: 503 });
const expired = refused({ status: 401 });
const limited = (retryAfter?: number) => refused({ status: 429, code: 'RATE_LIMITED', retryAfter });

/** What happens at a moment, in seconds: a draft changes, the oldest unanswered save is answered, or all is cancelled. */
type Step = [
  at: number,
  event: { change: string } | { saved: true } | { refused: Error } | { cancel: true } | { close: true },
];
const change = (draft: string) => ({ change: draft });
const saved = { saved: true } as const;
const cancel = { cancel: true } as const;
const close = { close: true } as const;

/** The saves as `<second>:<draft>`, with `!` when the save was aborted. */
const transitions: [name: string, steps: Step[], saves: string[]][] = [
  [
    'waits two seconds after the last change',
    [
      [0, change('a')],
      [1, change('b')],
    ],
    ['3:b'],
  ],
  [
    'a change during a save waits for the spacing',
    [
      [0, change('a')],
      [3, change('b')],
      [4, saved],
    ],
    ['2:a', '12:b'],
  ],
  [
    'a change long after a save waits only for the delay',
    [
      [0, change('a')],
      [2, saved],
      [30, change('b')],
    ],
    ['2:a', '32:b'],
  ],
  [
    'a save that never answers does not hold up the next one',
    [
      [0, change('a')],
      [3, change('b')],
    ],
    ['2:a', '12:b'],
  ],
  [
    'a failed save is retried once',
    [
      [0, change('a')],
      [3, { refused: failure }],
      [13, { refused: failure }],
    ],
    ['2:a', '12:a'],
  ],
  [
    'the next change gets its own retry',
    [
      [0, change('a')],
      [3, { refused: failure }],
      [13, { refused: failure }],
      [20, change('b')],
      [23, { refused: failure }],
    ],
    ['2:a', '12:a', '22:b', '32:b'],
  ],
  [
    'an expired session is a failure like any other',
    [
      [0, change('a')],
      [3, { refused: expired }],
      [13, saved],
      [20, change('b')],
    ],
    ['2:a', '12:a', '22:b'],
  ],
  [
    'a failed save is not retried over a newer change',
    [
      [0, change('a')],
      [3, change('b')],
      [4, { refused: failure }],
    ],
    ['2:a', '12:b'],
  ],
  [
    'a failed save is not retried once a newer one has started',
    [
      [0, change('a')],
      [3, change('b')],
      [13, { refused: failure }],
      [14, saved],
    ],
    ['2:a', '12:b'],
  ],
  [
    'closing saves the waiting draft at once, only once',
    [
      [0, change('a')],
      [3, change('b')],
      [4, close],
    ],
    ['2:a', '4:b'],
  ],
  [
    'closing does not break a pause',
    [
      [0, change('a')],
      [3, { refused: limited(30) }],
      [4, close],
    ],
    ['2:a', '33:a'],
  ],
  [
    'cancelling drops the waiting draft',
    [
      [0, change('a')],
      [1, cancel],
    ],
    [],
  ],
  [
    'cancelling aborts a running save, and its failure is not retried',
    [
      [0, change('a')],
      [3, cancel],
      [4, { refused: failure }],
    ],
    ['2:a!'],
  ],
  [
    'cancelling aborts a running save, and its refusal leaves nothing waiting',
    [
      [0, change('a')],
      [3, cancel],
      [4, { refused: limited(30) }],
    ],
    ['2:a!'],
  ],
  [
    'a refusal after a cancellation does not bring back the draft that was waiting',
    [
      [0, change('a')],
      [3, change('b')],
      [4, cancel],
      [5, { refused: limited(30) }],
    ],
    ['2:a!'],
  ],
  [
    'a design started after a cancellation waits its own delay',
    [
      [0, change('a')],
      [1, cancel],
      [1, change('b')],
    ],
    ['3:b'],
  ],
  [
    'a design started after a cancellation is saved',
    [
      [0, change('a')],
      [3, cancel],
      [4, change('b')],
    ],
    ['2:a!', '12:b'],
  ],
  [
    'cancelling drops the draft waiting for a pause',
    [
      [0, change('a')],
      [3, { refused: limited(30) }],
      [4, cancel],
    ],
    ['2:a'],
  ],
  [
    'a per-minute refusal pauses a minute, then saves the refused draft',
    [
      [0, change('a')],
      [3, { refused: limited() }],
    ],
    ['2:a', '63:a'],
  ],
  [
    'a per-minute refusal does not use up the retry',
    [
      [0, change('a')],
      [3, { refused: limited(30) }],
      [34, { refused: failure }],
    ],
    ['2:a', '33:a', '43:a'],
  ],
  [
    'Retry-After moves a waiting change to after the pause',
    [
      [0, change('a')],
      [3, change('b')],
      [4, { refused: limited(60) }],
    ],
    ['2:a', '64:b'],
  ],
  [
    'Retry-After counts for at most five minutes',
    [
      [0, change('a')],
      [3, { refused: limited(3_600) }],
    ],
    ['2:a', '303:a'],
  ],
  [
    'of two refused saves only the newest is saved after the pause',
    [
      [0, change('a')],
      [3, change('b')],
      [13, { refused: limited(30) }],
      [14, { refused: limited(30) }],
    ],
    ['2:a', '12:b', '44:b'],
  ],
  [
    'an exhausted session quota stops autosave, also for a change already waiting',
    [
      [0, change('a')],
      [3, change('b')],
      [4, { refused: refused({ status: 429, code: 'RATE_LIMITED', reason: 'SESSION_QUOTA' }) }],
      [20, change('c')],
    ],
    ['2:a'],
  ],
  [
    'a 429 of unknown origin stops autosave',
    [
      [0, change('a')],
      [3, { refused: refused({ status: 429 }) }],
      [20, change('b')],
    ],
    ['2:a'],
  ],
];
for (const [name, steps, expected] of transitions)
  test(`autosave: ${name}`, async () => {
    const saves: { second: number; draft: string; signal: AbortSignal }[] = [];
    const open: { resolve(): void; reject(error: Error): void }[] = [];
    const autosave = createDraftAutosave((_id, draft: string, signal) => {
      saves.push({ second: Date.now() / 1000, draft, signal });
      return new Promise<void>((resolve, reject) => void open.push({ resolve, reject }));
    });
    const until = async (second: number) => {
      while (Date.now() < second * 1000) {
        mock.timers.tick(1000);
        await new Promise((resolve) => setImmediate(resolve));
      }
    };
    for (const [at, event] of steps) {
      await until(at);
      if ('change' in event) autosave.queue('design', () => event.change);
      else if ('cancel' in event) autosave.cancel();
      else if ('close' in event) autosave.flush();
      else {
        const answer = open.shift();
        assert.ok(answer, `a save is unanswered at ${at} s`);
        if ('saved' in event) answer.resolve();
        else answer.reject(event.refused);
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
    await until(700);
    assert.deepEqual(
      saves.map((save) => `${save.second}:${save.draft}${save.signal.aborted ? '!' : ''}`),
      expected,
    );
  });

test('autosave: a draft is built when it is sent, and one that cannot be built costs no save', async () => {
  const saves: [string, number][] = [];
  const autosave = createDraftAutosave(async (id, draft: number) => void saves.push([id, draft]));
  autosave.queue('broken', () => {
    throw new Error('no longer offered');
  });
  mock.timers.tick(2_000);
  let quantity = 1;
  autosave.queue('design', () => quantity);
  quantity = 2;
  mock.timers.tick(2_000);
  assert.deepEqual(saves, [['design', 2]], 'sent after the delay alone: the dropped draft started no spacing');
});
