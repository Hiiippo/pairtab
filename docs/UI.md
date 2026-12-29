# View layer

The approved design (hbrowser-panel, Phase 1) applied to the extension. Views decide nothing: every rule is enforced
again in the background. They talk to it only through `chrome.runtime.sendMessage`.

## Files

| file | what |
|---|---|
| `ui/tokens.css` | the design's tokens, verbatim |
| `ui/ui.css` | the design's product styles; used by the extension pages and, as text, by the page overlay's shadow root |
| `ui/icons/`, `ui/icons.ts` | the design's `ui-*`, `state-*`, logo and cursor |
| `icons/toolbar-*.png`, `icons/icon-*.png` | PNG exports of `toolbar-*.svg` and `app-icon.svg` |
| `ui/cards.ts`, `ui/view.ts` | what a request says (what, where, who) and the one renderer for it |
| `ui/panel.*`, `ui/approval.*`, `ui/blocked.*` | side panel, request window, blocked-site page |
| `ui/chatview.ts`, `ui/rich.ts` | the panel's chat view; the only renderer of agent text |
| `background/chat.ts` | conversations, and the one way a message leaves |
| `ui/gate.ts`, `ui/notice-text.ts` | the first-run notice (hbrowser-panel-v2); the service worker enforces it |
| `ui/settings.*` | plain settings page: site rules, development sites, the notice and Withdraw |
| `content/indicator.ts` | on the page: frame, cursor, target corners, Stop tab, information card, notices |
| `background/status.ts`, `background/indicator.ts` | toolbar icon, badge, tooltip, tab group labels; what each page shows |

## Messages

| message | from | effect |
|---|---|---|
| `hb-state` | extension pages | returns the state below |
| `hb-stop` `{sessionId?}` | any view, on-page Stop | stop one agent, or all |
| `hb-chat` `{action, agent, ...}` | the side panel page only | `send`, `retry`, `new`, `stop`, `answer`, `select`, `share` |
| `hb-resume` `{sessionId?}` | extension pages only | resume |
| `hb-answer` `{id, answer}` | extension pages only | answer a question; `continue` / `skip` for a sign-in |
| `hb-dismiss` `{sessionId}` | extension pages only | close a blocked-site note |
| `hb-settings-save` `{settings}` | extension pages only | `sitePolicy`, `siteRules`, `devSites` |
| `hb-notice` `{action}` | `accept`: the panel only; `later`, `withdraw`: extension pages | the first-run notice |

"Extension pages" never includes a tab an agent owns.

State: `state`, `connected`, `offline`, `stoppedAll`, `sessions[] {id, title, state, stopped, now, detail, blocked,
tabs[] {id, title, url, host, active}}`, `questions[] {id, kind, agent, sessionId, title, card, buttons}`,
`activity[] {time, session, icon, summary, ok, you}`, `settings`, `notice {version, accepted, at, later}`.

A side panel is `ui/panel.html?tab=<id>`: for it the state also has `share {shared, agent, host, why, canShare}`,
`elsewhere[]` (command requests waiting in other tabs' panels) and that tab's conversations. Its open port `hb-panel`
is what shares the tab; `background/panels.ts` holds this. A shared tab's group reads `PairTab · <agent> (shared)`.

States: `idle`, `working`, `waiting`, `reconnecting`, `stopped`, `error`. Tab group: `PairTab · <agent>` with `: needs
you`, `: reconnecting`, `: stopped` or `: error`; `✅ PairTab · <agent>` when the agent's turn is finished (not a panel
state: it is `idle` there); `✓ <agent>` when the session ended.

## Rules a new design must keep

- Never put an answer button (Allow, Deny, Continue, Skip) inside a controlled web page: the agent's own input could
  click it. Extension pages only. The on-page card says where to answer.
- The page overlay offers Stop, move, shrink and dismiss. It lives in a closed shadow root, is hidden from
  screenshots, and lets the agent's own clicks pass through it.
- No remote assets or fonts. Values from pages and agents are inserted as text, never HTML.
- Keep `data-action="stop|resume"`, `data-answer`, `data-session`, `body[data-state]` (the tests use them).
