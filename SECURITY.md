# Security

## Reporting a problem

Please do not open a public issue for a security problem. Write to
[hello@orisell.com](mailto:hello@orisell.com) with "Security" in the subject, and say how to repeat it.
Do not include real tokens or store data.

## What the tool promises

- **No password in the terminal.** You approve a short code on the Orisell website.
- **The token stays private.** It is saved in your own user folder (`%APPDATA%\orisell` on Windows,
  `~/.config/orisell` elsewhere, readable only by you on macOS and Linux), never printed, and never
  logged.
- **One destination.** The tool talks only to the configured Orisell server, over HTTPS (plain HTTP
  only for `localhost`). It does not follow redirects. A saved token is only sent to the server that
  issued it. A theme folder cannot change the server.
- **Only theme files leave your computer.** Symbolic links and junctions are never followed. Hidden
  files, `node_modules`, other file types and files that contain private keys are not sent.
- **No telemetry.** The tool collects no usage data. Requests carry the tool version, Node.js
  version, operating system and a random id for this computer. Signing in also sends the computer
  name and system version, which are shown to you on the approval page.
- **Nothing from the server is run.** Server messages are cleaned of terminal control characters
  before printing, and only addresses on the configured server are opened in the browser.
- **No install scripts**, two runtime dependencies with exact versions.

The platform's theme engine and theme checker are not part of this package: themes are checked on the
server.
