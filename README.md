# Claude + Codex usage widget

A small card for your Mac desktop that shows how much of your Claude Code and Codex plan limits you've used, what's running right now, and a rough idea of what your sessions would cost at API prices.

It's an unofficial side project. It isn't affiliated with Anthropic, OpenAI, or GitHub.

## What it shows

- **Plan limits.** Your weekly limits for Claude Code and Codex, and their 5-hour limits (Claude calls its one "Session"), with time until each resets. The big number on top is the weekly figure for everything combined.
- **Live.** Which of the two is working right now, and how many tokens went through in the last 15 minutes, with today's and this month's token totals above it.
- **Spend.** Click **Spend** at the top of the card for an estimate of what your local sessions would have cost at public API prices. It isn't your bill: a subscription isn't charged this way.
- **GitHub Actions.** Only if you own a GitHub Enterprise organization: how many of its included Actions minutes it has used this month.

The card only shows what you have set up. Use only Claude Code and there's no Codex on it, and the other way round.

## What you need

- A Mac.
- [Node](https://nodejs.org) 22 or newer, installed any way you like (Homebrew, the official installer, or nvm).
- Apple's free command line tools, which build the app. Install them with `xcode-select --install` if you don't have them already.
- Claude Code, Codex, or both, installed and signed in.
- Optional: the GitHub CLI (`gh`), signed in with `gh auth login`, for the GitHub Actions line.

## Install

```sh
git clone https://github.com/oahmaro/claude-codex-usage-widget.git
cd claude-codex-usage-widget
npm ci
npm run workspace:run
```

`npm ci` installs the build tools. `npm run workspace:run` builds the app and opens it.

The first time it opens:

- **It moves into your Applications folder.** The app copies itself to `~/Applications/Claude Codex Usage.app` and runs from there, so you can delete the folder you built it in.
- **It starts at login.** macOS may show a notice that a login item was added. You can turn this off from the card (see below).
- **macOS asks about the Keychain.** The card reads the login Claude Code saved in your Keychain. Click **Always Allow**. You'll be asked once for each Claude account.

Build the app on each Mac where you want it rather than copying the finished app. It's signed only for the Mac that built it, so a copy from somewhere else has to be approved in System Settings → Privacy & Security.

## Using the card

- **Move it** by dragging. It remembers where you put it.
- **Right-click it** (or Control-click) for a menu:
  - **Show 5-hour limit.** On at first. Turn it off to see only the weekly limits.
  - **Animations.** Off at first. On makes numbers count to their new value, light drift through the bars of whatever is working, and nearly full bars throw off sparks. That costs some CPU, and so battery, while the card is in view.
  - **Open at login.** On at first.
  - **Quit Claude Codex Usage.**

The card checks for new numbers every 30 seconds.

## Update

Quit the card from its right-click menu, then in the folder you cloned:

```sh
git pull
npm ci
npm run workspace:run
```

## Uninstall

1. Right-click the card, turn off **Open at login**, then choose **Quit**.
2. Delete `~/Applications/Claude Codex Usage.app` and the folder `~/Library/Application Support/Claude Codex Usage/`.
3. Forget its saved settings: `defaults delete local.claude-codex-usage`.

If you deleted the app without step 1, also delete `~/Library/LaunchAgents/local.claude-codex-usage.plist`.

## Where the numbers come from

Nothing is sent anywhere except to the services you're already signed in to.

- **Claude:** limits are asked from Anthropic using the login Claude Code keeps in your Keychain. The card never renews that login itself. If it runs out, open Claude Code and the card picks up the new one.
- **Codex:** limits come through the `codex` command, which keeps its own login.
- **GitHub:** minutes come through the `gh` command, every 15 minutes.
- **Live, totals and Spend:** these come from the session logs Claude Code and Codex already keep on your Mac.

The card keeps its own readings in `~/Library/Application Support/Claude Codex Usage/`.

### More detail

- **More than one Claude account.** Each gets its own column, named after its email provider ("Gmail", "Work"); hover a column to see the full email. The card finds every Claude Code profile: the normal `~/.claude`, any folder named `~/.claude-*`, and `CLAUDE_CONFIG_DIR`. To keep two accounts live, sign the second one in to its own profile, for example `CLAUDE_CONFIG_DIR=~/.claude-work claude`, then `/login`. An account that hasn't been used for a while shows its last reading, faded, for up to a week, because Claude Code only renews a login while it runs. With two Claude columns, Codex moves to its own row under them.
- **Codex on the free plan** leaves the card, and comes back when Codex reports a paid plan again.
- **Spend** prices the logs at public API list rates, which live in `widget/lib/pricing.mjs`.
- **GitHub Actions.** The line shows the first GitHub Enterprise organization you own: minutes used this month out of the plan's 50,000, and a daily average. Windows and macOS minutes count at their list price in Linux minutes, the way GitHub counts them against the allowance. GitHub doesn't report the allowance, so the 50,000 comes from the plan name (`INCLUDED_MINUTES_BY_PLAN` in `widget/lib/github.mjs`). Without `gh`, its login, or an Enterprise organization, the line isn't shown.
- **The Claude usage request isn't a public API.** It presents itself as the Claude Code installed on your Mac (`claudeCodeUserAgent` in `widget/lib/claude.mjs` reads the version that `~/.local/bin/claude` points to). The same request reports Claude's free limit resets, shown as a `+1` pill next to the plan. Anthropic only sends those to a recent Claude Code. If the pill disappears while claude.ai still lists a reset, update Claude Code, or bump `CLAUDE_CODE_FALLBACK_VERSION` when Claude Code isn't installed at that path. If the Claude column suddenly fails while Codex still works, check this first.

## Develop

```sh
npm test
node widget/fetch.mjs --mock
```

The second command prints the sample data the card can be built against.

## License

MIT
