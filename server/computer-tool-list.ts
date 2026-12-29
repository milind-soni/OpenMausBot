// Cua Driver 0.63.3 lists 63 tools on macOS and Windows and 66 on Linux, as 0.79.3 does in the Local VM: its screen tools,
// its own browser over CDP, its upkeep, and batch runners. Older drivers (a system driver) may still list tools 0.63 removed.

/** The driver's config, recordings, updates, extensions, guide and diagnostics, the look of its agent cursor, and the
 * session read-backs it keeps for older callers. */
const DRIVER_UPKEEP: ReadonlySet<string> = new Set([
  "get_config", "set_config",
  "get_recording_state", "start_recording", "stop_recording", "replay_trajectory",
  "check_for_update", "install_ffmpeg", "install_extension", "check_permissions", "health_report", "debug_window_info",
  "get_guide", "parse_visual_regions",
  "get_agent_cursor_state", "set_agent_cursor_enabled", "set_agent_cursor_motion", "set_agent_cursor_style", "set_agent_cursor_theme",
  "set_agent_cursor_badge",
  "get_session", "list_sessions", "get_session_state", "escalate_session",
]);

/** Run many actions, or a script of them, in one call (0.41). Every screen action stays its own call, so each one gets
 * its own approval, guidance and result handling. */
const BATCH_RUNNERS: ReadonlySet<string> = new Set(["run_steps", "run_script"]);

/** Tools a newer driver added that nobody has reviewed for bots yet: a virtual display the agent creates and moves windows
 * onto (0.63, macOS), and a reduced-motion switch for the driver's own browser tab (0.63). */
const NOT_YET_REVIEWED: ReadonlySet<string> = new Set(["agent_display", "browser_motion_policy"]);

function drivesItsOwnBrowser(name: string): boolean {
  return name.startsWith("browser_") || name === "get_browser_state" || name === "page";
}

/** Whether a turn's computer lists this tool to the model: never the driver's upkeep or a tool not yet reviewed, and
 * beside the built-in browser not the driver's own browser either. */
export function listsComputerTool(name: string, besideBuiltInBrowser: boolean): boolean {
  return !DRIVER_UPKEEP.has(name) && !BATCH_RUNNERS.has(name) && !NOT_YET_REVIEWED.has(name) &&
    !(besideBuiltInBrowser && drivesItsOwnBrowser(name));
}
