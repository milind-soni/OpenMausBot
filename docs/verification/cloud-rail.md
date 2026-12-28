# Desktop workspace tabs

With two or more places, switch between This computer, My Cloud, teams and
saved servers in the top bar. Use ＋ to add a place and the overflow menu to
search beyond eight places. For one place the title bar shows its name.

Electron loads `/rail` in a trusted view and positions it inside the room
reported by the title bar. Sheets may temporarily cover the window. The
workspace page always keeps its full width. When the frame is disabled or
a page cannot host tabs, use the workspace menu or the desktop Server menu.
The accounts sheet can open independently of the tabs.

## Contract

- The desktop session may list every Cloud of the person's (`clouds`, at most
  20, contract v1 `CloudEntry`). An older Admin sends none, and the session's
  `cloud` and `teams` say everything exactly as before.
- Each Cloud the person owns besides My Cloud is a saved place of its own,
  named and coloured by the Admin, opened like a team's Cloud: the window pairs
  it through the Admin's `pairing` with that Cloud's id and takes only a grant
  for its own address. My Cloud stays the one home.
- Switch between pages that take different amounts of time to load. The tabs
  should keep their position while the next page measures its title bar.
  An explicit report of no room or expiration of the loading grace period
  must detach the view. No vertical controls or left gutter should appear
  during reload, error recovery, zoom, or a change of frame preference.
- The rail's list carries names, colours and states, never an address, and goes
  only to the rail's own page. No place's page reads it, not even this
  computer's or a Cloud's; a page learns only that the rail stands beside it. A
  circle opens only a place main listed, by its id, through main's own switch,
  and only from the person's click.
- A click on a circle is taken at once: the place clicked is marked from that
  click, pending, with its name on a shell over the page while main opens it
  (Waking My Cloud… while it wakes), and any other click replaces it on the
  spot, even one back to the place on screen. Main ends what the earlier click
  had under way; a server restart that can't stop leaves the window on the place
  the person chose last, and the rail stays up through it.
- Delay the first render of a team after its document finishes loading. The
  shell should stay visible until the team renders. While My Cloud wakes,
  check that elapsed time and Back appear after a second. Go back or select
  another team and let the first wake finish. The latest choice must stick.
- Return to a recently opened workspace. A compatible server can answer the
  initial `GET /api/bots` with 204 and a fresh event cursor when the authorized
  snapshot is unchanged. Edit a conversation in the meantime and expect a
  full 200 response. Revoke the session and check that no old data appears.
  Older servers continue to send the full snapshot.
- Use four different origins to check eviction. The desktop holds at most
  three snapshots in memory, up to 1 MiB each, expiring after three idle
  minutes. A low-memory check, account switch, or window close clears them.
  The cache creates no background pages or polling. On an explicit return to
  a recent awake Cloud, the session and health checks can run together.
- Buying another Cloud sends the plan, a name and a swatch to the Admin, which
  answers with a checkout this app opens in the browser; the sheet then follows
  the payment and the setup. An Admin that sells one Cloud per account (no
  `clouds`, `canAdd` false, or no such route) is the calm "One Cloud per
  account for now".
- The place on screen tints the top of its sidebar in its colour, faintly
  (`.place-tint`, stronger in dark skins, a thin line with reduced
  transparency, none with forced colours); no colour, no tint. Every place
  starts plain. Settings → Appearance changes it with the same six swatches,
  the plain one named None: a Cloud's on the Admin
  (`PATCH /api/cloud/desktop/clouds/:id`, its owner or its team's admins; a
  member sees it locked), This computer's and a server's connected by hand in
  this app (`environments.json`: This computer's as `localColor`, beside the
  saved places, whether or not the app is signed in). An Admin without that
  route changes nothing and says so.
- The window's own rail changes the colour of every place it lists, whatever
  that place's server runs (an older server's page has no such setting): a
  right-click on a circle, or on its row past eight, opens that place's menu
  with the six swatches. The same rules decide where it is kept
  (`workspaces:recolor`, the rail's own page only, an id main listed); a
  signed-in server not connected here is changed on the Admin. This computer's
  circle wears its colour and has the same menu.
- A workspace may also have a banner picture, kept on its own server beside its
  other pictures (`GET`, `PUT` and `DELETE /api/workspace/banner`; changing it
  is an admin's, seeing it anyone's signed in there). On this computer that is
  its own server, and the desktop app's page is its owner. The app shrinks it
  to 1600 px across at most and draws it afresh as WebP or JPEG under 400 KB;
  the server checks it again (kind, size, still, readable) and keeps none of
  its metadata. It shows faded into the top of the sidebar, in front of the
  colour's tint, which shows when there is no picture or it won't load. A
  browser shows the picture, which is on the server, and no colour.
- The person's own servers and computers that signed in with their account come
  in the same list (`managed: false`, on a server, with or without an address).
  They are never a Cloud of theirs to pair with or lend to: the rail shows them
  with a server mark, offline with when they were last seen, one already
  connected here as that saved place, one reachable but not connected with its
  pairing steps, and one only reachable on its own network with nothing to
  open.

## This Mac, once My Cloud is home

Once a person's bots moved to My Cloud, this computer's own copy is frozen and
is never a place again. The rail then shows This Mac (This PC on Windows and
Linux) first, beside My Cloud: a separate place on this computer, with its own
bots. A click starts it fresh in a folder of its own beside the data folder
(`~/.openmausbot-profiles/default`, a profile by its stable id; more profiles
would be more folders there), on the same address, one server at a time, as a
local environment switch does. Nothing moves either way, the frozen copy keeps
its marker and its bots, and the move's code never reaches the profile. A line
on its page says the bots from before are on My Cloud and that an older copy
comes in from Settings → Import & export, until its ✕ closes it for good in that
workspace, or by itself once it was shown on three days or a week went by. My
Cloud on the rail goes back; the profile keeps running, so This Mac is one
click again. A launch opens the place open when the app last closed (My Cloud,
another Cloud, This Mac or another workspace, a server saved by hand); one that
can't open now (removed, ended, not answering in a few seconds) is My Cloud
instead, with no dialog, and This Mac when My Cloud doesn't run either.
This computer stays lent to My Cloud throughout: lending follows the sign-in,
and only the clean workspace for nobody who can reach the bots stops it. People
with no Cloud see no change.

```sh
node --test electron/clean-workspace.node-test.mjs electron/home-window-profile.node-test.mjs electron/home-window-clean.node-test.mjs electron/cloud-rail.node-test.mjs electron/lending-target.node-test.mjs electron/start-place.node-test.mjs electron/home-places.node-test.mjs
pnpm exec vitest run src/components/PlacesRail.test.ts src/components/HomeLine.test.ts
OMB_UI_E2E=1 pnpm exec vitest run scripts/testing/rail-profile-ui.e2e.test.ts
```

`scripts/testing/rail-profile-ui.e2e.test.ts` runs main's own handlers in a
headless Chrome (`launchHomeWorld` with `profiles`): My Cloud a real Cloud-mode
server with the bots, this computer its real frozen server until This Mac
restarts it on the profile's folder, the rail's own page in a tab of its own,
and this computer really lent to My Cloud on the window's session. It clicks
This Mac on the rail (an empty place, the line, the marker untouched), then My
Cloud (the Cloud's bots), then This Mac again (what was made there is still
there, with no restart), watching the lent link every 50 ms all the while: it
never drops. Each picture is the rail beside the page, as the window shows them.

## More workspaces on this computer

＋ offers New workspace on this computer first, to everyone with the rail (and
in the Server menu where there is no rail yet). It asks a name (Work, then
Personal, then Workspace 2 and on) and a colour, then opens it fresh: another
profile under `~/.openmausbot-profiles/<id>`, listed with its name, colour and
creation time in `~/.openmausbot-profiles/profiles.json` (This Mac, `default`,
is its first entry, kept as it was). One runs at a time: opening another waits
for the work under way in the one that runs (as the move waits for it, at most
a minute, the circle saying so), then stops it as a quit does and starts the
next. Once My Cloud is home every workspace is on the rail; with no home the
named ones sit after This computer, which stays the data folder. A workspace's
menu renames it, changes its colour and removes it, asked first; removing the
open one moves the window to My Cloud (or This computer) and stops its server
before its folder goes to the Trash. Every Cloud's tile has a small cloud at its
corner, and a screen reader hears "…, Cloud"; a named workspace's has a laptop
and a server of the person's own its server mark.

```sh
node --test electron/local-profiles.node-test.mjs electron/cloud-rail.node-test.mjs electron/environments.node-test.mjs
pnpm exec vitest run src/components/PlacesRail.test.ts src/components/PlaceAddSheet.test.ts src/components/HomeLine.test.ts src/components/WindowPlaceTitle.test.ts
OMB_UI_E2E=1 pnpm exec vitest run scripts/testing/rail-profile-ui.e2e.test.ts
```

The UI test walks every path through the real pages: ＋ with Escape, Close and
Back at each step, an empty and a taken name, a new workspace opening fresh,
This Mac, Work and My Cloud in every order, a switch while a turn runs (the
circle waits, the turn finishes there and its reply is there on return), two
quick clicks, Rename, Colour, Remove with Cancel, removing the open one and the
last one, an app restart while a workspace is open, the rail past eight, the
tabs in the light and dark looks, and, in a second world with no Cloud, the
Server menu's New workspace and the rail appearing with a second place. It
watches the lent link every 50 ms throughout and checks that the frozen copy's
server never starts.

## Automated fixtures

```sh
node --test electron/cloud-list.node-test.mjs electron/cloud-account-clouds.node-test.mjs electron/cloud-rail.node-test.mjs electron/chrome-rail.node-test.mjs electron/home-window.node-test.mjs electron/place-look.node-test.mjs electron/desktop-prefs.node-test.mjs
pnpm exec vitest run src/components/PlacesRail.test.ts src/components/ChromeRail.test.ts src/components/PlaceTabs.dom.test.ts src/components/Sidebar.header.test.ts src/components/cloud-buy/AddCloudFlow.test.ts src/components/PlaceLookCard.test.ts
pnpm exec vitest run server/workspace-banner.test.ts server/routes/workspace-banner.test.ts server/workspace-banner.e2e.test.ts src/lib/place-banner.test.ts src/components/PlacePicture.test.ts
```

The account tests answer as a loopback Admin, with and without `clouds`. The
rail tests load the production preload and check which page gets the list,
which ids open, and that a circle, ＋, checkout and a colour change act only
from a click. The colour tests check who may change a place's colour and where
it is kept, from its own page and from the rail's menu, that nothing is saved
when the Admin refuses, and that the tint follows at once. The banner tests
run pictures a real encoder made, carrying EXIF, ICC, XMP and text, through
the server's checks, and a real Team Cloud where its Super admin sets the
banner, a member sees it but can't change it, and a signed-out request gets
nothing.

## Rendered workflow

```sh
node --experimental-strip-types scripts/verify-cloud-rail.ts --shots .omb-scratch/verify-evidence/cloud-rail
```

It starts a disposable fake-engine server with three bots and the real app in
a Vite preview (`scripts/testing/rail-preview.tsx`), answering the desktop
bridge a hosted Cloud's page gets: six places, one being set up, one that needs
its owner, eleven for the list past eight. A headless Chrome in a throwaway
profile photographs the rail in Advanced and Simple mode (with the place's
tint), the list past eight, ＋'s two choices, the steps for a server of one's
own, the plans, the name and colour of a new Cloud and its setup, the person's
signed-in servers and the steps to connect one, the colour in Settings and in
a circle's own menu for an admin and for a team member, and a banner picture
(drawn by the script and kept through the fixture server's own route) in the
sidebar and in Settings, each in the Daylight and Midnight skins. The
`computer` views are this computer's own page on a desktop with no Cloud
instead: the sidebar plain, in a colour and with a picture, the Appearance card
in Advanced and Simple mode, and its tab and menu. The preview places the
workspace tabs in an iframe in the title bar. `--only rail,look-settings` limits it to
some views and `--size 1338x870` sets the window (1280x800 by default). Without
`--shots` it prints the preview's address and waits for Ctrl-C.

This computer's card, with no colour or picture yet
(`evidence/sidebar-look-everyone/`):

![This computer's Sidebar color and Sidebar picture in Settings, plain](evidence/sidebar-look-everyone/after-card-simple-daylight.png)

This is not production qualification: the places and the purchase are the
preview's fixtures, and no Admin, browser checkout or desktop window is
involved.
