# Advanced mode review

These screenshots use an isolated Chromium fixture launched with
`node --experimental-strip-types scripts/control-omb.ts ui launch` on
15 December 2026. The fixture used a fake engine, nine synthetic bots,
a group and several conversations. The baseline is the previous PR after
merging main at `28564bfe6b`. The [Settings review](../README.md) has a separate baseline.

## Before and after

The desktop is 1440 × 900. The phone viewport is 390 × 844.

| View | Before | After |
| --- | --- | --- |
| Desktop in Midnight | [Before](before-desktop-midnight.png) | [After](after-desktop-midnight.png) |
| Desktop in Daylight | [Before](before-desktop-daylight.png) | [After](after-desktop-daylight.png) |
| Chat activity | [Before](before-activity.png) | [After](after-activity.png) |
| Phone navigation | [Before](before-phone-list.png) | [After](after-phone-list.png) |
| Phone conversation | [Before](before-phone.png) | [After](after-phone.png) |

## Additional checks

- [Model search result](after-model.png)
- [Simple mode for comparison](simple.png)
- [Tools menu on a touch screen](touch-tools.png)
- [Skill Finder at 320px](finder-320-folder.png)
- [Chat at 320px](touch-small-chat.png)
- [Right-to-left navigation](advanced-320-rtl-list.png)

## Reproduction

1. Open a bot with a completed chat. Populate more than four recent conversations. Expand and collapse the preview, switch chats and check the selected row. In Advanced, use the Tools rows to open Automations, Skill Finder, Team map and Published apps.
2. Open New and press Escape. Check focus on the trigger. Type in sidebar search, clear the query and check focus in the input.
3. Open Chat activity. Check the header stays in place and the switches and history action fit the phone. Open the bot avatar, search for Model and press Enter. Check that Model opens and its picker shows the model name.
4. Switch between Simple and Advanced in Settings. Check the Simple pinned area, chat header and composer separately from the Advanced recent list, Tools section and model controls.
5. Check 1440, 1024, 768, 390 and 320px viewports, including right-to-left direction at 1024 and 320px. Use touch emulation on phones. Open Tools, select Skill Finder and switch folders. Check that search and the folder selector clear the back button.

The checks cover browser layouts. They do not cover native window chrome, physical mobile devices or live model providers.
