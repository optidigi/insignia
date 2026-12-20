import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createPlacementDraft,
  type PlacementDraft,
  type PlacementDraftEvent,
  placementDraftReducer,
} from '../../src/placement/placement-draft.mts';

type State = { name: string };
const state = (name: string): State => ({ name });
const opened = createPlacementDraft(state('opened'));
const run = (draft: PlacementDraft<State>, ...events: PlacementDraftEvent<State>[]) =>
  events.reduce(placementDraftReducer<State>, draft);
const edit = (name: string, step?: number): PlacementDraftEvent<State> => ({ type: 'edited', next: state(name), step });
const adopt = (name: string): PlacementDraftEvent<State> => ({ type: 'adopted', confirmed: state(name) });
const save = (name: string): PlacementDraftEvent<State> => ({ type: 'saved', saved: state(name) });
const undo = { type: 'undone' } as const;
const redo = { type: 'redone' } as const;
const discard = { type: 'discarded' } as const;

type Case = [
  string,
  PlacementDraftEvent<State>[],
  { current: string; saved: string; past: string[]; future: string[] },
];
const cases: Case[] = [
  [
    'an edit is one undo step and leaves the saved draft alone',
    [edit('a')],
    { current: 'a', saved: 'opened', past: ['opened'], future: [] },
  ],
  [
    'edits of one step are undone together',
    [edit('a', 1), edit('ab', 1), edit('abc', 2)],
    { current: 'abc', saved: 'opened', past: ['opened', 'ab'], future: [] },
  ],
  [
    'edits without a step never join',
    [edit('a'), edit('b')],
    { current: 'b', saved: 'opened', past: ['opened', 'a'], future: [] },
  ],
  [
    'a step that returns to its start leaves nothing to undo',
    [edit('a', 1), edit('b', 2), edit('a', 2)],
    { current: 'a', saved: 'opened', past: ['opened'], future: [] },
  ],
  [
    'going on after that is a new step',
    [edit('a', 1), edit('opened', 1), edit('b', 1)],
    { current: 'b', saved: 'opened', past: ['opened'], future: [] },
  ],
  [
    'undo and redo move one step each',
    [edit('a'), edit('b'), undo, undo, redo],
    { current: 'a', saved: 'opened', past: ['opened'], future: ['b'] },
  ],
  [
    'an edit after undo replaces the undone steps',
    [edit('a'), undo, edit('b')],
    { current: 'b', saved: 'opened', past: ['opened'], future: [] },
  ],
  [
    'an edit after undo does not join the step that was undone to',
    [edit('a', 1), edit('b', 2), undo, edit('c', 1)],
    { current: 'c', saved: 'opened', past: ['opened', 'a'], future: [] },
  ],
  [
    'saving keeps the undo steps, also the undone ones',
    [edit('a'), edit('b'), undo, save('a')],
    { current: 'a', saved: 'a', past: ['opened'], future: ['b'] },
  ],
  [
    'a save confirmed during a later write moves only the saved draft',
    [edit('a'), save('server')],
    { current: 'a', saved: 'server', past: ['opened'], future: [] },
  ],
  [
    'adopting the server’s draft is one undo step and leaves nothing unsaved',
    [edit('a'), adopt('server')],
    { current: 'server', saved: 'server', past: ['opened', 'a'], future: [] },
  ],
  [
    'adopting what is already shown adds no step and keeps the undone ones',
    [edit('a'), edit('b'), undo, adopt('a')],
    { current: 'a', saved: 'a', past: ['opened'], future: ['b'] },
  ],
  [
    'discarding returns to the saved draft and ends the history',
    [edit('a'), save('a'), edit('b'), edit('c'), undo, discard],
    { current: 'a', saved: 'a', past: [], future: [] },
  ],
];
for (const [name, events, expected] of cases)
  test(name, () => {
    const draft = run(opened, ...events);
    assert.deepEqual(
      {
        current: draft.current.name,
        saved: draft.saved.name,
        past: draft.past.map((item) => item.name),
        future: draft.future.map((item) => item.name),
      },
      expected,
    );
    assert.deepEqual(opened, createPlacementDraft(state('opened')), 'Transitions change no earlier draft');
  });

test('an event that changes nothing returns the same draft', () => {
  const draft = run(opened, edit('a', 1));
  assert.equal(run(draft, edit('a', 1)), draft);
  assert.equal(run(draft, edit('a')), draft);
  assert.equal(run(draft, redo), draft);
  assert.equal(run(opened, undo), opened);
});

test('undo returns the same objects, so the selection kept for a product is found again', () => {
  const draft = run(opened, edit('a'), undo);
  assert.equal(draft.current, opened.current);
  const shown = run(opened, edit('a'));
  assert.equal(run(shown, undo, redo).current, shown.current);
  const confirmed = state('a');
  assert.equal(
    run(shown, { type: 'adopted', confirmed }).current,
    confirmed,
    'An equal confirmed draft is still shown',
  );
});

test('only the latest 50 steps can be undone', () => {
  const draft = run(opened, ...Array.from({ length: 60 }, (_, index) => edit(String(index))));
  assert.equal(draft.past.length, 50);
  assert.equal(run(draft, ...Array.from({ length: 60 }, () => undo)).current.name, '9');
});
