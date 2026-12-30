/**
 * The pages work without this. It opens links to a detail or a change over the page, copies, searches while typing, keeps
 * the place in a list, shows what a choice changes, and the number behind a bar, and tells that something is loading.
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
  why.textContent = 'Copying didn’t work. Copy it here';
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
    return say('Copying didn’t work. Select the text and copy it.');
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
    event.preventDefault();
    openPanel(link.href, link.dataset.opens ?? '');
  }
  const button = event.target.closest<HTMLElement>('[data-copy]');
  if (button) copy(button);
});

const PLACE = 'place';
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
        `${form.getAttribute('action')}?${fields(form, submitter)}`,
        form.dataset.opens,
        form.closest('dialog'),
      );
    }
    return;
  }
  if (form.dataset.appearance !== undefined && submitter instanceof HTMLButtonElement) {
    event.preventDefault();
    return choose(form, submitter);
  }
  form.dataset.sent = 'yes';
  submitter?.setAttribute('aria-busy', 'true');
  // It comes back to this page, where it was.
  if (form.dataset.stays !== undefined) return sessionStorage.setItem(PLACE, String(scrollY));
  const dialog = form.closest('dialog');
  if (!dialog) return;
  event.preventDefault();
  try {
    const response = await fetch(form.getAttribute('action') ?? '', { method: 'POST', body: fields(form, submitter) });
    if (response.redirected) {
      // Back to where the dialog was opened, with the message that it is saved.
      const here = new URL(location.href);
      const saved = new URL(response.url).searchParams.get('saved');
      if (saved) here.searchParams.set('saved', saved);
      sessionStorage.setItem(PLACE, String(scrollY));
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

/* Who gets a feature: the names follow the choice. The server decides them, as it does when saving. */
let previewed = 0;
async function showPreview(form: HTMLFormElement) {
  const mine = ++previewed;
  for (const row of all('.choose', form))
    row.classList.toggle('chosen', one('input[type="radio"]:checked', row) !== null);
  const choice = fields(form);
  choice.delete('reason');
  const response = await fetch(`${form.getAttribute('action')}?${choice}`).catch(() => null);
  if (mine !== previewed || !response?.ok) return;
  const [old, fresh] = [one('[data-shown]', form), one('[data-shown]', parse(await response.text()))];
  if (mine === previewed && old && fresh) old.replaceChildren(...document.importNode(fresh, true).childNodes);
}
document.addEventListener('input', ({ target }) => {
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
  scrollTo({ top: Number(sessionStorage.getItem(PLACE)), behavior: 'instant' });
}
sessionStorage.removeItem(PLACE);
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

/* The profile closes as a popup does. The menu and the search are popovers, so the browser does that. */
const who = one<HTMLDetailsElement>('.who');
document.addEventListener('pointerdown', ({ target }) => {
  if (who?.open && !(target instanceof Node && who.contains(target))) who.open = false;
});
who?.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || !who.open) return;
  event.preventDefault();
  who.open = false;
  one<HTMLElement>('summary', who)?.focus();
});

/** The store beside the list gets the new addresses. When it is still the same one, what someone typed there stays. */
function keepStore(page: Document) {
  const beside = '.split > .page:not(.list)';
  const [old, fresh] = [one(beside), one(beside, page)];
  if (!old || !fresh) return;
  const addresses = (inside: Element) => all<HTMLElement>('a[href], input[name="back"]', inside);
  const [mine, theirs] = [addresses(old), addresses(fresh)];
  if (one('.title', old)?.textContent !== one('.title', fresh)?.textContent || mine.length !== theirs.length) {
    old.replaceWith(document.importNode(fresh, true));
    return placeTabs();
  }
  for (const [at, element] of mine.entries())
    for (const name of ['href', 'value']) {
      const value = theirs[at]?.getAttribute(name);
      if (value) element.setAttribute(name, value);
    }
}
/* The list of stores: it searches while typing, sorts at once, and stays where it was when a store opens. */
const stores = one<HTMLElement>('[data-stores]');
const listed = one<HTMLFormElement>('[data-list]');
if (stores && listed) {
  const key = () => `list ${location.pathname.startsWith('/test') ? 'test' : 'live'} ${fields(listed)}`;
  const saved = sessionStorage.getItem(key());
  if (saved) stores.scrollTop = Number(saved);
  const chosen = one<HTMLElement>('[aria-current]', stores);
  if (
    chosen &&
    (chosen.offsetTop < stores.scrollTop ||
      chosen.offsetTop + chosen.offsetHeight > stores.scrollTop + stores.clientHeight)
  )
    stores.scrollTop = chosen.offsetTop - stores.clientHeight / 2;
  stores.addEventListener('scroll', () => sessionStorage.setItem(key(), String(stores.scrollTop)), { passive: true });
  let asked = 0;
  const show = async () => {
    const mine = ++asked;
    const address = new URL(location.href);
    for (const [name, value] of fields(listed)) {
      if (value && value !== 'status') address.searchParams.set(name, value);
      else address.searchParams.delete(name);
    }
    const response = await fetch(address).catch(() => null);
    if (mine !== asked || !response?.ok) return;
    const page = parse(await response.text());
    if (mine !== asked) return;
    for (const part of ['[data-stores]', '.list .head', '.segment']) {
      const [old, fresh] = [one(part), one(part, page)];
      if (old && fresh) old.replaceChildren(...[...fresh.childNodes].map((node) => document.importNode(node, true)));
    }
    keepStore(page);
    stores.scrollTop = 0;
    history.replaceState(history.state, '', address);
  };
  let typing: ReturnType<typeof setTimeout>;
  listed.addEventListener('input', ({ target }) => {
    clearTimeout(typing);
    typing = setTimeout(show, target instanceof HTMLSelectElement ? 0 : 120);
  });
}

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
