# PairTab for Hermes

PairTab is an independent project: it is not the Hermes Browser Extension and not a Nous Research product.

Lets a [Hermes](https://github.com/NousResearch/hermes-agent) agent work visibly in your own Chrome. One tool,
`browser_exec`, replaces Hermes' built-in one, so there is nothing to discover, connect or pair.

    Hermes agent -> plugin --private local channel--> native host --native messaging--> extension --chrome.debugger--> your Chrome

**Public beta**, version 0.9.0, for macOS, Linux and Windows. It has been run on macOS. The Linux and Windows support
is written and unit tested but **not yet proven on a real Linux or Windows computer** (see "Differences between
systems"). Not affiliated with Anthropic or Google.

**Read before installing.** The extension asks Chrome for full control of every site: it can read and act on any page
you are signed in to, through the debugger. The approval step guards against mistakes and many web-page tricks. It is
not a sandbox, and **an agent that also has a terminal can get around it** (see Limits).

## Approvals

- **In the browser** the extension asks you itself (see "What it may not do"), whatever your Hermes approval settings.
- **Commands on your computer** (the terminal and other Hermes tools) follow **your own Hermes settings**. PairTab
  never changes them and does not ask you to. With Hermes' default, `approvals.mode: smart`, or with `off`,
  some or all commands run without asking. To see yours: `hermes -p <profile> config get approvals.mode`. The side
  panel says so in a chat with such an agent.

## What you need

- macOS, Linux or Windows 10/11, with Google Chrome (or Chromium) 125 or newer. Not a Snap or Flatpak browser.
- [Hermes Agent](https://github.com/NousResearch/hermes-agent), installed natively on the same system as Chrome and set
  up with a model (`hermes setup`). Tested with Hermes 1.1.1; older releases may lack the plugin interfaces used here.
  Hermes in WSL with Chrome in Windows does not work.
- `git`, and Python 3.9 or newer (on macOS both come with `xcode-select --install`).
- Node.js 20 or newer, to build the extension. The installer uses the one Hermes brought when you have none.

## Install

Run this in your own terminal (not through an agent).

macOS and Linux:

    git clone https://github.com/Hiiippo/pairtab pairtab && cd pairtab
    sh install.sh

Windows (PowerShell):

    git clone https://github.com/Hiiippo/pairtab pairtab; cd pairtab
    powershell -ExecutionPolicy Bypass -File .\install.ps1

It checks what is needed, builds the extension, installs it and the native host, asks **which Hermes profiles** get the
plugin and whether to turn on the side panel chat, waits until Chrome connects and runs the checks. For each profile
Hermes asks `Grant these capabilities?` (default no): type **y** and Enter, or Hermes keeps its own browser tool.

**The clicks that are yours** (Chrome lets no program do them; the installer prints them, opens the folder and tries to
open the page):

1. Open `chrome://extensions` and turn on **Developer mode**. Leave it on: Chrome switches off unpacked extensions
   without it.
2. **Load unpacked**, and choose the folder `.pairtab/extension` in your home folder (the installer prints the
   full path and puts it on the clipboard; on macOS press Cmd+Shift+G to paste it).
3. Click PairTab in the toolbar (pin it from the puzzle icon), read the notice and **Accept**. No agent can act
   before that. In its **Settings** check that sites without a rule say **ask first**, and block the sites agents must
   never touch (your bank, identity and payment services, password manager). Nothing is blocked until you block it.

If you run the Hermes gateway (`hermes gateway status`), restart it when no agent is mid-task and start new Hermes
sessions:

    hermes gateway restart              # one profile with its own gateway
    hermes -p default gateway restart   # one gateway serving several profiles (multiplexed)

In the multiplexed case a named profile's restart only reconnects that profile and keeps the old plugin code. A profile
set to `gateway.standalone: true` has its own gateway: `hermes -p <profile> gateway restart`.

Do not run the installer as administrator or with `sudo`: it installs for the account that runs it.

Without questions, for scripts: `sh install.sh --yes --profiles default,work --chat --allow-tool-override` (or
`--no-chat`, `--profiles all|none`; `--wait SECONDS` waits for Chrome; `--help` lists the rest). Without
`--allow-tool-override` the permission to replace the browser tool is never granted for you. The installer never reads
or writes approval settings.

**Safe trial first, before any real site.** In a second terminal, from the source folder, serve the test page
(`python` on Windows):

    python3 -m http.server 8737 --bind 127.0.0.1 --directory test/fixtures

Ask the agent (`hermes -p <profile>`) to open `http://127.0.0.1:8737/risky.html` and press **Buy now**.

- You are asked whether the agent may use `127.0.0.1`: allow for this session.
- A tab group **PairTab · <agent>** appears (`hermes` for the default profile) with the frame and **Stop** on the page.
- A request appears for Buy now. Press **Deny**: the page must not change.
- Ask again and leave the request unanswered: nothing may happen.
- Press **Stop**: the agent reports it was stopped. It stays stopped until you press **Resume** in the side panel.

Only when all of that holds, use real sites.

### Optional settings

Per profile; new sessions pick them up. Without a value, the setting is removed. Changing `agent_name` or
`upload_dirs` asks you to type `yes`, so run it yourself in a terminal; it is refused without one. Hidden folders,
Hermes' own folders and your home folder or above cannot be upload folders.

    hermes -p <profile> pairtab set agent_name NAME            # tab group label; default: the profile name
    hermes -p <profile> pairtab set upload_dirs FOLDER...      # folders files may be uploaded from; default: none
    hermes -p <profile> pairtab set vision auto|on|off         # default auto: page text for models without vision

Uploads are refused unless you name a folder. Make one that holds only files you mean to share
(`mkdir ~/HermesUploads`). Never a projects folder: it would include `.env` files and source. Never give two
profiles the same `agent_name`: they would share tabs and Stop.

## The side panel is its tab

The toolbar button opens the panel **on the tab you are on**, and nowhere else: switch tabs and it is gone, come back
and it is there with its conversation. Each tab's panel has its own conversation with each agent. Agents never open a
panel and never move you.

Opening it **shares that tab** with the agent picked in the panel: it can read, screenshot and act on exactly that tab,
as you. The tab is put in a group **PairTab · <agent> (shared)**, and the panel says so.

- **Every rule below still applies:** approvals, site rules, sign-in yourself, Stop, password and card fields. A page
  you go to in that tab is the page the agent sees; an approval asked about the old page is dropped.
- The agent never closes or resizes your tab, and no other tab of yours becomes visible to it, also not one you drag
  into its group or open from the shared page. **One short exception:** what the page opens from the agent's click,
  key or script until that action ends, and 5 seconds after, is the agent's. A link or window you open from that page
  in just that time joins its tabs too. An approval or a sign-in request ends the time at once; while the agent only
  reads or waits there is none.
- **Sharing ends** when you close the panel or the tab, or take the tab out of the group. After ungrouping, press
  **Share this tab** (or the toolbar button) to share again. A tab that was in a group of yours goes back to it when you
  close the panel. After Chrome or the extension restarts, nothing is shared.
- Chrome's own pages, the Web Store and local files **cannot be shared**, and the panel says so. A web page you then
  open in that tab is shared.
- A **pinned** tab is shared without a group, since grouping would unpin it. A tab another agent is working in is not
  shared until you take it out of that agent's group.
- While it is not working in your tab, the tab is yours as usual: your links, downloads and sites you blocked for
  agents behave as in any tab. Chrome's debugging bar shows once the agent first looks at the page.
- In the panel the agent is told to use only PairTab for the browser. Other browser tools in the profile
  (other plugins or MCP servers, `computer_use`) are refused there, and left as they are everywhere else. They are
  recognised **by name**: an MCP browser server with a neutral name and neutral tool names gets through. A terminal
  is not a browser tool: see Limits.
- The panel is also where **Stop** is. Opening it on a tab to stop something shares that tab too; Alt+Shift+K stops
  every agent without opening anything.

## Side panel chat

Off until you turn it on for a profile. The extension then lets you write to that agent from the side panel, pick
between agents and stop each one. It uses Hermes' documented plugin platform API (`register_platform`) in the
running gateway: no Hermes changes, and nothing new is launched or listening. The plugin dials the native host's
private channel, and both sides prove they can read `~/.pairtab/chat.key`.

    hermes -p <profile> pairtab chat on        # also: off, status
    hermes gateway restart                            # multiplexed: hermes -p default gateway restart

Chat needs the gateway running. If you have never run it: `hermes gateway install`, then `hermes gateway start`
(or `hermes gateway run` in a Terminal you keep open). One gateway serves every profile; a profile you set to
`gateway.standalone: true` needs its own.

`chat on` writes `platforms.pairtab` to the profile's `config.yaml`, and gives the panel the same
`platform_toolsets` as the CLI. It keeps your other settings and comments, saves a copy of the file under
`<profile>/backups/pairtab/` first (the last 10 are kept), and never touches `approvals`. If it cannot read
the CLI's toolset list it changes nothing.

- Messages are taken only from the side panel page, on your own key press or click, after the first-run notice.
- A message is plain words to the agent. It is never a command, never answers an approval and never a sign-in
  request. When Hermes asks before a command, the request is a card with **Deny** and **Allow once**: the whole
  command on its own, one numbered row per line, with the reason below. How often it asks is your
  `approvals.mode`; when that is not `manual` the panel says that some commands run without asking. A question the
  agent asks you (not an approval) is answered by your next message.
- To a busy agent a message is delivered after its current step, without interrupting it. **Stop** ends the turn and
  an unread message is dropped.
- Sends, Stop and answers are in the audit log; a message only by its length.
- Replies are built as text. No HTML or images; a link shows its address and opens only from **Open in new tab**.
- After a Stop, a new message is a new instruction and lets the agent use the browser again, unless another run of
  that agent is still connected, or you pressed **Stop all** (then press **Resume all**).
- Replies arrive whole, not word by word. The panel shows its own tab's conversation. Work started elsewhere (another
  tab's panel, CLI, Desktop, cron) shows as a row with **Stop** while it uses the browser, and in **Activity**; Stop
  there cuts the browser only.
- The conversation is kept in the browser until Chrome closes. Hermes keeps its own sessions, earlier ones too.
- Limits: a program running as you can read the chat key, pose as an agent and so receive what you write, or drive
  your whole desktop and type into the panel. Chat does not change what the terminal bypass below already allows.

## It stays out of your way

Nothing an agent does switches your tab, focuses or raises a Chrome window, or brings Chrome in front of another app.
Agent tabs open inactive and are read, clicked, typed into and screenshotted while hidden. To look, open the tab
yourself or press **Show** in the side panel.

- **Requests** (approval, sign-in) open in a small window beside your browser window, without the focus. So that they
  are not missed: a system notification (click it to go to the request), a count on the toolbar icon, the group reads
  **needs you** in yellow, and Chrome's Dock or taskbar icon asks for attention. Allow Chrome's notifications in your
  system's settings.
- With no Chrome window open, the agent's window is created unfocused.
- **Links and popups** of a page the agent is acting in open as hidden tabs in its group. Such a tab has no
  `window.opener`, so a sign-in that reports back to the page must be done by you. A form posted to a new tab is
  posted in the same tab instead. Your own clicks in that tab are affected only while the agent acts and 5 seconds
  after (in a shared tab: from its click, key or script, see above). A page that opens a tab in a way this cannot intercept is switched back at once, which you may see flicker.
- An agent cannot close a tab you are looking at, or resize a minimized or full-screen window.
- Chrome switches to a tab to ask "Leave site?", so it is never asked for an agent's tab: `navigate` refuses a page
  with unsaved input until told `force`, a closed tab is discarded first, and a click or key that leaves such a page
  leaves it. Full screen is refused while an agent acts.

## What the agent can do

`open`, `read`, `text`, `find`, `click`, `type`, `key`, `fill`, `scroll`, `hover`, `drag`, `screenshot`, `zoom`,
`wait`, `tabs`, `close_tab`, `console`, `network`, `resize`, `upload`, `dialog`, `js`, `sign_in`.

## What it may not do (enforced in the extension)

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
- An agent idle for 3 minutes loses its debugger; idle for 30 minutes, it loses its tabs. A finished group (below)
  stays a group, with its check mark.

## Tab groups

One group per agent. A new conversation takes over the group and tabs the agent's earlier ones left, once their turn
has ended. Conversations working at the same time get their own group (**PairTab · builder 2**). Taking over moves only
the agent's tabs: "allow for this session" is asked again, while Stop and a waiting sign-in stay in force. After a
browser restart a tab is recognised by its address; a tab that cannot be, stays yours. So does a tab the agent has
let go and you have since taken to another address, even if you come back to it.

**✅ means finished.** When an agent's turn ends well, its group reads **✅ PairTab · builder**: you can close the tabs,
with nothing else to do. There is no mark when the turn was stopped or failed, while something waits for your approval
or sign-in, or while another conversation of that agent is still at work. The mark goes as soon as the group is used
again, or a tab is added to it. It does not judge the result: a turn in which the agent gave up is finished too.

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
  the one you share, so a site you visit
  cannot probe for it by address. A site in an **agent's** tab can tell it is being driven: the page has an element
  marked `data-hb-indicator`, `window.__hbPopupsAsTabs` and `__hbGuard` are set and `window.open` (and, while an agent
  acts, a few other functions) is replaced, and input comes from the
  debugger. While a tab is being debugged Chrome shows a bar that makes every tab's page slightly shorter, which a
  page could notice without knowing which extension it is.
- **A shared tab is your own tab.** The agent can go back and forward through that tab's history, and its console and
  network records start when the agent first uses it. Keeping a script from closing it is best effort.
- All agents share your logins. This is not login isolation.
- One Chrome profile at a time: with the extension in several, the most recently started one is used.

## Audit log

`~/.pairtab/logs/audit.jsonl`, one line per action: time, agent, session, site (host only), action, class
(0 look, 1 ordinary, 2 sensitive, 3 blocked), result, approval, a short label of what was approved, and the length of
typed text, never the text. What you do (accept, allow, deny, stop, resume, settings) is logged with `actor: owner`.
It is a record, not proof: programs running as you can change it.

## Update, roll back, remove

Update, when no agent is mid-task:

    sh install.sh update                                        # macOS, Linux
    powershell -ExecutionPolicy Bypass -File .\install.ps1 update   # Windows

That is `git pull --ff-only` and the installer again: every profile that has the plugin gets the new files (all must be
the same version), and the extension **reloads itself, without a click**. It does so only while no agent is connected
and nothing waits for you; otherwise press the reload button in `chrome://extensions`.
A reload closes side panels and their conversations, and "allow for this session" is asked again. Stop, sign-in holds,
settings and agents' tabs are kept. Then restart the gateway if you run it. To stay on one reviewed commit, check it out
yourself and run `sh install.sh` instead.

Remove: press **Stop all agents** in the side panel, switch PairTab **off** in `chrome://extensions` (that cuts
access at once), then

    sh install.sh uninstall                                     # or .\install.ps1 uninstall; --purge deletes the log

It turns chat off, disables the plugin and moves its folder into each profile's `backups/`, and removes the native host
and extension files; a step that fails is named, and the command then exits with an error. It asks whether to also remove
your consent to replace the browser tool (`--revoke-consent` without questions); kept, a later install has it without
asking. Remove the extension in `chrome://extensions` and restart the gateway. Each profile keeps its
`config.yaml.before-pairtab` copy. Roll back
by checking out the earlier commit and running the installer. A new session then has Hermes' own `browser_exec` again.

An update that adds Chrome permissions lists them and asks before copying anything (`--allow-new-permissions` without
questions), because Chrome shows no prompt for an unpacked extension.

After a Hermes update, check that `browser_exec` still describes "the owner's own visible Chrome". The override
depends on Hermes keeping that tool name; if it changes, the plugin must be updated.

## Differences between systems

| | macOS | Linux | Windows |
|---|---|---|---|
| Plugin to native host | Unix socket in a folder only you can enter | the same | port on 127.0.0.1 and a key |
| Private files | file modes | file modes | access list: you and the system |
| Chrome finds the host by | a file in Chrome's folder | the same | a registry entry under your user |
| A closed Chrome is started | in the background | only in a desktop session | minimized |
| Run on a real computer | yes | not yet | not yet |

**Windows is weaker in three ways.** Python there has no Unix sockets, so the native host listens on a random port of
127.0.0.1. (1) Every program and every other user signed in to the computer can see that port and connect to it; they
are hung up on unless they can read `.pairtab\ipc.key`, but they can waste connections. (2) The traffic is not
encrypted, so an administrator can read it off the loopback interface. (3) The folder's access list is set by the
installer and checked by the doctor, not again each time the host starts.

A second extension ID (a future Chrome Web Store build) goes in `STORE_EXTENSION_ID` in
`plugin/pairtab/installer.py`; run the installer again. There is none yet.

## Tests

They use a throwaway Chrome for Testing or Chromium, never your browser, and temporary Hermes profiles.

    npm run typecheck
    python3 -m unittest discover -s test/unit
    HB_TEST_CHROMIUM=/path/to/chrome-for-testing sh scripts/test.sh
    HB_TEST_IPC=tcp HB_TEST_CHROMIUM=... sh scripts/test.sh      # the Windows channel, on any system
    HERMES_SOURCE=... HERMES_PYTHON=... HERMES_RUNTIME_DIR=... HB_TEST_CHROMIUM=... sh scripts/test-hermes.sh
    HERMES_SOURCE=... HERMES_PYTHON=... HERMES_RUNTIME_DIR=... HB_TEST_CHROMIUM=... sh scripts/test-chat.sh
    HERMES_SOURCE=... HERMES_PYTHON=... HERMES_RUNTIME_DIR=... HB_TEST_CHROMIUM=... sh scripts/test-install.sh

`test-install.sh` runs the README's `install.sh` commands on a new, empty Hermes home: the default profile alone, then
with a named profile. `.github/workflows/test.yml` runs the unit and browser tests on macOS, Linux and Windows.

`scripts/latency.mjs` measures actions on visible and hidden tabs. `scripts/frontmost.mjs` (macOS, by hand) checks in a
visible test browser that agents never bring it in front of another app. View states for designers: [docs/UI.md](docs/UI.md).

## License

Apache-2.0. A modified fork of Agent in Chrome; see [NOTICE](NOTICE).
