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
  sending, publishing, deleting or removing, account and permission changes; uploads; downloads; and pasting your
  clipboard with a paste key. There is no agent flag or setting to skip it. The check is made on the element that will
  receive the input, directly before the input, and again after you answer. A control in a dialog or popover is also
  judged by what it says (a Cancel or Close button only when the dialog uses that same word); if there is too much in
  it to read through, you are asked. Unattended runs (cron, `-q`) never wait: they get "needs owner"
  and carry on.
- **New sites are asked about** once per session. This is the default. In Settings you may choose "allow" for all
  sites: agents then use every site you are signed in to, except those you block, without asking first. Sensitive
  actions are still asked about, as far as they are recognised. When a link or redirect leads to a site not yet
  allowed, the request for the page has already been sent; the agent gets the site's name, but no title, path or
  content until you say yes. The tab's page is checked again at every read and before every press or key.
- **The question is about the tab's page, not about frames in it.** A page you allowed may hold frames from other
  sites, also from sites you were never asked about. The agent reads them and can act in them without a further
  question (sensitive actions are still asked about). To keep a site out entirely, **block it**.
- **Unclear means no.** A sensitive action is refused without a question when what would receive it cannot be read
  (some frames), or when another control has the same name and its row or card reads the same. Typing letters into a
  list with a sensitive choice is refused; agents must set the value with `fill`, which asks about that choice.
- **The question says which item**: the words of its row or card, the file names or alt texts of its pictures and the
  values in its fields. If any of those, or the hidden fields of its form, change while you decide, nothing happens.
- **Never:** typing into password, payment card, security-code or one-time-code fields it recognises; browser and
  extension pages and local files; sites you block in Settings. **There is no built-in block list.**
- **Blocked sites:** agent tabs cannot open them, and every request those tabs make to a blocked domain is refused
  (also pictures, scripts and fetches from other pages).
- **Rules for a path** (`https://site/admin`): the tab's address and every frame's are checked before anything is read
  from it or sent to it, and a page loaded from a blocked address stays blocked if it changes the address it shows.
  While a tab shows a blocked frame there are also no screenshots, console messages or scripts there, and a tab whose
  frames keep loading blocked addresses gets no screenshots. Console messages and requests that came from a blocked
  page or frame are not shown, also afterwards; dialog words are withheld while the tab holds one. The request itself
  is only refused when the address is written plainly. Other spellings are matched as most
  servers read them, but **servers differ**: some read spellings as the same page that are not matched here. A rule
  holds for the scheme written in it only: one for `https://` does not cover `http://`. **If it matters, block the
  whole domain.**
- **Sign in yourself:** when an agent asks (`sign_in`) or tries to type into such a field, you get a request. Until you
  press Continue or Skip, that tab (and any popup it opens) has no debugger and no page script of ours: no reading,
  screenshots, console or network capture, scripts or input. Other tabs on the same site are not held.
- **JavaScript** only on localhost and development sites you list, never while a frame in the tab has such a field, and
  only in the document that was checked: if the tab has gone elsewhere, the script does not run. This is a check of
  what is there when the script starts, not a wall around passwords (see below).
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
- Sensitive actions are recognised by labels, dialog text and field types. The words are English, with some Spanish
  and Danish; **other languages, German and French among them, are not recognised.** Unusual wording, icon-only
  buttons, a box that acts as a dialog without being marked as one, a link that acts when merely opened, or an app's
  keyboard shortcut (access keys included) can slip through. A page written to hide what a button does can label it
  anything.
- A page can still change in the instant between the last check and the input, which then reaches what is there by
  then. The last check is that the element which was judged is still at that point, or still has the focus.
- A drag starts and ends in the same frame, with nothing of another frame over either end; otherwise it is refused
  before anything is pressed.
- An `<object>` or `<embed>` is only used when the page inside it can be checked. One that shows a plain picture, or
  is still loading, gets no input: nothing shows for certain that it holds no page.
- A click, drag or hover counts only when the page saw it arrive. A page that swallows its own events, a frame that
  cannot be read and a press on a plain scrollbar are reported as failed although they may have taken effect.
  Nothing is pressed a second time.
- A button whose neighbouring text keeps changing (a timer, say) is refused as changed every time.
- JavaScript on localhost and the development sites you list is not held for approval. A script there can read the
  page and press any button, send what it reads to any site you have not blocked and take the tab there without a
  question, and read your clipboard if you have allowed that site to. Requests made by a site's service or shared
  worker, and WebRTC connections, are not covered by block rules. To turn scripts off for a site, take it off the list;
  localhost is always on it.
- **What a script can still read.** A page shares access with the rest of its own site. A script on a development site
  can load another page of that site itself, in a frame or with a request, and read it: **passwords filled in anywhere
  on that site**, and paths you have blocked, included. It can also read the site's cookies (those not hidden from
  scripts) and stored data. List a site for JavaScript only if the agent may see all of it.
- **Clipboard.** Paste keys are asked about each time. A page or a script that you have allowed to read the clipboard
  can do so without them, and an agent's copy or cut replaces what is on your clipboard without asking.
- A page can remove or hide the frame and **Stop** on it. You are told when it removes them. Stop in the side panel,
  Alt+Shift+K and Chrome's debugging bar do not depend on the page.
- Hidden text is left out of what the agent reads when it is transparent, tiny, clipped or off the page. Text in the
  background's colour or behind another element is not detected, and labels meant for screen readers (`aria-label`,
  picture descriptions) are read although you do not see them.
- While an agent has tabs, a download that cannot be tied to one of your tabs is held for you, which can include one
  you started yourself from the address bar, or from a site an agent's page holds a frame of.
- **How a download is held.** Until you answer, it is not saved under its name. Chrome waits at most 15 seconds for an
  extension, so for the first 10 seconds its bytes may sit in a temporary file in your download folder. Then the
  download is cancelled and that file removed. If you **Allow** later, PairTab asks for the same address again: you get
  what the server gives then, and a file that came from a form, a one-time link or a page that has since thrown it away
  may not be available any more. You are told when nothing could be saved. **Deny**, Stop or no answer leaves nothing.
- **When holding fails.** If Chrome stops waiting before PairTab has acted (the computer or the extension stalls, or
  the extension restarts), the file is finished under its name. PairTab then removes it unless you had allowed it,
  and says it was not held; until then it could be opened. If PairTab is disabled or removed during those seconds,
  the file stays. If Chrome crashes then, a temporary file can be left in the download folder.
- While an agent has tabs, a download that another extension starts with a file name of its own choosing may be saved
  under Chrome's default name instead. This is how Chrome treats any extension that holds downloads.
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
It is a record, not proof: programs running as you can change it. If it cannot be written (a full disk, say), agents
go on working **without being logged**, and the side panel says so.
