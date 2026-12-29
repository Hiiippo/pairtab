# Using PairTab

What the extension will refuse or ask about is in [Safety and limits](safety.md).

## The side panel is its tab

The toolbar button opens the panel **on the tab you are on**, and nowhere else: switch tabs and it is gone, come back
and it is there with its conversation. Each tab's panel has its own conversation with each agent. Agents never open a
panel and never move you.

Opening it **shares that tab** with the agent picked in the panel: it can read, screenshot and act on exactly that tab,
as you. The tab is put in a group **PairTab · &lt;agent&gt; (shared)**, and the panel says so.

- **Every safety rule still applies:** approvals, site rules, sign-in yourself, Stop, password and card fields. A page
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
  is not a browser tool: see [Limits](safety.md#limits-you-should-know).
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
  your whole desktop and type into the panel. Chat does not change what the
  [terminal bypass](safety.md#limits-you-should-know) already allows.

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
  after (in a shared tab: from its click, key or script, see above). A page that opens a tab in a way this cannot
  intercept is switched back at once, which you may see flicker.
- An agent cannot close a tab you are looking at, or resize a minimized or full-screen window.
- Chrome switches to a tab to ask "Leave site?", so it is never asked for an agent's tab: `navigate` refuses a page
  with unsaved input until told `force`, a closed tab is discarded first, and a click or key that leaves such a page
  leaves it. Full screen is refused while an agent acts.

## What the agent can do

`open`, `read`, `text`, `find`, `click`, `type`, `key`, `fill`, `scroll`, `hover`, `drag`, `screenshot`, `zoom`,
`wait`, `tabs`, `close_tab`, `console`, `network`, `resize`, `upload`, `dialog`, `js`, `sign_in`.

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
