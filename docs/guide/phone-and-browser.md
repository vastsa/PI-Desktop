---
title: Phone and browser
description: Use PI-Desktop from a phone, a tablet or another computer's browser.
---

# Phone and browser

PI-Desktop keeps running on your computer; a phone or browser is another way to use
it. Projects, conversations, keys and files stay on the computer.

## Connect

| Where you are | Turn on | Sign in with |
|---|---|---|
| Same network or private VPN | **Settings → System → LAN WebUI** | A QR code or 6-digit code |
| Anywhere, through your own HTTPS proxy | **Settings → System → Public WebUI** | Password (browser) or **Pair phone app** QR code (AIUO app) |

Both are off by default. For the AIUO mobile app over Cloudflare Tunnel, Caddy or
Nginx, turn on **Public WebUI**, click **Pair phone app**, enter your HTTPS
domain (for example `https://pi.example.com`), and scan the QR code — LAN WebUI
does not need to be enabled. The [README](https://github.com/vastsa/PI-Desktop#continue-from-your-phone)
has a proxy example.

## Phone shortcuts

- Swipe right from the left edge for the menu and left to close it. Swipe a
  conversation left in the list to pin or archive it.
- Hold a message to copy or quote it. You can also edit your own text and
  send it again. Tap a draft image to preview it before sending.
- Back closes the project picker first. Settings opens in another tab; keep
  the chat tab open to retain unsent text and files. Reloading clears them.
- On supported browsers, open the HTTPS site and choose **Add to Home Screen**
  from the browser menu. The computer still needs to be online.

## What you can do

- **Conversations:** start, search, rename, pin, archive and move them; send text and
  files, queue messages and stop a reply.
- **Decisions:** see what a tool would do before allowing it, answer the agent's
  questions, and read, approve or reject a plan or goal, whichever device started it.
- **Plans and goals:** choose **Task** under the message to have the agent plan first or
  keep working on a goal.
- **Changes and background work:** read what each exchange changed and undo a change; see
  the output of background commands and subagents, and stop them.
- **Goals and isolated sessions:** pause or resume a goal; preview and merge a checkout.
- **Settings:** models and keys, MCP servers, skills, subagents, instructions, plugins,
  the marketplace, projects, scheduled tasks, sync, remote hosts and updates.
- **Browser:** see and use the pages open in the conversation's embedded browser. The
  page stays on the computer and the phone shows pictures of it, so sites remain signed
  in. It is not made for video.
- **Plugins:** open the views and panels of installed plugins, laid out for the phone.
- **Voice call:** talk to Live Voice with the phone's microphone and speaker. Set up the
  voice service on the computer first.

Browser, Plugins and Voice call are in the menu at the top of a conversation.

Voice calls need an HTTPS address, because browsers do not offer the microphone on plain
`http://` pages. Use Public WebUI for them; a LAN page does not show the entry.

## Choose what a device may do

A new device gets **Full control**: it can run commands and change any setting. Lower it
under **Devices** in the same settings section.

| Access | Allows |
|---|---|
| View only | Read projects and conversations |
| Operate | Also send messages, stop work and organize |
| Operate and approve | Also decide tool approvals |
| Full control | Also settings, keys, plugins, browser and voice calls |

Removing a device signs it out at once, cancels its queued messages, closes its plugin
pages and ends its voice call. A reply that is already running continues.

## Stay safe

- A LAN page is not encrypted. Anyone who can read that network's traffic can take over
  the session. Use it only on networks you trust.
- The Public WebUI password is access to your computer. Keep it unique.
- Keys can be entered or replaced from a phone, but never read back.

## What stays on the computer

Moving the data folder, choosing an SSH key file, loading development plugins, pairing
new devices, logs and developer tools. Permission and file dialogs that a plugin opens
also appear there.

## Remote machines

A machine that runs `aiuo-host` offers conversations, search, models, skills and change
review. MCP servers, plugins, vendor accounts, goals, the browser and voice calls need
PI-Desktop itself, so clients do not show them there.
