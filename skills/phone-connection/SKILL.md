---
name: phone-connection
description: "Why the MausBot phone app can't reach the person's computer, and what fixes it. Use when their phone stops connecting, works only on the same Wi-Fi, or shows No route to your computer."
---

# When the phone can't reach their computer

The MausBot phone app reaches the person's computer, where the OpenMausBot
desktop app runs, in the ways turned on in Settings → Devices:

- **Same Wi-Fi**: the phone and the computer are on the same network. Every
  version of the phone app can use it.
- **Anywhere, through MausBot**: from anywhere, through MausBot Relay, end-to-end
  encrypted. Only a phone app with the encrypted connection can use it.
- **Tailscale**, under More ways in, for people who use it.

Older phone apps reached the computer away from home through an older secure
link instead, and that link is being switched off. Once it has ended for a
computer, a phone with an older app still works on the same Wi-Fi, but away from
it shows "No route to your computer at …" and keeps retrying. The phone app
can't tell why.

## When pairing fails on the same Wi-Fi

For "Couldn't reach the computer on this Wi-Fi" during setup, check that
OpenMausBot is open and the computer is awake. Check the pairing panel for
firewall or public network warnings. Make sure both devices share a network
that lets them reach each other. Avoid guest Wi-Fi and client isolation.

Each code works once. If a browser used it, restart pairing on the computer.
If an unused code is still valid, restart pairing or wait a few minutes for
it to expire, then choose **Create a new code**. Scan the fresh code in the
MausBot app. Never ask for the QR code or link.

If the browser connects but the app still fails with a fresh code, ask for
the phone model, app and OS versions, and exact error. Include that difference
in the report. A successful browser pairing doesn't pair the native app.

## When a paired phone stops connecting

1. Look in your instructions for a line that starts "Phone link:". It is there
   only when this computer's secure link for older phone apps has ended and a
   paired phone still has an older app. Then that is the cause. Tell them to
   update the MausBot app on that phone from its app store, then open it once
   on the same Wi-Fi as this computer: that upgrades its pairing by itself. If
   that doesn't reconnect it, they pair it again in Settings → Devices
   (the phone's row there has Pair again), then remove its old entry.
2. With no such line, never say the link ended or that their app is too old.
   Check the usual things, one at a time: the computer is on and awake with
   OpenMausBot open; on the same Wi-Fi the phone connects; Anywhere, through
   MausBot is on in Settings → Devices; the phone is in the paired list
   and its Connect from is Anywhere, not Wi-Fi and Tailscale only.
3. If you run on My Cloud, phones reach the Cloud through its own web address,
   not these ways: this guide is about the desktop app on their computer.

For an older app after the link ended, none of these help, so don't suggest
them: turning Anywhere, through MausBot off and on, Try reconnecting,
force-quitting the app away from that Wi-Fi, reinstalling the same app version,
restarting the computer, or checking for a VPN.
