/**
 * The pages work without this. It opens links to a detail or a change over the page, copies, searches while typing, shows
 * what a choice changes, and the number behind a bar, and tells that something is loading.
 */
const SLOW = 150;
const all = <Found extends Element>(selector: string, inside: ParentNode = document) => [
  ...inside.querySelectorAll<Found>(selector),
];
const one = <Found extends Element>(selector: string, inside: ParentNode = document) =>
  inside.querySelector<Found>(selector);
const parse = (html: string) => new DOMParser().parseFromString(html, 'text/html');
const busy = (on: boolean) => document.documentElement.toggleAttribute('data-busy', on);
const fields = (form: HTMLFormElement, submitter?: HTMLElement | null) =>
  new URLSearchParams(new FormData(form, submitter) as unknown as URLSearchParams);
function say(text: string) {
  const place = one('#said');
  if (place) place.textContent = text;
}

/* A detail or a change over the page. Each has its own step in the history, so that Back closes it. */
const depth = () => (history.state as { over?: number } | null)?.over ?? 0;
const opened: HTMLDialogElement[] = [];
function readPanel(html: string): HTMLElement | null {
  const found = one<HTMLElement>('[data-panel]', parse(html));
  return found && document.importNode(found, true);
}
async function openPanel(href: string, look: string, instead?: HTMLDialogElement | null) {
  const waiting = setTimeout(() => busy(true), SLOW);
  try {
    const response = await fetch(href);
    const content = response.ok ? readPanel(await response.text()) : null;
    if (!content) return location.assign(href);
    if (instead) {
      instead.replaceChildren(content);
      return one<HTMLElement>('[role="alert"], [aria-invalid], #reason, h2', content)?.focus();
    }
    const dialog = document.createElement('dialog');
    dialog.className = look === 'sheet' ? 'sheet' : 'dialog';
    dialog.append(content);
    dialog.setAttribute('aria-labelledby', 'panel-title');
    opened.push(dialog);
    const mine = opened.length;
    history.pushState({ over: mine }, '');
    dialog.addEventListener('close', () => {
      opened.splice(opened.indexOf(dialog), 1);
      dialog.remove();
      // The page under it is from before what was saved.
      if (dialog.dataset.saved !== undefined) return location.reload();
      if (depth() >= mine) history.back();
    });
    // A press that starts inside and ends outside, such as selecting text, doesn't close it.
    let pressedOutside = false;
    dialog.addEventListener('pointerdown', ({ target }) => {
      pressedOutside = target === dialog;
    });
    dialog.addEventListener('click', ({ target }) => {
      if (target === dialog && pressedOutside) dialog.close();
    });
    document.body.append(dialog);
    dialog.showModal();
  } catch {
    location.assign(href);
  } finally {
    clearTimeout(waiting);
    busy(false);
  }
}
addEventListener('popstate', () => {
  for (const dialog of opened.slice(depth()).reverse()) dialog.close();
});

/** Where the browser refuses to copy: the text itself, in the row or above the button. */
function showText(place: HTMLElement, text: string) {
  const label = document.createElement('label');
  label.className = 'message by-hand';
  const why = document.createElement('span');
  why.className = 'label';
  why.textContent = 'Copying failed. Copy it here';
  const field = document.createElement('textarea');
  Object.assign(field, { value: text, readOnly: true, rows: 3 });
  label.append(why, field);
  const row = place.closest('.row');
  const before = row && one('.by-hand', row);
  if (before) before.replaceWith(label);
  else if (row) one('.text', row)?.append(label);
  else (place.closest('.end') ?? place).before(label);
  return field;
}
/* Copying changes no data. Only after it, someone can say that the message was sent. */
async function copy(button: HTMLElement) {
  const place = button.closest<HTMLElement>('[data-copying]');
  const message = place && one<HTMLTextAreaElement>('textarea', place);
  try {
    await navigator.clipboard.writeText(message?.value ?? button.dataset.copy ?? '');
  } catch {
    if (place) {
      (message ?? showText(place, button.dataset.copy ?? '')).select();
      place.dataset.copied = 'by-hand';
    }
    return say('Copying failed. Select the text and copy it.');
  }
  say('Copied');
  if (!place) {
    button.textContent = 'Copied';
    return;
  }
  place.dataset.copied = '';
  if (!button.checkVisibility()) one<HTMLElement>('form.copied button', place)?.focus();
}
document.addEventListener('input', ({ target }) => {
  if (target instanceof HTMLTextAreaElement) delete target.closest<HTMLElement>('[data-copying]')?.dataset.copied;
});

document.addEventListener('click', (event) => {
  if (!(event.target instanceof Element) || event.defaultPrevented) return;
  const plain = event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
  const dialog = event.target.closest('[data-close]')?.closest('dialog');
  if (dialog) {
    event.preventDefault();
    return dialog.close();
  }
  const link = event.target.closest<HTMLAnchorElement>('a[data-opens]');
  if (link && plain) {
    // `here`: in the panel it stands in, if that is over a page.
    const look = link.dataset.opens ?? '';
    const instead = look === 'here' ? link.closest('dialog') : null;
    if (look !== 'here' || instead) {
      event.preventDefault();
      // The menu it was in closes, and has the focus again after the panel.
      const menu = link.closest<HTMLDetailsElement>('details[data-closes]');
      if (menu) {
        menu.open = false;
        one<HTMLElement>('summary', menu)?.focus();
      }
      openPanel(link.href, look, instead);
    }
  }
  const button = event.target.closest<HTMLElement>('[data-copy]');
  if (button) copy(button);
});

/* A choice on a page opens that page again: what was pressed stays on its spot, and so does the keyboard. */
const PLACE = 'place';
type Place = {
  path: string;
  top: number;
  numbers?: number;
  pressed?: { text: string | null; top: number; keys: boolean };
};
const numbersRow = () => one('.figures.five');
function keepPlace(link?: HTMLAnchorElement) {
  const place: Place = {
    path: link?.pathname ?? location.pathname,
    top: scrollY,
    numbers: numbersRow()?.scrollLeft,
  };
  // A cross has no text, and is gone on the next page.
  if (link?.textContent) {
    place.pressed = {
      text: link.textContent,
      top: link.getBoundingClientRect().top,
      keys: link.matches(':focus-visible'),
    };
  }
  sessionStorage.setItem(PLACE, JSON.stringify(place));
}
function takePlace({ path, top, numbers, pressed }: Place) {
  if (path !== location.pathname) return;
  numbersRow()?.scrollTo({ left: numbers, behavior: 'instant' });
  const link = pressed && all<HTMLAnchorElement>('main a').find(({ textContent }) => textContent === pressed.text);
  scrollTo({ top, behavior: 'instant' });
  if (!pressed || !link?.checkVisibility()) return;
  // What is above it can be higher now, and there can be less below it.
  const moved = () => link.getBoundingClientRect().top - pressed.top;
  document.body.style.minHeight = `${scrollY + moved() + innerHeight}px`;
  scrollTo({ top, behavior: 'instant' });
  scrollBy({ top: moved(), behavior: 'instant' });
  if (pressed.keys) link.focus({ preventScroll: true });
}
const pathOf = (address: string) => address.replace(/[?#].*/, '');
document.addEventListener('click', (event) => {
  const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('a[href]') : null;
  if (!link || event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  sessionStorage.removeItem(PLACE);
  if (!link.closest('main') || link.dataset.jumps !== undefined) return;
  if (!link.closest('.tabs') && pathOf(link.href) !== pathOf(location.href)) return;
  // Its anchor is for without JavaScript.
  link.hash = '';
  keepPlace(link);
});
document.addEventListener('submit', async (event) => {
  const form = event.target as HTMLFormElement;
  const { submitter } = event;
  // One press is enough. The button still sends its value.
  if (form.dataset.sent) return event.preventDefault();
  if (form.method !== 'post') {
    if (form.dataset.opens && submitter instanceof HTMLButtonElement) {
      event.preventDefault();
      // Not `form.action`: that is its hidden field with that name.
      openPanel(
        `${submitter.getAttribute('formaction') ?? form.getAttribute('action')}?${fields(form, submitter)}`,
        form.dataset.opens,
        form.closest('dialog'),
      );
    } else if (form.closest('main') && form.getAttribute('action') === location.pathname) keepPlace();
    return;
  }
  if (form.dataset.appearance !== undefined && submitter instanceof HTMLButtonElement) {
    event.preventDefault();
    return choose(form, submitter);
  }
  form.dataset.sent = 'yes';
  submitter?.setAttribute('aria-busy', 'true');
  // It comes back to this page, where it was.
  if (form.dataset.stays !== undefined) return keepPlace();
  const dialog = form.closest('dialog');
  if (!dialog) return;
  event.preventDefault();
  try {
    const response = await fetch(form.getAttribute('action') ?? '', { method: 'POST', body: fields(form, submitter) });
    if (response.redirected) {
      keepPlace();
      if (form.dataset.goes !== undefined) {
        const next = readPanel(await response.text());
        if (!next) return location.replace(response.url);
        dialog.dataset.saved = '';
        dialog.replaceChildren(next);
        return one<HTMLElement>('h2', next)?.focus();
      }
      // Back to where the dialog was opened, with the message that it is saved.
      const here = new URL(location.href);
      const saved = new URL(response.url).searchParams.get('saved');
      if (saved) here.searchParams.set('saved', saved);
      return location.replace(here);
    }
    const content = readPanel(await response.text());
    if (!content) throw new Error('No form in the answer');
    dialog.replaceChildren(content);
    one<HTMLElement>('[aria-invalid], [role="alert"]', content)?.focus();
  } catch {
    delete form.dataset.sent;
    submitter?.removeAttribute('aria-busy');
    one('[data-failed]', form)?.removeAttribute('hidden');
  }
});

/* Who gets or loses a feature: the names follow the choice. The server decides them, as it does when saving. */
let previewed = 0;
async function showPreview(form: HTMLFormElement) {
  const mine = ++previewed;
  for (const row of all('.choose', form))
    row.classList.toggle('chosen', one('input[type="radio"]:checked', row) !== null);
  const choice = fields(form);
  choice.delete('reason');
  const response = await fetch(`${form.getAttribute('action')}?${choice}`).catch(() => null);
  if (mine !== previewed || !response?.ok) return;
  const [old, fresh] = [
    one<HTMLElement>('[data-shown]', form),
    one<HTMLElement>('[data-shown]', parse(await response.text())),
  ];
  if (mine === previewed && old && fresh) {
    old.replaceChildren(...document.importNode(fresh, true).childNodes);
    if (fresh.dataset.says) say(fresh.dataset.says);
  }
}
document.addEventListener('input', ({ target }) => {
  if (target instanceof HTMLSelectElement && target.form?.dataset.preview !== undefined)
    return showPreview(target.form);
  // A day that is chosen is meant.
  if (target instanceof HTMLInputElement && target.name === 'until') {
    const none = target.form && one<HTMLInputElement>('input[name="none"]', target.form);
    if (none && target.value) none.checked = false;
    return;
  }
  if (!(target instanceof HTMLInputElement) || !['to', 'share'].includes(target.name)) return;
  const form = target.closest<HTMLFormElement>('form[data-preview]');
  if (!form) return;
  const share = one<HTMLInputElement>('input[value="share"]', form);
  if (target.name === 'share' && share) share.checked = true;
  showPreview(form);
});
document.addEventListener('click', (event) => {
  const quick =
    event.target instanceof Element ? event.target.closest<HTMLElement>('[data-preview] [data-share]') : null;
  const field = quick?.closest('.share')?.querySelector<HTMLInputElement>('input[name="share"]');
  if (!quick || !field) return;
  event.preventDefault();
  field.value = quick.dataset.share ?? '';
  field.dispatchEvent(new Event('input', { bubbles: true }));
});

/* Ticked stores: how many there are, also of those that "Tick all" took without showing them. */
function countTicks(form: HTMLElement) {
  const every = one<HTMLInputElement>('[data-all]', form);
  // The rows send themselves here.
  every?.removeAttribute('name');
  const boxes = all<HTMLInputElement>('input[name="store"]', form);
  const size = (some: HTMLInputElement[]) => some.reduce((sum, box) => sum + Number(box.dataset.count ?? 1), 0);
  const on = boxes.filter(({ checked }) => checked);
  if (every) {
    every.checked = on.length === boxes.length;
    every.indeterminate = on.length > 0 && !every.checked;
  }
  const place = one('[data-ticked]', form);
  if (!place) return;
  const number = document.createElement('b');
  number.textContent = `${size(on).toLocaleString('en-GB')} ${size(on) === 1 ? 'store' : 'stores'}`;
  const unseen = size(on.filter(({ hidden }) => hidden));
  place.replaceChildren(number, ` ticked${unseen ? ` (${unseen.toLocaleString('en-GB')} not shown)` : ''}`);
}
document.addEventListener('change', ({ target }) => {
  const form = target instanceof HTMLInputElement && target.closest<HTMLElement>('[data-ticks]');
  if (!form) return;
  if (target.matches('[data-all]'))
    for (const box of all<HTMLInputElement>('input[name="store"]', form)) box.checked = target.checked;
  countTicks(form);
  say(one('[data-ticked]', form)?.textContent ?? '');
});
// Going back to a page can bring its ticks back.
addEventListener('pageshow', () => {
  for (const form of all<HTMLElement>('[data-ticks]')) countTicks(form);
});

/** At once, and remembered by the server for the next page. */
function choose(form: HTMLFormElement, button: HTMLButtonElement) {
  const { value } = button;
  if (value === 'device') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = value;
  one('meta[name="color-scheme"]')?.setAttribute('content', value === 'device' ? 'light dark' : value);
  for (const each of all<HTMLButtonElement>('button', form)) each.setAttribute('aria-pressed', String(each === button));
  fetch(form.action, { method: 'POST', body: fields(form, button) }).catch(() => form.submit());
}

/* The address keeps nothing about a message that was shown once. */
const here = new URL(location.href);
if (here.searchParams.has('saved') || here.searchParams.has('missed')) {
  here.searchParams.delete('saved');
  here.searchParams.delete('missed');
  history.replaceState(history.state, '', here);
}
const kept = sessionStorage.getItem(PLACE);
sessionStorage.removeItem(PLACE);
if (kept) takePlace(JSON.parse(kept));

/* On a phone the numbers are wider than the screen: the chosen one, and the one with the keyboard, is whole in view. */
function showNumber(number: Element | null) {
  const row = number?.closest('.figures.five');
  if (!number || !row) return;
  const [box, room] = [number.getBoundingClientRect(), row.getBoundingClientRect()];
  if (box.left < room.left - 1 || box.right > room.right + 1)
    row.scrollBy({ left: box.left - room.left, behavior: 'instant' });
}
showNumber(one('.figures.five > [aria-current]'));
document.addEventListener('focusin', ({ target }) => {
  if (target instanceof Element && target.matches(':focus-visible')) showNumber(target);
});

const toast = one<HTMLElement>('[data-toast]');
if (toast) {
  one('[data-toast-close]', toast)?.addEventListener('click', (event) => {
    event.preventDefault();
    toast.remove();
  });
  const leave = () => {
    if (toast.matches(':hover, :focus-within')) setTimeout(leave, 2000);
    else toast.remove();
  };
  setTimeout(leave, 8000);
}

/* A row of filters can be wider than a phone: the chosen one is in view, and an edge fades where there is more. */
function placeTabs() {
  for (const row of all<HTMLElement>('.tabs')) {
    const chosen = one<HTMLElement>('[aria-current]', row);
    if (chosen) row.scrollLeft = chosen.offsetLeft + chosen.offsetWidth / 2 - row.clientWidth / 2;
    fade(row);
  }
}
function fade(row: HTMLElement) {
  row.toggleAttribute('data-before', row.scrollLeft > 1);
  row.toggleAttribute('data-after', row.scrollLeft + row.clientWidth < row.scrollWidth - 1);
}
document.addEventListener(
  'scroll',
  ({ target }) => {
    if (target instanceof HTMLElement && target.matches('.tabs')) fade(target);
  },
  { capture: true, passive: true },
);
placeTabs();
document.fonts.ready.then(placeTabs);
addEventListener('resize', placeTabs);

let leaving: ReturnType<typeof setTimeout>;
addEventListener('beforeunload', () => {
  leaving = setTimeout(() => busy(true), SLOW);
});
addEventListener('pageshow', () => {
  clearTimeout(leaving);
  busy(false);
});

/* The number behind a bar, above everything, also a sheet. */
const tip = document.createElement('div');
tip.className = 'tip';
tip.popover = 'manual';
tip.setAttribute('aria-hidden', 'true');
document.body.append(tip);
document.addEventListener('pointerover', ({ target }) => {
  const mark = target instanceof Element ? target.closest<SVGElement>('[data-tip]') : null;
  if (tip.matches(':popover-open')) tip.hidePopover();
  if (!mark) return;
  const strong = document.createElement('strong');
  strong.textContent = mark.dataset.tip ?? '';
  const note = document.createElement('div');
  note.textContent = mark.dataset.tipNote ?? '';
  tip.replaceChildren(strong, note);
  tip.showPopover();
  const { left, width, top } = mark.getBoundingClientRect();
  const { offsetWidth, offsetHeight } = tip;
  const middle = left + width / 2 - offsetWidth / 2;
  tip.style.left = `${Math.max(8, Math.min(middle, innerWidth - offsetWidth - 8))}px`;
  tip.style.top = `${Math.max(8, top - offsetHeight - 6)}px`;
});

/* The profile and the filter close as a popup does. The menu and the search are popovers, so the browser does that. */
document.addEventListener('pointerdown', ({ target }) => {
  for (const open of all<HTMLDetailsElement>('details[data-closes][open]'))
    if (!(target instanceof Node && open.contains(target))) open.open = false;
});
document.addEventListener('keydown', (event) => {
  const open = one<HTMLDetailsElement>('details[data-closes][open]');
  if (event.key !== 'Escape' || !open || event.defaultPrevented) return;
  event.preventDefault();
  open.open = false;
  one<HTMLElement>('summary', open)?.focus();
});

/* Finds a store, a problem or a page from anywhere: Ctrl K, type, Enter. */
const panel = one<HTMLElement>('#find');
const search = panel && one<HTMLInputElement>('input[type="search"]', panel);
const list = one<HTMLElement>('#found');
if (search && list && panel) {
  let chosen = 0;
  let asked = 0;
  const options = () => all<HTMLAnchorElement>('[role="option"]', list);
  const pick = (at: number) => {
    const found = options();
    chosen = found.length ? (at + found.length) % found.length : 0;
    for (const [index, option] of found.entries()) option.setAttribute('aria-selected', String(index === chosen));
    const now = found[chosen];
    if (now) search.setAttribute('aria-activedescendant', now.id);
    else search.removeAttribute('aria-activedescendant');
    now?.scrollIntoView({ block: 'nearest' });
  };
  const find = async (wait: number) => {
    const mine = ++asked;
    await new Promise((done) => setTimeout(done, wait));
    if (mine !== asked) return;
    const response = await fetch(`${search.form?.action}/find?search=${encodeURIComponent(search.value.trim())}`).catch(
      () => null,
    );
    if (!response?.ok) return;
    const page = parse(await response.text());
    if (mine !== asked) return;
    list.replaceChildren(...[...page.body.children].map((node) => document.importNode(node, true)));
    pick(0);
  };
  search.addEventListener('input', () => find(120));
  search.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown') pick(chosen + 1);
    else if (event.key === 'ArrowUp') pick(chosen - 1);
    // The first Escape would only empty the field.
    else if (event.key === 'Escape') panel.hidePopover();
    else if (event.key === 'Enter' && options()[chosen]) options()[chosen]?.click();
    else return;
    event.preventDefault();
  });
  panel.addEventListener('beforetoggle', (event) => {
    if ((event as ToggleEvent).newState !== 'open') return;
    search.value = '';
    find(0);
  });
  document.addEventListener('keydown', (event) => {
    if (event.key.toLowerCase() !== 'k' || !(event.ctrlKey || event.metaKey) || opened.length) return;
    event.preventDefault();
    if (panel.matches(':popover-open')) panel.hidePopover();
    else panel.showPopover();
  });
}
