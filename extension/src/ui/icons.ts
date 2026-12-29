// The design's own icons. Static files from this repo, never page or agent data.

import cursor from './icons/agent-cursor.svg';
import logo from './icons/logo.svg';
import error from './icons/state-error.svg';
import idle from './icons/state-idle.svg';
import reconnecting from './icons/state-reconnecting.svg';
import stopped from './icons/state-stopped.svg';
import waiting from './icons/state-waiting.svg';
import working from './icons/state-working.svg';
import alert from './icons/ui-alert.svg';
import allow from './icons/ui-allow.svg';
import activity from './icons/ui-activity.svg';
import chat from './icons/ui-chat.svg';
import fresh from './icons/ui-new.svg';
import reply from './icons/ui-reply.svg';
import blocked from './icons/ui-blocked.svg';
import card from './icons/ui-card.svg';
import choose from './icons/ui-choose.svg';
import click from './icons/ui-click.svg';
import del from './icons/ui-delete.svg';
import deny from './icons/ui-deny.svg';
import expand from './icons/ui-expand.svg';
import link from './icons/ui-link.svg';
import lock from './icons/ui-lock.svg';
import move from './icons/ui-move.svg';
import navigate from './icons/ui-navigate.svg';
import person from './icons/ui-person.svg';
import read from './icons/ui-read.svg';
import send from './icons/ui-send.svg';
import shrink from './icons/ui-shrink.svg';
import stop from './icons/ui-stop.svg';
import submit from './icons/ui-submit.svg';
import type_ from './icons/ui-type.svg';
import upload from './icons/ui-upload.svg';

const ICONS = {
  'state-error': error, 'state-idle': idle, 'state-reconnecting': reconnecting, 'state-stopped': stopped, 'state-waiting': waiting, 'state-working': working,
  activity, chat, new: fresh, reply,
  alert, allow, blocked, card, choose, click, delete: del, deny, expand, link, lock, move, navigate, person, read, send, shrink, stop, submit, type: type_, upload,
};
export type IconName = keyof typeof ICONS;

function parse(svg: string): SVGElement {
  const holder = document.createElement('div');
  holder.innerHTML = svg;
  const node = holder.firstElementChild as SVGElement;
  node.querySelector('title')?.remove();
  node.setAttribute('aria-hidden', 'true');
  node.setAttribute('focusable', 'false');
  return node;
}

export function icon(name: IconName, size = 16): SVGElement {
  const node = parse(ICONS[name] ?? ICONS.alert);
  node.setAttribute('class', 'od-icon');
  node.style.setProperty('--od-icon-size', `${size}px`);
  return node;
}

export function logoMark(): SVGElement {
  const node = parse(logo);
  node.setAttribute('class', 'p-logo');
  return node;
}

export const agentCursor = (): SVGElement => parse(cursor);
