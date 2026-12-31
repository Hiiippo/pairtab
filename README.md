<p align="center">
  <img src="extension/icons/icon-128.png" width="96" height="96" alt="PairTab icon">
</p>

<h1 align="center">PairTab for Hermes</h1>

<p align="center">
  <b>Let your Hermes agent work visibly in your own Chrome, and ask you before it does what matters.</b>
</p>

<p align="center">
  <a href="https://github.com/Hiiippo/pairtab/actions/workflows/test.yml"><img src="https://github.com/Hiiippo/pairtab/actions/workflows/test.yml/badge.svg?branch=main" alt="test workflow"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/licence-Apache--2.0-blue" alt="Licence: Apache-2.0"></a>
  <a href="docs/install.md#differences-between-systems"><img src="https://img.shields.io/badge/platforms-macOS%20%7C%20Linux%20%7C%20Windows-lightgrey" alt="Platforms: macOS, Linux, Windows (Linux not yet tried on a real desktop)"></a>
  <img src="https://img.shields.io/badge/status-public%20beta-orange" alt="Status: public beta">
</p>

<p align="center">
  <a href="#install"><b>Install</b></a> ·
  <a href="docs/using.md">Using PairTab</a> ·
  <a href="docs/safety.md">Safety and limits</a>
</p>

<p align="center">
  <img src="docs/media/demo.gif" width="1000" alt="PairTab's side panel opens on a lunch order page. The owner asks for 6 vegetable wraps, allows the site, watches the agent's cursor fill in the form, then allows the Place order click once.">
</p>

<p align="center"><sub>The real extension on a local demo page, with a <b>scripted test model, not a real AI model</b>.
Page and side panel were captured separately, placed side by side, captioned and scrolled to keep the buttons in view.</sub></p>

**Public beta** (0.10.3): run on macOS and Windows; Linux is **not yet tried on a real desktop**
([details](docs/install.md#differences-between-systems)). PairTab is an independent project: it is not the Hermes
Browser Extension, not a Nous Research product, and not affiliated with Anthropic or Google.

> [!WARNING]
> PairTab can read and act on any page you are signed in to. Approvals catch mistakes and many web-page tricks, but
> they are not a sandbox: **an agent that also has a terminal can get around them**
> ([limits](docs/safety.md#limits-you-should-know)).

## Why PairTab

Agents are most useful where you are already signed in, which is also where a wrong click costs something.

- **You can watch it.** Agent tabs are grouped and named, with a cursor, a frame and a **Stop** button on the page.
  A group reads **✅** when the agent has finished.
- **It asks first** before actions it recognises as sensitive, such as buying, sending or deleting.
- **It stays out of your way.** Agents never switch your tab or bring Chrome to the front.
- **Chat beside the page.** Opening the side panel shares that one tab with the agent you pick (chat is opt-in).
- **You sign in yourself.** For a password or card, the agent hands you the tab and cannot read it meanwhile.
- **Nothing to pair.** It replaces Hermes' built-in `browser_exec`, so agents just use it.

    Hermes agent -> plugin --private local channel--> native host --native messaging--> extension --chrome.debugger--> your Chrome

## Install

You need:

- macOS, Linux or Windows 10/11, with Google Chrome (or Chromium) 125 or newer. Not a Snap or Flatpak browser.
- [Hermes Agent](https://github.com/NousResearch/hermes-agent), installed natively on the same system as Chrome and set
  up with a model (`hermes setup`). Tested with Hermes 1.1.1; older releases may lack the plugin interfaces used here.
  Hermes in WSL with Chrome in Windows does not work.
- `git`, and Python 3.9 or newer (on macOS both come with `xcode-select --install`).
- Node.js 20 or newer, to build the extension. The installer uses the one Hermes brought when you have none.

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

If you run the Hermes gateway, restart it when no agent is mid-task and start new Hermes sessions
([which command](docs/install.md#restarting-the-gateway)). Do not run the installer as administrator or with `sudo`.

Without questions, for scripts: `sh install.sh --yes --profiles default,work --chat --allow-tool-override`
([all options](docs/install.md#installing-without-questions)).

### Try it safely first

Before any real site, serve the test page from the source folder in a second terminal (`python` on Windows):

    python3 -m http.server 8737 --bind 127.0.0.1 --directory test/fixtures

Ask the agent (`hermes -p <profile>`) to open `http://127.0.0.1:8737/risky.html` and press **Buy now**.

- You are asked whether the agent may use `127.0.0.1`: allow for this session.
- A tab group **PairTab · &lt;agent&gt;** appears (`hermes` for the default profile) with the frame and **Stop** on the page.
- A request appears for Buy now. Press **Deny**: the page must not change.
- Ask again and leave the request unanswered: nothing may happen.
- Press **Stop**: the agent reports it was stopped. It stays stopped until you press **Resume** in the side panel.

Only when all of that holds, use real sites.

## Safety in brief

- **Only you approve** actions recognised as buying, paying, sending, publishing, deleting, account and permission
  changes, uploads and downloads, and every paste of your clipboard with a paste key. There is no agent flag or
  setting to skip it. A download is held with [limits](docs/safety.md#limits-you-should-know).
- **New sites are asked about** once per session by default. Agents cannot open, read or act on sites you block, and
  their tabs' requests to blocked domains are refused; there is no built-in block list.
- **Never typed by an agent:** password, payment card and one-time-code fields it recognises.
- **Stop** on the page, in the side panel, with Alt+Shift+K, or Cancel on Chrome's debugging bar.
- **Recognition is not complete.** It works from labels, dialog text and field types. It knows English words and some
  Spanish and Danish ones, no other languages, so other wording or an icon-only button can slip through.
- **JavaScript is not held for approval** on localhost and the development sites you list
  ([what it can reach](docs/safety.md#limits-you-should-know)).
- **Commands on your computer** (the terminal and other Hermes tools) follow your own Hermes settings, which PairTab
  never changes. With Hermes' default, `approvals.mode: smart`, or with `off`, some or all commands run without asking.
- **A terminal gets around all of this.** No rule here contains an agent that has a shell.
- Screenshots and page text go to your model provider and Hermes history.

<p align="center">
  <img src="docs/media/approval.png" width="800" alt="An approval request on the page and in the side panel, with Deny and Allow once. Same scripted demo as above.">
</p>

Read [Safety and limits](docs/safety.md) before using it on sites that matter.

## Side panel chat

Off until you turn it on for a profile:

    hermes -p <profile> pairtab chat on        # also: off, status
    hermes gateway restart                            # multiplexed: hermes -p default gateway restart

It needs the Hermes gateway running. [What it does and changes](docs/using.md#side-panel-chat).

## Update, roll back, remove

Update, when no agent is mid-task:

    sh install.sh update                                        # macOS, Linux
    powershell -ExecutionPolicy Bypass -File .\install.ps1 update   # Windows

Remove: press **Stop all agents** in the side panel, switch PairTab **off** in `chrome://extensions` (that cuts
access at once), then

    sh install.sh uninstall                                     # or .\install.ps1 uninstall; --purge deletes the log

[What update and removal do, and how to roll back](docs/install.md#update-roll-back-remove).

## Documentation

- [Installing, settings, updating and systems](docs/install.md)
- [Using PairTab](docs/using.md): the side panel, chat, tab groups, actions
- [Safety and limits](docs/safety.md): approvals, what it may not do, limits, audit log
- [Development and tests](docs/development.md)
- [View layer](docs/UI.md), for designers

## Licence

Apache-2.0. A modified fork of Agent in Chrome; see [NOTICE](NOTICE).
