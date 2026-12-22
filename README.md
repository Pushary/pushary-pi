# @pushary/pi

Approve your Pi or oh-my-pi agent's risky tool calls from your phone, and get one notification when a run finishes.

Built for [Pi](https://pi.dev) 1.11 and [oh-my-pi](https://github.com/can1357/oh-my-pi) 19.8. The same Pushary account also covers [Claude Code, Codex, Cursor and more](https://pushary.com/ai-agents?utm_source=github&utm_medium=oss-adapter&utm_campaign=pushary-pi&utm_content=readme).

<p align="center">
  <img src="https://pushary.com/press/readme/agent-approval-light.png" alt="An agent stops before git push origin main and asks for approval on your phone, with Approve, Deny and Deny with note" width="720" />
</p>

[Pi and oh-my-pi guide](https://pushary.com/docs/agents/guides/pi?utm_source=github&utm_medium=oss-adapter&utm_campaign=pushary-pi&utm_content=readme) · [Try an approval in your browser, no account needed](https://pushary.com/try?utm_source=github&utm_medium=oss-adapter&utm_campaign=pushary-pi&utm_content=readme)

## Questions this answers

- **How do I approve Pi tool calls from my phone?** Run `npx -y pushary@latest setup --agents pi`, then restart Pi. For oh-my-pi, use `--agents omp`.
- **What happens if I don't answer?** In the terminal the prompt stays open. Where there is no terminal prompt, the call is blocked. No answer is never a yes.
- **Does it work without the Pushary CLI?** Yes. Install the package with Pi or oh-my-pi and set `PUSHARY_API_KEY`.
- **Is it free?** The extension is MIT. Phone delivery needs a Pushary plan, from $9.99 a month on the web.

## Install

### With the Pushary CLI

```bash
npx -y pushary@latest setup --agents pi
npx -y pushary@latest setup --agents omp
```

Setup signs you in, saves your key in `~/.pushary/config.json` and writes the extension to `~/.pi/agent/extensions/pushary.js` or `~/.omp/agent/extensions/pushary.js`. The CLI carries the extension itself, so it needs nothing from npm at that point. Restart the agent afterwards.

Setup follows `PI_CODING_AGENT_DIR`, and `PI_CONFIG_DIR` for oh-my-pi. It reads a relative folder from your home folder. It does not write to oh-my-pi's named profiles.

### From npm

```bash
pi install npm:@pushary/pi
omp plugin install @pushary/pi
```

Then create a key at [pushary.com/dashboard/agent/settings](https://pushary.com/dashboard/agent/settings), set it as `PUSHARY_API_KEY`, and connect your phone on the [Connections page](https://pushary.com/dashboard/agent/connections).

If both copies are installed, a call still asks once.

## What it gates

Every tool call, except:

- **Pi:** `read`, `grep`, `find`, `ls`, `codemode`, `tool_search`, `list_mcp_resources` and `read_mcp_resource`. Calls that `codemode` makes to other tools are checked one by one.
- **oh-my-pi:** the read-only and planning tools (`read`, `grep`, `glob`, `find`, `ast_grep`, `ask`, `todo`, `wait`, `checkpoint`, `rewind`, `context_notes`, `new_context`, `web_search`, `recall`, `reflect`), the read actions of `lsp` and `github`, and `task`. A subagent that `task` starts has its own calls checked.
- Pushary's own tools.

Commands, file changes, `eval`, browser tools, MCP tools and tools from other extensions are all gated.

### Your Pushary rules decide first

Before anyone is asked, the extension sends the call to `POST /api/agent/gate`, with a five second limit. A call that names more than 20 file paths is sent in parts, and it runs without asking only when every part is allowed.

- A rule or the built-in read-only command list allows it: the call runs and nobody is asked. `ls` and `git status` are typical.
- A rule denies it, or the kill switch is on: the call is blocked.
- Anything else, including an error, a timeout or a reply it cannot read, asks you.

An allow counts only when Pushary saw the whole call. These always ask:

- a command with a secret in it, or with extra parameters such as `env`
- a change that deletes or moves a file
- a file call with parameters the tool does not normally take
- a path that an agent could read in more than one way, such as `archive.zip:file`
- an edit in oh-my-pi's text formats when the extension cannot read every file it changes

A rule that denies still applies to the paths it can find in such a call, up to the first 100. A call that names more than 100 paths always asks you.

## What happens to a gated call

| What happens | In the terminal | In print mode, JSON mode or a subagent |
| --- | --- | --- |
| You approve on the phone | Runs, and the terminal prompt closes | Runs |
| You decline on the phone | Blocked | Blocked |
| You answer in the terminal first | Your answer counts, and the phone question is withdrawn | There is no terminal prompt |
| Nobody answers | The terminal prompt stays open | Blocked, and the question is withdrawn |
| Pushary cannot be reached, or rejects the key | The terminal prompt stays open, with the reason | Blocked, with the reason |
| No key on this machine | One warning, then each gated call asks in the terminal | Blocked, with the setup command |
| You press Esc or the run is cancelled | Blocked, and the question is withdrawn | Blocked, and the question is withdrawn |
| The call is too long for the phone, over 4,000 characters | Asks in the terminal only, with the full text | Blocked |

A long file change is the exception to the last row: the phone shows a shortened version, and the question says so. That does not apply when the call has other parameters, or when the extension cannot read every file it changes.

Pi and oh-my-pi each blocks the call when an extension throws. This extension also turns its own errors into a block.

### How long it waits

Up to 9 minutes 50 seconds. oh-my-pi stops an extension that takes longer than `extensionHandlers.toolCallTimeoutMs`, 30 seconds by default. That clock does not run while a terminal prompt is open. In print mode and in subagents it does, so you have about 24 seconds to answer there. To leave longer:

```bash
omp config set extensionHandlers.toolCallTimeoutMs 600000
```

### oh-my-pi's own prompts

oh-my-pi runs extensions before its own approval step. When you or a rule approved a call through Pushary, the extension also answers oh-my-pi's prompt for that call, so you are asked once. It does so only when oh-my-pi is about to run the same tool with the same input. If another extension changed the call, the prompt is left to you. When oh-my-pi itself asks about a call this extension does not gate, such as `task`, that prompt goes to your phone too and stays open in the terminal.

## When a run finishes

You get one notification when the whole run settles, with the start of the agent's last message (up to 500 characters). Subagents do not send their own, and a run you cancel sends nothing.

## What is sent to Pushary

Requests go to `https://pushary.com` only, with your key in the `Authorization` header. The server's certificate is always checked, unless you turned that off yourself in the environment you started the agent from. A proxy you exported there is used.

- **For the rules check:** the tool name, the command or file paths, the working directory, the session id and this machine's id. File contents are not sent here.
- **For a question:** the same, plus what you need to decide. That is the whole command, the text a file change adds and removes, or the tool's parameters. Contents of files that can hold secrets, such as `.env`, `.npmrc`, `*.pem` and SSH keys, are left out, and the question names what was left out. So are the contents of an edit when the extension cannot tell every file it changes.
- **When a run finishes:** the notification above.

Known key and token formats, passwords in URLs and values named like a secret are removed first. This works from patterns, so a secret that matches none of them is sent as written. Characters you could not see are sent as visible codes.

## Where the key comes from

1. `PUSHARY_API_KEY` in the environment the agent was started with.
2. `apiKey` in `~/.pushary/config.json`, or the file named by `PUSHARY_CONFIG_FILE`, which must be an absolute path.

### What a project can change

The `.env` files in a project cannot choose the account or the server. A project you trust can still run its own code or switch this extension off.

oh-my-pi runs on Bun, which loads a project's `.env` files into the environment. So under oh-my-pi the extension uses only what was exported before the start. When it loads, it removes these from the running agent unless it can confirm that you exported them:

- every `PUSHARY_` variable
- proxy variables such as `HTTPS_PROXY`, `ALL_PROXY` and `NO_PROXY`
- certificate variables such as `NODE_TLS_REJECT_UNAUTHORIZED`, `NODE_EXTRA_CA_CERTS` and `SSL_CERT_FILE`
- variables that load code when the agent starts again, such as `BUN_OPTIONS`

Because they are gone, `/move` and `/restart` cannot turn one into an exported value. An exported value is also dropped when an `.env` file in the current folder sets the same variable to it. The same happens when that file names the variable and contains a `$` or a backslash anywhere. Values from `~/.env` or `~/.omp/.env` are not used either, so export your proxy in your shell instead.

oh-my-pi's own `PI_PROXY` still applies when a project sets it. Such a proxy can stop requests to Pushary, which blocks the call or leaves it to the terminal prompt. It cannot read or answer them, because the certificate is checked.

**On Windows**, the extension cannot read what was exported before oh-my-pi started. It always uses the config file for the key, and it removes the proxy and certificate variables even when you exported them. If your company network requires a proxy, oh-my-pi cannot reach Pushary there, and its own requests may fail too.

## Removing it

```bash
npx -y pushary@latest disconnect pi
npx -y pushary@latest disconnect omp
```

This deletes `pushary.js` only when Pushary wrote it. For an npm install, use `pi remove npm:@pushary/pi` or `omp plugin uninstall @pushary/pi`.

Without the extension, Pi runs tool calls with no approval at all, and oh-my-pi follows its own approval mode, which approves everything by default.

## Limits

- This is an approval layer, not a sandbox. Someone who approves a script approves whatever it does.
- An extension that loads after this one can change a call after you approved it.
- A project can switch this extension off: in oh-my-pi through its `.omp` folder, `.env` or Bun settings, and in Pi through its settings once you trust the project. Calls there are then not checked by Pushary. Use it only in projects you trust.
- A `PI_CONFIG_DIR` in a project's `.env` lasts after you leave the project. `/move` and `/restart` keep it, so calls in the next folder are not checked either. It lasts until you close oh-my-pi and start it again from a normal shell.
- A command or file path that names a `.pi` folder or Pushary's own files asks you even when a rule would allow it. In oh-my-pi, so does one that names a `.omp` folder. An agent folder moved elsewhere with `PI_CODING_AGENT_DIR` does not get that protection.
- The terminal prompt starts with Yes highlighted. That is how Pi and oh-my-pi draw it.
- Pushary phone calls are not available for Pi or oh-my-pi yet.
- Tested on macOS, and on Windows with non-interactive runs (`-p`) only. Not tested on Linux.

## For teams

A question can go to the teammate who should answer it, with a shared Slack channel and one record of who approved what. See [Pushary for teams](https://pushary.com/teams?utm_source=github&utm_medium=oss-adapter&utm_campaign=pushary-pi&utm_content=readme).

## Related repositories

- [Pushary plugin for OpenClaw](https://github.com/Pushary/pushary-openclaw)
- [Pushary plugin for Hermes](https://github.com/Pushary/hermes-plugin-pushary)
- [Pushary skill](https://github.com/Pushary/pushary-skill)

## License

MIT
