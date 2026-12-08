# Orisell CLI

Build [Orisell](https://orisell.com) themes in your own editor and see every save on a test store a
few seconds later, without making ZIP files.

Your pages are rendered on Orisell's servers in your test store. The tool only sends your theme files,
shows messages and opens the browser. Visitors and the store's active theme are never affected.

## Before you start

- [Node.js](https://nodejs.org) 22 or newer
- An Orisell account with the developer portal
- One test store, made at [admin.orisell.com/developers/sandboxes](https://admin.orisell.com/developers/sandboxes)

## Install

> **Not published yet.** The package `@orisell/cli` is not on npm yet, and the command line is not yet
> switched on at `admin.orisell.com`. The command below will work once both are done. Until then, build
> themes as described in the [theme developer documentation](https://github.com/Orisell-Labs/theme-docs).

```bash
npm install -g @orisell/cli
```

The package is `@orisell/cli`; the command it installs is `orisell`.

## Quick start

```bash
orisell login
orisell theme init my-theme
cd my-theme
orisell theme dev --store your-test-store
```

`login` shows a short code and opens the approval page. Type the code there and approve. Never approve a
code you did not ask for yourself. No password is typed in the terminal.

`theme dev` uploads the theme once, prints the preview address and opens it, and then watches the
folder. Each save is sent and the browser reloads the page:

```text
Store      your-test-store (test store)
Theme      Development (LAPTOP-7), only you can see it
Uploading  163 files, 214 KB ...
           done in 3.1 s
Preview    https://admin.orisell.com/s/your-test-store/?dev=development-laptop-7
Watching for changes. Press Ctrl+C to stop.

14:02:11  updated  sections/hero.ori                        reloaded
14:03:05  ERROR    sections/hero.ori:12  "if" is never closed
                   The preview still shows the last version that worked.
14:03:19  updated  sections/hero.ori                        fixed, reloaded
14:03:20  warning  home page  sections/hero.ori  unknown variable "titel"
```

Only you can see the development theme; open the preview in a browser where you are signed in to Orisell.

## Commands

| Command | Does |
|---|---|
| `orisell login` | Sign in this computer by approving a code in the browser (`--no-open` to only print the address) |
| `orisell logout` | Revoke this computer's sign-in and delete it |
| `orisell whoami` | Account, server and expiry |
| `orisell store list` | Your test stores |
| `orisell theme init <folder>` | New theme in a new or empty folder, from the starter the platform ships |
| `orisell theme dev` | Upload and preview live |
| `orisell --help`, `--version` | Help and version |

Options of `theme dev`:

| Option | Meaning |
|---|---|
| `--store <name>` | The test store. Remembered in `.orisell.json`. Not needed if you have only one |
| `--path <folder>` | The theme folder. Default: the current folder if it has `theme.json`, else `./theme` |
| `--no-open` | Do not open the browser |
| `--reset` | Replace the development theme with everything in the folder |
| `--poll` | Check files on a timer. Use it if saves are not noticed (network drives, some virtual machines, WSL) |

Only **test stores** can be used. Your computer gets its own development theme, which is kept between
runs; remove it in the developer portal (Themes) when you no longer need it. A test store holds at most
three, and resetting the store removes them. If the theme is removed while `theme dev` runs, the command
stops; run it again to make a new one.

## How syncing works

- At the start the folder is compared with what the server has. Only differences are sent; the whole
  theme is uploaded the first time, with `--reset`, or when most files differ.
- Saves within a moment of each other are sent together, so a section and its schema, or a rename from
  `.html` to `.ori`, arrive at once.
- If the theme cannot load, the preview keeps the last version that worked (a theme that has never
  loaded shows its errors instead). Other theme check findings are shown but do not stop the preview.
  (Marketplace submission is stricter.)
- Problems that only appear while a page is drawn are shown on the page and in the terminal.
- Your disk always wins: if the server's copy changed in between, your files are sent again.
- If the network drops, the tool retries with growing pauses and catches up.

Templates are `.ori` files (Orilet); `.html` templates still work, and `.ori` wins when both exist. See the
[theme developer documentation](https://github.com/Orisell-Labs/theme-docs).

## What is sent, and what never is

Sent: `theme.json`, and files inside `layouts`, `sections`, `blocks`, `snippets`, `templates`, `groups`,
`assets` and `locales`, of these types: `.ori .html .json .css .js .svg .png .jpg .jpeg .webp .gif .ico
.woff .woff2 .txt .md`.

Never sent:

- anything else in the folder (`README.md`, `package.json`, `customization/`, `manifest.json`)
- hidden files and folders (such as `.env` and `.git`), `node_modules`, editor temporary files
- symbolic links and junctions, and anything they point to
- files that contain a private key or an Orisell token

> **Files in `assets/` are public.** Anyone who knows their address can fetch them, even while the test
> store is password protected. Do not put anything private there.

Limits: 1000 files and 32 MB for a theme (16 MB packed); 512 KB for a template, 1 MB for a JSON file,
8 MB for any other file. A file over the limit is not sent and you are told. The server also limits how
often you can upload (for example 6 full uploads in 10 minutes); the tool waits and tries again.

## Sign-in and settings

The sign-in is saved in `%APPDATA%\orisell\credentials.json` on Windows and
`~/.config/orisell/credentials.json` on macOS and Linux. It lasts 90 days, or 30 days without use. Remove
a computer at any time with `orisell logout` or in the developer portal.

| Setting | Meaning |
|---|---|
| `--server <url>` | Orisell server for one command |
| `ORISELL_SERVER` | The same, from the environment |
| `config.json` in the folder above, `{"server": "..."}` | Your own default |
| `ORISELL_CLI_TOKEN` | A token to use instead of the saved one |
| `ORISELL_CONFIG_DIR` | Another folder for `credentials.json` and `config.json` |
| `NO_COLOR` | Plain output |

The default server is `https://admin.orisell.com`. HTTPS is required, except for `localhost`. The server
is never read from the theme folder, so a theme you downloaded cannot redirect your sign-in.

No usage data is collected. See [SECURITY.md](SECURITY.md).

## If something goes wrong

| Message | What to do |
|---|---|
| You are not signed in | `orisell login` |
| Your sign-in is no longer valid | It expired or was removed (a password change also removes it). `orisell login` |
| Not one of your test stores | `orisell store list`. Live stores cannot be used |
| This version of the tool is too old | `npm install -g @orisell/cli@latest` |
| Saves are not noticed | Add `--poll` |
| The development theme was removed | Run `orisell theme dev` again |
| Cannot reach the server | Check the connection. Behind a proxy, Node.js 24 can use `HTTPS_PROXY` when `NODE_USE_ENV_PROXY=1` is set |

## Working on the tool

```bash
npm ci
npm test          # builds, then runs the tests against a local fake server (no network)
npm pack --dry-run
```

TypeScript, tests with `node:test`, two runtime dependencies (`chokidar` for file watching, `fflate` for
ZIP). Keep it that way unless there is a strong reason.

## Licence

The tool is [MIT licensed](LICENSE). The licence covers the tool only, not the Orisell platform or the
themes you download with it.
