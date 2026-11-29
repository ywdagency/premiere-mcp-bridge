# Premiere MCP Bridge 0.4.17 local candidate

Settings includes an Enter to send checkbox. Enter sends by default and Shift+Enter inserts a newline. Clearing the checkbox leaves Enter for newlines. Cmd+Enter on macOS or Ctrl+Enter on Windows sends in either mode. The preference is stored locally, and the composer retains focus when a request is submitted.

The isolated panel test verified both shortcut modes, input composition, focus retention for keyboard and mouse sends, and preference recovery on reload. All 272 automated tests passed. On macOS, the installed 0.4.17 panel restored the selected project chat with identical history after restarting Premiere.
