---
name: openmausbot-vm-desktop-harness
description: "Give OpenMausBot bots a computer: This computer (CUA host control), Local VM (Docker/Podman desktop), Boat cloud desktop, or BYO VPS. Use when configuring Works on, Screen preview, Take control, private desktops, localVm, cloud computers, or the desktop harness."
---

# VM and desktop harness

Each bot can work with no computer, on the machine running OpenMausBot, or
inside an isolated desktop. Placement is per bot (**Works on**) and can differ
per chat in Advanced mode. Canonical docs:
[computers](https://docs.openmausbot.com/docs/computers)
([local VM](https://docs.openmausbot.com/docs/computers/local-vm),
[this computer](https://docs.openmausbot.com/docs/computers/local-computer),
[cloud and VPS](https://docs.openmausbot.com/docs/computers/cloud-and-vps),
[BYO VPS](https://docs.openmausbot.com/docs/computers/byo-vps)),
[computer-use integration](https://github.com/milind-soni/OpenMausBot/blob/main/docs/computer-use-integration.md),
[Linux desktop](https://github.com/milind-soni/OpenMausBot/blob/main/docs/linux-desktop.md).

## Backends

| Backend | Isolation | Best for |
|---|---|---|
| This computer | None | Local apps/files after explicit opt-in |
| Local VM | Containerized Linux desktop | Repeatable browser/desktop work on this host |
| Boat cloud | Hosted remote desktop | Always-on isolated Linux (paid after trial) |
| BYO VPS | Hardened container over SSH | Infrastructure you own |

Auto may reuse a ready backend; it does not silently provision every backend or
turn on host control. If **Works on** is **Off**, no chat of that bot gets a
computer.

## This computer (host control)

- Off by default. Electron owns the bundled CUA driver so OS permissions belong
  to OpenMausBot, not a helper.
- macOS: Accessibility / Screen Recording; restart the control session after
  grants.
- Windows x64: packaged `cua-driver.exe`; no separate Cua install.
- Ubuntu 24.04 GNOME Wayland: host control is disabled while issue #345 is
  open (choose **Ubuntu on Xorg** at login for the Xorg opt-in). Chat, preview,
  Cloud, and Local VM stay available. Do not start the bundled driver by hand.
- Enabling local control globally does not assign it to a bot — choose
  **This computer** per bot. Approval levels still apply (**Ask for approval**
  vs **Full access**).

Preview is not permission: starting Screen preview does not grant input.

## Local VM

Needs Docker Desktop, Docker Engine, or supported Podman on the same machine as
the OpenMausBot process. The published server container image has no Docker
inside it — on that install use Cloud desktops instead.

Typical setup:

1. **Settings → Desktops & browser → Private desktops → Set up / Manage → Details**
2. Prepare the managed image; under **Isolation** choose **Per bot** when you
   want separate desktops.
3. Set **Maximum per-bot desktops** (e.g. `2`), assign **Private desktop** on
   each bot, create desktops from the Screen panel.

Source shape — merge into the existing `config.json`. `cpus` must be an integer
1–64 or OpenMausBot ignores the whole file at load. Stay within what Docker /
Podman can actually provide too: a schema-valid value the runtime cannot meet
is accepted at load, then desktop create/start fails when the engine refuses
it:

```json
{
  "localVm": {
    "mode": "per-bot",
    "maxInstances": 2,
    "memoryGb": 8,
    "cpus": 4
  }
}
```

Defaults are 4 GiB / 2 CPUs per desktop. Workspace and browser profile persist
across recreate; treat the rest of the desktop filesystem as disposable.
Windows prefers Podman; confirm the Podman machine has enough shared resources
before two desktops.

## Boat cloud and BYO VPS

- Boat: paste an API key in App Settings. Computers sleep after idle use and
  wake on demand; they bill while on. Auto never creates a Boat until the bot
  switches with `select_computer`.
- BYO VPS: Docker on an x86_64 Linux host via SSH alias; the agent stays on the
  MausBot host. Install a Docker *client* locally; daemon stays on the VPS.
  Verify `ssh <alias> true` and `docker -H ssh://<alias> info` first.

## Screen and takeover

The Screen panel shows live frames. **Take control** / **Open desktop** hands
the session to a human (sign-in cards, temporary viewer). Hand back with
**Done**. Passwords belong in Vault / saved logins / connected password
managers — never in chat.
