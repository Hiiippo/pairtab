// Agent text is untrusted. It is built with createElement and textContent only: paragraphs, bold,
// lists, quotes, code and http(s) links. No HTML, no images, no previews, and no link opens until
// the owner has seen the whole address and pressed "Open in new tab".

import { el } from './view';

/** Invisible and direction-changing characters. */
const BIDI = /[\u061C\u200B\u200E\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g;

export function safeURL(raw: string): URL | null {
  try {
    const u = new URL(raw);
    return /^https?:$/.test(u.protocol) && !u.username && !u.password ? u : null;
  } catch {
    return null;
  }
}

function press(button: HTMLElement, say: (s: string) => void, text: string): void {
  const name = button.textContent ?? '';
  const show = (s: string) => {
    button.textContent = s;
    say(s);
    setTimeout(() => { button.textContent = name; }, 2000);
  };
  void navigator.clipboard.writeText(text).then(() => show('Copied'), () => show('Couldn’t copy'));
}

function copyButton(label: string, cls: string, text: string, say: (s: string) => void): HTMLElement {
  const b = el('button', { type: 'button', class: cls }, label);
  b.addEventListener('click', () => press(b, say, text));
  return b;
}

/** Shows the address under the link's paragraph; only the button there opens it. */
function link(label: string, url: string, say: (s: string) => void): HTMLElement {
  // A span, not an <a>: a middle click or a drag would skip the address check.
  const a = el('span', { class: 'lnk', role: 'button', tabindex: '0', 'aria-expanded': 'false' }, label);
  let box: HTMLElement | undefined;
  const close = () => {
    box?.remove();
    box = undefined;
    a.setAttribute('aria-expanded', 'false');
    a.focus({ preventScroll: true });
  };
  a.addEventListener('click', () => {
    if (box)
      return close();
    const open = el('button', { type: 'button', class: 'btn', 'data-link': 'open' }, 'Open in new tab');
    open.addEventListener('click', event => {
      const checked = safeURL(url);
      if (event.isTrusted && checked)
        void chrome.tabs.create({ url: checked.href });
    });
    box = el('div', { class: 'lnk-box' }, el('code', {}, url), el('div', {}, open, copyButton('Copy address', 'btn', url, say)));
    box.addEventListener('keydown', event => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        close();
      }
    });
    const at = a.closest('li, p')!;
    if (at.matches('li'))
      at.append(box);
    else
      at.after(box);
    a.setAttribute('aria-expanded', 'true');
    open.focus({ preventScroll: true });
    box.scrollIntoView({ block: 'nearest' });
  });
  a.addEventListener('keydown', event => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      a.click();
    }
  });
  return a;
}

function inline(parent: HTMLElement, text: string, say: (s: string) => void): void {
  const re = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|!?\[([^\]\n]{1,300})\]\(([^)\s]{1,4000})\)|(https?:\/\/[^\s<>"'`]+)/g;
  let at = 0;
  let x: RegExpExecArray | null;
  while ((x = re.exec(text))) {
    let raw = x[0];
    let href = x[4] ?? x[5];
    if (x[5]) {
      const tail = /[.,;:!?)\]]+$/.exec(raw);
      if (tail) {
        raw = href = raw.slice(0, -tail[0].length);
        re.lastIndex -= tail[0].length;
      }
    }
    parent.append(text.slice(at, x.index));
    at = x.index + raw.length;
    if (x[1]) {
      parent.append(el('code', {}, x[1]));
    } else if (x[2]) {
      parent.append(el('strong', {}, x[2]));
    } else {
      const u = safeURL(href);
      if (!u) {
        parent.append(raw); // javascript:, data:, file: and the like stay as text
        continue;
      }
      parent.append(link(x[3] || u.href, u.href, say));
      if (x[3])
        parent.append(el('span', { class: 'lnk-host' }, ` (${u.hostname})`)); // the label can't hide where it goes
    }
  }
  parent.append(text.slice(at));
}

const FENCE = /^\s*```\s*(\S*)/, ITEM = /^\s*(?:[-*•]|(\d{1,9})[.)])\s+(.*)$/, QUOTE = /^\s*>\s?(.*)$/, HEAD = /^#{1,6}\s+(.*)$/;

export function rich(source: string, say: (s: string) => void): DocumentFragment {
  const out = document.createDocumentFragment();
  const lines = source.replace(/\r/g, '').replace(BIDI, '').split('\n');
  let i = 0;
  let x: RegExpExecArray | null;
  while (i < lines.length) {
    if (!lines[i].trim()) {
      i++;
    } else if ((x = FENCE.exec(lines[i]))) {
      const code: string[] = [];
      for (i++; i < lines.length && !/^\s*```\s*$/.test(lines[i]); i++)
        code.push(lines[i]);
      i++;
      out.append(el('div', { class: 'code' },
        el('div', { class: 'code-top' }, el('span', {}, x[1].slice(0, 24) || 'Code'), copyButton('Copy', 'btn sm', code.join('\n'), say)),
        el('pre', {}, el('code', {}, code.join('\n')))));
    } else if ((x = ITEM.exec(lines[i]))) {
      const numbered = !!x[1];
      const list = el(numbered ? 'ol' : 'ul', numbered ? { start: x[1] } : {});
      while (i < lines.length && (x = ITEM.exec(lines[i])) && !!x[1] === numbered) {
        const li = el('li');
        inline(li, x[2], say);
        list.append(li);
        i++;
      }
      out.append(list);
    } else if (QUOTE.test(lines[i])) { // words from a page: plain text, never clickable
      const quoted: string[] = [];
      while (i < lines.length && (x = QUOTE.exec(lines[i]))) {
        quoted.push(x[1]);
        i++;
      }
      out.append(el('blockquote', {}, quoted.join('\n')));
    } else if ((x = HEAD.exec(lines[i]))) {
      out.append(el('p', {}, el('strong', {}, x[1])));
      i++;
    } else {
      const para: string[] = [];
      do para.push(lines[i++]);
      while (i < lines.length && lines[i].trim() && ![FENCE, ITEM, QUOTE, HEAD].some(r => r.test(lines[i])));
      const p = el('p');
      inline(p, para.join('\n'), say);
      out.append(p);
    }
  }
  return out;
}
