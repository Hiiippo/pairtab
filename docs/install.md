# Installing, settings, updating and systems

The steps to install are in the [README](../README.md#install). This page has the rest.

## Restarting the gateway

If you run the Hermes gateway (`hermes gateway status`), restart it when no agent is mid-task and start new Hermes
sessions:

    hermes gateway restart              # one profile with its own gateway
    hermes -p default gateway restart   # one gateway serving several profiles (multiplexed)

In the multiplexed case a named profile's restart only reconnects that profile and keeps the old plugin code. A profile
set to `gateway.standalone: true` has its own gateway: `hermes -p <profile> gateway restart`.

## Installing without questions

Do not run the installer as administrator or with `sudo`: it installs for the account that runs it.

For scripts: `sh install.sh --yes --profiles default,work --chat --allow-tool-override` (or `--no-chat`,
`--profiles all|none`; `--wait SECONDS` waits for Chrome; `--help` lists the rest). Without `--allow-tool-override` the
permission to replace the browser tool is never granted for you. The installer never reads or writes approval settings.

## Optional settings

Per profile; new sessions pick them up. Without a value, the setting is removed. Changing `agent_name` or
`upload_dirs` asks you to type `yes`, so run it yourself in a terminal; it is refused without one. Hidden folders,
Hermes' own folders and your home folder or above cannot be upload folders.

    hermes -p <profile> pairtab set agent_name NAME            # tab group label; default: the profile name
    hermes -p <profile> pairtab set upload_dirs FOLDER...      # folders files may be uploaded from; default: none
    hermes -p <profile> pairtab set vision auto|on|off         # default auto: page text for models without vision

Uploads are refused unless you name a folder. Make one that holds only files you mean to share
(`mkdir ~/HermesUploads`). Never a projects folder: it would include `.env` files and source. Never give two
profiles the same `agent_name`: they would share tabs and Stop.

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
