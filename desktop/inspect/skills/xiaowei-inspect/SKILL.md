---
name: xiaowei-inspect
description: >-
  Inspect this XiaoWei App's live windows, focus, Dock, Launcher mode and shortcuts. Use for
  XiaoWei window troubleshooting or when the user asks to show, hide, pin or unpin Launcher.
---

# XiaoWei Inspect

1. Use the `xiaowei-inspect` executable in this skill's base directory. If you obtained this
   skill by running `xiaowei-inspect skill`, keep using that same invocation. Quote the absolute
   path in Bash. A packaged CLI pairs with the App that contains it. In development, use
   `just inspect` from the target workspace. Keep the same target throughout the task.
2. Run `identify --json` to confirm the source, PID and instance ID. Run `capabilities --json`
   to see the instance's available methods, parameters and `mutates` flags. Use `--help` for
   command syntax. If the App is unavailable or the source differs from the intended target,
   report it and stop. The CLI cannot start the App.
3. Use `status --json`, `windows --json` or `shortcuts --json` for the observation needed.
   Hidden windows can be queried directly. Check `ok` before using `result`. Report window
   visibility, focus or shortcut registration from the observed state.
4. Change Launcher state only when the user authorizes it. Use `show` with the requested mode
   (`search`, `clipboard` or `quick-chat`) or `hide` to close it. If the task requires Launcher
   to remain visible when focus moves away, check `state.launcher.pinned` and use `pin` if
   needed and authorized. Restore a temporary pin with `unpin` when finished. The pin state
   and a window's `alwaysOnTop` value describe different properties.
5. Verify the returned mode, visibility, focus and pin state as applicable. When hiding,
   check `focusRestored`. If a write times out, query the current state before considering a
   retry. Report errors or changes that could not be confirmed.
