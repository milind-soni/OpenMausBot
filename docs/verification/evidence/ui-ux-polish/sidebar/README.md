# Sidebar review, 16 December 2026

[Watch a folder close and reopen](sidebar.mp4)

| Mode | At rest | Hover |
| --- | --- | --- |
| Simple · Daylight | ![At rest](simple-daylight-rows.png) | ![Hover](simple-daylight-actions.png) |
| Simple · Midnight | ![At rest](simple-midnight-rows.png) | ![Hover](simple-midnight-actions.png) |
| Advanced · Daylight | ![At rest](advanced-daylight-rows.png) | ![Hover](advanced-daylight-actions.png) |
| Advanced · Midnight | ![At rest](advanced-midnight-rows.png) | ![Hover](advanced-midnight-actions.png) |

These captures show the running Chromium UI with a disposable fake-engine home,
two departments and seven synthetic department bots. The video shows Advanced mode.
No reference recordings or live app data are included.

- Open the same department in Simple and Advanced. Each desktop heading stayed
  30px high with a 13px label at x = 40px. The seven bot rows in each mode
  measured 54px high, with 4px gaps within a group.
- Hover the folder and move away. More and Add appear and disappear without
  moving the name. Open More and check the permitted actions, then open Add
  and dismiss without saving.
- Collapse and reopen. Check a rapid reversal and the reduced motion setting.
  The next heading moves while text stays the same size.
- Check both modes at 320px with touch emulation. Both fit the viewport.
  Multi-place headers and connection failure messages are covered by DOM tests.
