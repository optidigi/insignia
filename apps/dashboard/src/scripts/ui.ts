/**
 * The pages work without this. It opens links to a detail or a change over the page, suggests stores while typing,
 * shows the number behind a bar, and tells that something is loading.
 */
const SLOW = 150;

function readPanel(html: string): HTMLElement | null {
  const found = new DOMParser().parseFromString(html, 'text/html').querySelector<HTMLElement>('[data-panel]');
  return found && document.importNode(found, true);
}
const busy = (on: boolean) => document.documentElement.toggleAttribute('data-busy', on);

async function openPanel(href: string, look: string, instead?: HTMLDialogElement | null) {
  const waiting = setTimeout(() => busy(true), SLOW);
  try {
    const response = await fetch(href);
    const content = response.ok ? readPanel(await response.text()) : null;
    if (!content) return location.assign(href);
    if (instead) {
      instead.replaceChildren(content);
      return content.querySelector<HTMLElement>('[role="alert"], h1')?.focus();
    }
    const dialog = document.createElement('dialog');
    dialog.className = look === 'sheet' ? 'sheet' : 'dialog';
    dialog.append(content);
    dialog.setAttribute('aria-labelledby', content.querySelector('h1')?.id ?? '');
    dialog.addEventListener('close', () => dialog.remove());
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

document.addEventListener('click', (event) => {
  if (!(event.target instanceof Element) || event.defaultPrevented) return;
  const plain = event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
  const close = event.target.closest('[data-close]');
  const dialog = close?.closest('dialog');
  if (dialog) {
    event.preventDefault();
    return dialog.close();
  }
  const link = event.target.closest<HTMLAnchorElement>('a[data-opens]');
  if (link && plain) {
    event.preventDefault();
    openPanel(link.href, link.dataset.opens ?? '');
  }
  const copy = event.target.closest<HTMLElement>('[data-copy]');
  if (copy)
    navigator.clipboard?.writeText(copy.dataset.copy ?? '').then(() => {
      copy.textContent = 'Copied';
    });
});

document.addEventListener('submit', async (event) => {
  const form = event.target as HTMLFormElement;
  const { submitter } = event;
  // One press is enough. The button still sends its value.
  if (form.dataset.sent) return event.preventDefault();
  if (form.method !== 'post') {
    if (form.dataset.opens && submitter instanceof HTMLButtonElement) {
      event.preventDefault();
      openPanel(
        // Not `form.action`: that is its hidden field with that name.
        `${form.getAttribute('action')}?${new URLSearchParams(new FormData(form, submitter) as unknown as URLSearchParams)}`,
        form.dataset.opens,
        form.closest('dialog'),
      );
    }
    return;
  }
  form.dataset.sent = 'yes';
  submitter?.setAttribute('aria-busy', 'true');
  const dialog = form.closest('dialog');
  if (!dialog) return;
  event.preventDefault();
  try {
    const body = new URLSearchParams(new FormData(form, submitter) as unknown as URLSearchParams);
    const response = await fetch(form.action, { method: 'POST', body });
    if (response.redirected) {
      // Back to where the dialog was opened, with the message that it is saved.
      const here = new URL(location.href);
      const saved = new URL(response.url).searchParams.get('saved');
      if (saved) here.searchParams.set('saved', saved);
      return location.assign(here);
    }
    const content = readPanel(await response.text());
    if (!content) throw new Error('No form in the answer');
    dialog.replaceChildren(content);
    content.querySelector<HTMLElement>('[aria-invalid], [role="alert"]')?.focus();
  } catch {
    delete form.dataset.sent;
    submitter?.removeAttribute('aria-busy');
    form.querySelector('[data-failed]')?.removeAttribute('hidden');
  }
});

// The address keeps nothing about a message that was shown once.
const here = new URL(location.href);
if (here.searchParams.has('saved')) {
  here.searchParams.delete('saved');
  history.replaceState(null, '', here);
}
document.querySelector('[data-toast-close]')?.addEventListener('click', (event) => {
  (event.currentTarget as Element).closest('[data-toast]')?.remove();
});

// On a phone the chosen filter can be outside a row that scrolls.
for (const chosen of document.querySelectorAll('main nav a[aria-current]')) {
  const row = chosen.closest('nav');
  if (row && row.scrollWidth > row.clientWidth) {
    const { left, width } = chosen.getBoundingClientRect();
    row.scrollLeft = left + width / 2 - row.clientWidth / 2;
  }
}

let leaving: ReturnType<typeof setTimeout>;
addEventListener('beforeunload', () => {
  leaving = setTimeout(() => busy(true), SLOW);
});
addEventListener('pageshow', () => {
  clearTimeout(leaving);
  busy(false);
});

/** The number behind a bar. */
const tip = document.createElement('div');
tip.className =
  'pointer-events-none fixed z-50 hidden rounded-md bg-primary px-2 py-1 text-xs text-primary-foreground tabular-nums';
tip.setAttribute('aria-hidden', 'true');
document.body.append(tip);
document.addEventListener('pointerover', ({ target }) => {
  const mark = target instanceof Element ? target.closest<SVGElement>('[data-tip]') : null;
  tip.classList.toggle('hidden', !mark);
  if (!mark) return;
  const strong = document.createElement('strong');
  strong.textContent = mark.dataset.tip ?? '';
  const note = document.createElement('div');
  note.textContent = mark.dataset.tipNote ?? '';
  tip.replaceChildren(strong, note);
  const { left, width, top } = mark.getBoundingClientRect();
  const { offsetWidth, offsetHeight } = tip;
  const middle = left + width / 2 - offsetWidth / 2;
  tip.style.left = `${Math.max(8, Math.min(middle, innerWidth - offsetWidth - 8))}px`;
  tip.style.top = `${Math.max(8, top - offsetHeight - 6)}px`;
});

/** Finds a store from anywhere: Ctrl K, type, Enter. */
const search = document.querySelector<HTMLInputElement>('#find-store');
const list = document.querySelector<HTMLElement>('#found-stores');
const panel = document.querySelector<HTMLElement>('#find');
if (search && list && panel) {
  let chosen = -1;
  let asked = 0;
  const options = () => [...list.querySelectorAll<HTMLAnchorElement>('[role="option"]')];
  const choose = (at: number) => {
    chosen = at;
    options().forEach((option, index) => {
      option.setAttribute('aria-selected', String(index === at));
    });
    const id = options()[at]?.id;
    if (id) search.setAttribute('aria-activedescendant', id);
    else search.removeAttribute('aria-activedescendant');
  };
  const show = (on: boolean) => {
    list.hidden = !on;
    search.setAttribute('aria-expanded', String(on));
    if (!on) choose(-1);
  };
  search.addEventListener('input', async () => {
    const mine = ++asked;
    const words = search.value.trim();
    if (!words) return show(false);
    await new Promise((done) => setTimeout(done, 120));
    if (mine !== asked) return;
    const response = await fetch(`${search.form?.action}/find?search=${encodeURIComponent(words)}`).catch(() => null);
    if (mine !== asked || !response?.ok) return;
    const page = new DOMParser().parseFromString(await response.text(), 'text/html');
    list.replaceChildren(...[...page.body.children].map((one) => document.importNode(one, true)));
    choose(-1);
    show(true);
  });
  search.addEventListener('keydown', (event) => {
    const last = options().length - 1;
    if (event.key === 'Escape' && !list.hidden) {
      event.preventDefault();
      show(false);
    } else if (event.key === 'ArrowDown' && last >= 0 && !list.hidden) {
      event.preventDefault();
      choose(chosen === last ? 0 : chosen + 1);
    } else if (event.key === 'ArrowUp' && last >= 0 && !list.hidden) {
      event.preventDefault();
      choose(chosen <= 0 ? last : chosen - 1);
    } else if (event.key === 'Enter' && !list.hidden && options()[chosen]) {
      event.preventDefault();
      options()[chosen]?.click();
    }
  });
  panel.addEventListener('focusout', ({ relatedTarget }) => {
    if (!(relatedTarget instanceof Node && panel.contains(relatedTarget))) show(false);
  });
  panel.addEventListener('toggle', (event) => {
    if ((event as ToggleEvent).newState === 'open') search.focus();
  });
}
document.addEventListener('keydown', (event) => {
  if (event.key.toLowerCase() !== 'k' || !(event.ctrlKey || event.metaKey)) return;
  const field = document.querySelector<HTMLInputElement>('[data-find]');
  if (!field) return;
  event.preventDefault();
  if (!field.checkVisibility()) field.closest<HTMLElement>('[popover]')?.showPopover();
  field.focus();
  field.select();
});
