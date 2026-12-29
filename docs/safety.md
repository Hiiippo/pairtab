# Safety and limits

**Read before installing.** The extension asks Chrome for full control of every site: it can read and act on any page
you are signed in to, through the debugger. The approval step guards against mistakes and many web-page tricks. It is
not a sandbox, and **an agent that also has a terminal can get around it** (see [Limits](#limits-you-should-know)).

## Approvals

- **In the browser** the extension asks you itself (see [What it may not do](#what-it-may-not-do)), whatever your
  Hermes approval settings.
- **Commands on your computer** (the terminal and other Hermes tools) follow **your own Hermes settings**. PairTab
  never changes them and does not ask you to. With Hermes' default, `approvals.mode: smart`, or with `off`,
  some or all commands run without asking. To see yours: `hermes -p <profile> config get approvals.mode`. The side
  panel says so in a chat with such an agent.

## What it may not do

These are enforced in the extension.

- **Nothing before you accept the first-run notice.** It is asked again when its meaning changes. Read it again, or
  withdraw, in the extension's Settings; withdrawing lets every agent tab go.
- **Only you approve** (every time, in an extension window or the side panel): actions recognised as buying, paying,
  sending, publishing, deleting, account and permission changes; uploads; downloads. There is no agent flag or
  setting to skip it. The check is made on the element that will receive the input, directly before the input, and
  again after you answer. Unattended runs (cron, `-q`) never wait: they get "needs owner" and carry on.
- **New sites are asked about** once per session. This is the default. In Settings you may choose "allow" for all
  sites: agents then use every site you are signed in to, except those you block, without asking first. Sensitive
  actions are still asked about, as far as they are recognised.
- **Unclear means no.** A sensitive action is refused without a question when what would receive it cannot be read
  (some frames), or when another control has the same name and its row or card reads the same. Typing letters into a
  list with a sensitive choice is refused; agents must set the value with `fill`, which asks about that choice.
- **The question says which item**: the words of its row or card, the file names or alt texts of its pictures and the
  values in its fields. If any of those, or the hidden fields of its form, change while you decide, nothing happens.
- **Never:** typing into password, payment card, security-code or one-time-code fields it recognises; browser and
  extension pages and local files; sites you block in Settings. **There is no built-in block list.**
- **Sign in yourself:** when an agent asks (`sign_in`) or tries to type into such a field, you get a request. Until you
  press Continue or Skip, that tab (and any popup it opens) has no debugger and no page script of ours: no reading,
  screenshots, console or network capture, scripts or input. Other tabs on the same site are not held.
- **JavaScript** only on localhost and development sites you list, and never on a page with such a field.
- **Your tabs** are off limits, except the one whose panel you have open. Drag one into an agent's group to share it;
  drag it out to take it back.
- **Stop:** on the page, in the side panel, Alt+Shift+K, or Cancel on Chrome's debugging bar. It stops every
  conversation of that agent and lasts until you press **Resume** in the side panel.
- An agent idle for 3 minutes loses its debugger; idle for 30 minutes, it loses its tabs. A
  [finished group](using.md#tab-groups) stays a group, with its check mark.

## Limits you should know

- **Terminal bypass.** An agent with terminal access runs as your user. It can talk to the native host, edit the
  installed extension, the plugin or the audit log, or read Chrome's files and your cookies. No rule here contains an
  agent that has a shell. The host accepts any program of your user; agent names are attribution, not proof.
- Sensitive actions are recognised by labels and field types (English, some Spanish and Danish). Unusual wording,
  icon-only buttons, a link that acts when merely opened, or an app's keyboard shortcut (access keys included) can
  slip through. A page written to hide what a button does can label it anything.
- A page can still change in the instant between the last check and the input, which then reaches what is there by
  then. The last check is that the element which was judged is still at that point, or still has the focus.
- A drag starts and ends in the same frame, with nothing of another frame over either end; otherwise it is refused
  before anything is pressed.
- A click, drag or hover counts only when the page saw it arrive. A page that swallows its own events, a frame that
  cannot be read and a press on a plain scrollbar are reported as failed although they may have taken effect.
  Nothing is pressed a second time.
- A button whose neighbouring text keeps changing (a timer, say) is refused as changed every time.
- JavaScript on localhost and the development sites you list is not held for approval: a script can press any button
  there.
- Hidden text is left out of what the agent reads when it is transparent, tiny, clipped or off the page. Text in the
  background's colour or behind another element is not detected.
- While an agent has tabs, a download that cannot be tied to one of your tabs is held for you, which can include one
  you started yourself from the address bar.
- Screenshots and page text go to your model provider and Hermes history. Password values are masked in page text;
  whatever else is visible is not.
- **Detection.** The extension exposes no file to websites and runs nothing in your own tabs unless an agent works in
  the one you share, so a site you visit cannot probe for it by address. A site in an **agent's** tab can tell it is
  being driven: the page has an element marked `data-hb-indicator`, `window.__hbPopupsAsTabs` and `__hbGuard` are set
  and `window.open` (and, while an agent acts, a few other functions) is replaced, and input comes from the debugger.
  While a tab is being debugged Chrome shows a bar that makes every tab's page slightly shorter, which a page could
  notice without knowing which extension it is.
- **A shared tab is your own tab.** The agent can go back and forward through that tab's history, and its console and
  network records start when the agent first uses it. Keeping a script from closing it is best effort.
- All agents share your logins. This is not login isolation.
- One Chrome profile at a time: with the extension in several, the most recently started one is used.

## Audit log

`~/.pairtab/logs/audit.jsonl`, one line per action: time, agent, session, site (host only), action, class
(0 look, 1 ordinary, 2 sensitive, 3 blocked), result, approval, a short label of what was approved, and the length of
typed text, never the text. What you do (accept, allow, deny, stop, resume, settings) is logged with `actor: owner`.
It is a record, not proof: programs running as you can change it.
