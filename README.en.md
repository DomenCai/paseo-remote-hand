# Remote hand

[中文](README.md) | English

Remote hand is a Paseo plugin. The **hand** is the local machine that holds your projects; the **brain** is the machine that runs the agent. Any machine can take both roles. On the hand, pick the provider named after a brain and one of its models: the session for the chosen provider runs on the brain, and in the default **remote mode**, project reads, writes, and commands are carried out by the hand's tools. **Mirror sessions** can sync text files to the brain so the agent can use its native read/edit/search tools while running builds, tests, git, and Paseo commands on the hand and writing changes back.

The two sides set up a protected Noise channel through the plugin's own relay endpoint. The default is `relay.paseo.sh:443`; a self-hosted relay must speak the same v2 protocol and have a valid TLS certificate. You don't need to enable the Paseo daemon relay or exchange daemon pairing links. A pairing code is valid for five minutes and works only once; hand it to the intended device through a private channel. You can enable [EasyTier direct connections](docs/direct.md) on both sides, which requires a self-hosted rendezvous node ([one-click deploy script](deploy/rendezvous.sh); [setup notes](docs/direct.md#自建会合节点) in Chinese); pairing still goes through the configured relay.

## Installation

- **Illustrated guide**: the [installation guide](docs/install-guide.en.md) covers everything from prerequisites to pairing and first use, with a screenshot for each step.
- **Let a coding agent install it**: send the link to the [install manual for coding agents](docs/install-agent.en.md) to any coding agent and say "read this document and install this plugin for me":

  ```text
  Read https://github.com/DomenCai/paseo-remote-hand/blob/main/docs/install-agent.en.md and install this plugin for me
  ```

Below is a short summary of installing from the command line. Install Paseo 0.17.3 or later on both sides and turn plugins on. The brain must be able to run the chosen provider inside Paseo. The plugin injects MCP into its own sessions, so you don't need the daemon's MCP injection or Claude's Paseo Tools. On each of the two machines, run:

```sh
paseo plugin install git:DomenCai/paseo-remote-hand
```

Paseo clones the repository and runs `npm ci --omit=dev --ignore-scripts`. After installing, open Paseo's Plugins page and click Remote hand; its details page has a **Remote machines** tab (hand) and a **Devices using this machine** tab (brain). `paseo plugin ls remote-hand --json` shows the install directory as `path`; run the `dev/*.mjs` scripts from that directory.

For development you can also install from a local directory: run `npm ci --omit=dev --ignore-scripts` in the plugin directory, then `paseo plugin install "$PWD"`. After changing server code, run `paseo plugin reload remote-hand`.

## Pairing and revocation

Run the following commands in each machine's plugin directory. The dev tools only connect to the local daemon; if you use a custom Paseo home, set `PASEO_HOME` to that instance's directory first.

1. On the **brain**, check the endpoint and send an invite once `status` is `connected`.

   ```sh
   node dev/rpc.mjs endpoint.get
   node dev/rpc.mjs devices.invite '{"label":"My hand"}'
   ```

2. On the **hand**, read the pairing code into a temporary shell variable and pass it to the preview through standard input. The read command below works in zsh and bash. Don't put the pairing code in your command history.

   ```sh
   read -rs pairing_code
   printf '%s' "$pairing_code" | node -e 'console.log(JSON.stringify({pairingCode:require("node:fs").readFileSync(0,"utf8")}))' | node dev/rpc.mjs brains.preview -
   ```

3. Check the preview, then add the brain. If the preview lists risks, read them and put the confirmed codes in `acknowledgedRiskCodes`; the example below is for a preview with no risks.

   ```sh
   printf '%s' "$pairing_code" | node -e 'console.log(JSON.stringify({pairingCode:require("node:fs").readFileSync(0,"utf8"),name:"My brain",acknowledgedRiskCodes:[]}))' | node dev/rpc.mjs brains.add -
   unset pairing_code
   node dev/watch.mjs brains.watch
   ```

4. On the **brain**, list and revoke devices using the matching `deviceId` from the snapshot. The hand's subscription then shows the brain as `revoked`.

   ```sh
   node dev/watch.mjs devices.watch --once
   node dev/rpc.mjs devices.revoke '{"deviceId":"<deviceId>"}'
   ```

`brains.remove` deletes the local device key and brain record and tries to revoke the remote identity. If it returns `remoteRevoked: false`, the local side is removed but the remote revocation wasn't confirmed; you can revoke it again from the brain's device list.

The brain can switch relays with `node dev/rpc.mjs endpoint.set-relay '{"relay":"relay.example.com:443"}'`. Before switching, it tells online hands to save the new address and reconnect automatically. The existing endpoint key and device identities are kept, and unused invites become invalid. Run `node dev/watch.mjs endpoint.watch` to see the registration status; if registration fails, `lastError` in the snapshot has the reason.

A hand that was offline during the switch can copy the new `host:port` from the brain and reconnect manually, keeping its existing identity:

```sh
node dev/rpc.mjs brains.set-relay '{"brainId":"<brainId>","relay":"relay.example.com:443"}'
```

## Usage

1. The hand registers one provider per brain. Its label is the display name you gave the brain, and its ID looks like `remote-hand-<first 12 characters of brainId>`; `paseo provider ls` lists it. Unless **Allow mirror** was explicitly disabled for that brain, the hand also registers an additional `remote-hand-<first 12 characters of brainId>-mirror` provider. On the hand, run `paseo provider models <provider id>` and copy a model ID of the form `<provider>/<model>`. The brain's **Devices using this machine** tab can limit which providers are offered; **Available models** on the brain's page on the hand further limits which models appear in the model picker. Adding, removing, renaming a brain, or toggling **Allow mirror** reloads the plugin, which disconnects remote sessions running on the hand.
2. Start a session from a project directory on the hand. For example:

   ```sh
   paseo run --no-wait --new-workspace local --provider 'remote-hand-<first 12 characters of brainId>' \
     --model 'claude/<model>' --cwd "$PWD" \
     'Read the first line of README, then run ls and report the results'
   ```

   `--new-workspace local` creates a new workspace for the given directory. Without it, Paseo may reuse the current agent's or terminal's workspace.

   Omit `--mode`, or pick **Use brain default** in the app, to use the default mode the brain has for the selected provider. On the brain, **Devices using this machine** → **Access control** → **Let devices choose permission modes** is off by default: each provider then offers only its default mode, and requests for any other mode are rejected. Turned on, devices can pick any mode the provider offers, including full access. Agents on the brain can also use the brain's own tools, so turn it on only for devices you trust. When creating a session, the app's mode list merges the options offered by each brain. Cursor's hand tools still ask for approval.
3. Use the **hand agent ID** returned by the command to view the timeline, wait, or stop. If a permission request appears, answer it with its request ID.

   ```sh
   paseo wait <agentId>
   paseo logs <agentId>
   paseo stop <agentId>
   paseo permit ls
   paseo permit allow <agentId> <requestId>
   ```

For generic ACP providers, the first user message the brain receives includes the project instructions. The hand's live and history timelines show the user's original text.

The restricted level is the default. A new session authorizes the project's real path when it sends its first message; file tools and `hand_view` can only access authorized projects, `hand_bash` is refused, and `hand_paseo` can only query providers and models. To run shell commands on the hand, switch that brain to the full level:

```sh
node dev/rpc.mjs brains.set-policy '{"brainId":"<brainId>","policy":"full"}'
```

The full level lets the brain use the hand tools to access any file, shell (`hand_bash`), and whitelisted `hand_paseo` subcommands that the daemon's user can access. Enable it only for brains you trust. To go back to the restricted level, set `policy` to `restricted`.

The protocol and session mode determine the tools. The set is fixed at session creation; upgrading does not add new tools to existing sessions.

- **`hand_view`**: inspects images on the hand (available at both permission levels, with per-path authorization). The brain and its model provider receive either a processed preview or the original image; originals may retain metadata.
- **`hand_paseo`**: invokes the hand’s local `paseo` without a shell and blocks cross-daemon flags such as `--host` and `--home`. Restricted allows only `provider ls` and `provider models`, rejecting `run`, `send`, `ls`, `wait`, `logs`, `inspect`, `--mode`, and `--env`. Full also allows the listed agent operations, `archive <id> [--force]`, and `permit ls`, `permit allow`, and `permit deny` for a subagent's pending permission requests. On Full, `run` without `--mode` uses `auto` for claude and antigravity and `auto-review` for codex; other providers use their own default. Neither level exposes `stop` through `hand_paseo`.

Both levels can read selected personal skills with `hand_skill`. Only full access can call enabled Streamable HTTP MCP tools. Credentials stay on the hand; additions apply to new sessions and revocation blocks subsequent calls.

The hand and brain must use the same Remote Hand protocol version. This build uses v4 and refuses connections from older versions, including regular remote sessions. Finish active turns and confirm writeback before upgrading both plugins.

### Mirror sessions (optional)

The mirror provider is available by default, while ordinary remote mode remains the default choice when no mode is specified. To opt in for one session, select **Machine · 镜像** in Paseo or use `--provider 'remote-hand-<first 12 characters of brainId>-mirror'`. The first message starts the file sync. Each conversation has its own mirror of the selected worktree. Native Claude subagents share their parent’s mirror. Mirror sessions require a Git worktree and a hand and brain that both support mirror root checks. Restricted access still cannot run `hand_bash`. You can turn off **Allow mirror** for an individual brain under **Remote machines**; the plugin reloads.

- **Default start**: currently supports **Current workspace** (including uncommitted changes). **New worktree** (starting from a commit without uncommitted or untracked files or dependencies) is currently unavailable pending Paseo verification; explicit Paseo worktree arguments still take precedence.
- **Sync and tools**: default selection follows Git ignore rules (including `.git/info/exclude` and global excludes), syncing text files to the brain so the agent can use its native read/edit/search tools. Binary files stay on the hand, and executable configs under `.claude/` and `.codex/` are excluded. Mirror sessions drop `hand_write` and `hand_edit` while keeping read-only tools, `hand_bash`, `hand_paseo`, `hand_view`, and `hand_sync`. Work starts with a pull and finishes with a push. Use `hand_sync` with explicit paths between those points. Running a shell or Paseo command does not sync files. Writebacks never touch the git staging area.
- **Inspect and resolve conflicts**: `hand_sync {"op":"status"}` lists pending paths and change types on both sides. `hand_sync {"op":"diff","paths":["src/a.ts"]}` shows a read-only line diff for one text file (`-hand`, `+brain`). Ordinary pulls and pushes stop before making new writes if they detect a conflict in scope. After inspecting the diff and keeping any brain edits you need, use `hand_sync {"op":"pull","paths":["src/a.ts"],"force":true}` to replace that conflicted brain file with the hand version, then edit and push normally. Force pull still checks both versions; there is no force push to the hand. An earlier batch with an unknown outcome is recovered from its existing record.
- **Other manual sync**: A scoped ordinary pull may include Git-ignored text files in this mirror. For code generation, push the inputs, run the generator on the hand, then pull the outputs.
- **Local mirrors**: On the brain, open **Devices using this machine** → **Local mirrors** to list copies by source hand, request to open a folder on the brain, or confirm removal of one local copy. Removal is blocked by an online hand's pending sync or writeback, or a running brain session. You can also manage copies from offline hands; edits that only exist in the removed copy may be lost. Global EasyTier settings are under **Direct acceleration**.
- **Background tasks**: the Subagents menu in the hand conversation includes both native provider tasks on the brain and Paseo children on the hand. An idle parent turn does not by itself mean writeback is complete.
- **Archive**: archiving the hand conversation removes its working copy only when both sides confirm it is clean and idle. An offline or unverified copy is kept. Other conversations and the shared cache are unaffected.
- **Writeback status**: the session’s **Mirror writebacks** panel distinguishes model state from writeback state. Expand a turn to see its written paths and total count.
- **Security and limitations**:
  - Mirroring stores source files on the brain's disk; it is not a sandbox.
  - Because default selection follows Git ignore rules, `.env` and secret files that are not ignored or are already tracked will be synced to the brain.
  - Revoking a project or turning off **Allow mirror** stops future syncs and asks the brain to clean up, but cannot guarantee deletion of files already copied.
  - Keeping brain native Bash to read-only commands is only a usage convention; the plugin cannot enforce it.
  - You can send follow-up messages while a mirror turn is running. A message waits if writeback is already underway.
  - Operate mirror sessions from the hand. Mirror sessions are hidden from the brain’s default list, but remain accessible by ID.

## Windows hand

- Use Paseo 0.17.3 or later and Node 20.19+, and make sure the local daemon and `dev/*.mjs` read the same `PASEO_HOME`. The default is `%USERPROFILE%\.paseo` for the current account; prefer an absolute path when customizing it. Paseo expands `~/` but not `~\`. The dev scripts read `paseo.pid`, `server-id`, and `local-credential` from that directory and only connect to a local named pipe or loopback TCP. You can also pair directly in the app.
- Keep the Paseo home in a private NTFS user directory. `state.json` and its temporary write files contain device private keys, and Windows `0600` / `0700` modes don't stop other accounts from reading them. The plugin relies on ACLs inherited from the directory and doesn't set Windows ACLs itself. Restrict other accounts' access to a custom directory first; you can check the plugin state directory's permissions with `icacls (Join-Path $env:PASEO_HOME 'plugin-data\remote-hand')` (set `$env:PASEO_HOME` to the directory the daemon actually uses first). Don't put it in a shared folder, on a network drive, or on a volume that can't provide per-account ACLs.
- Projects use absolute paths with a drive letter (such as `C:\Work Space\repo`) or plain UNC paths. The restricted level authorizes by real directory; drive-relative paths, device paths, NTFS data streams, and named pipes are rejected. Creating files requires a file system that supports hard links. Overwrites replace the file with a temporary file, and on Windows the target file's own ACLs aren't copied, so don't let the tools overwrite such files until you've verified the behavior. Behavior with network shares, long paths, and files locked by other processes depends on the file system and Windows settings.
- At the full level, `hand_bash` prefers PowerShell 7 (`pwsh.exe`) from PATH, then the system Windows PowerShell, and skips profiles at startup. Cancellation uses `taskkill /T /F`; child processes that left the process tree, or whose parent exited first, may not be reclaimed. The plugin UI currently has no Git Bash option.
- Not yet verified on real Windows hardware. Still to test: installation and outbound relay pairing, reusing the device identity after restart, named-pipe connections, paths with spaces and different casing, rejecting junctions that escape the project, ACLs and locked files, and PowerShell and process-tree cancellation.

## Uninstall

1. On the hand, remove each brain with `brains.remove`. If the remote revocation isn't confirmed, revoke it with `devices.revoke` on that brain.
2. On each machine, run `paseo plugin remove remote-hand`. The plugin state directory is kept so a reinstall can reuse the identity.

## Known issues

- The brain's native tools remain available. The plugin describes the project location and the `hand_*` tools through the system prompt or the first user message, but the model may still call the brain's native tools. Keeping brain native Bash to read-only commands is only a usage convention and cannot be enforced by the plugin. The tool prefix shown in the timeline depends on the selected provider. The restricted level only constrains the hand's tools.
- Mirror sessions need a git worktree and support on both machines. See [Mirror sessions](#mirror-sessions-optional) for sync and brain-side access details.
- Catalogs and tool output go through the relay; regular requests and stream-open parameters have a 128 KiB frame limit. If the connection drops while a write or command is running, its result may be unknown; check the project and timeline before retrying.
- Thinking levels can only be chosen when creating a session and can't be changed once it starts. The levels come from that model's settings on the brain; if the brain runs an older plugin version, its models show no levels and use the brain's default.
- **Max running sessions per device** counts sessions that are starting or working on a turn; a Linux brain allows at most 2. At the limit, the device can't prompt a new or idle session; in remote mode, this concurrency limit does not block follow-up prompts to an already running session. Claude has passed cross-machine acceptance testing; Codex, Antigravity, Grok, Kimi, and Pi have passed cross-machine hand file-read checks.

## State and development

Endpoint and device state is stored in `$PASEO_HOME/plugin-data/remote-hand/state.json`. On POSIX the directory mode is `0700` and the state file is `0600`; Windows relies on directory ACLs, see [Windows hand](#windows-hand). The directory is kept after the plugin is removed, so a reinstall can reuse the identity. Don't copy or share this directory.

Run the local type check and device authentication tests (tests need Node 22.18+):

```sh
npm ci --ignore-scripts
npm run typecheck
npm test
```

For M1a integration, see the [application protocol](docs/protocol.md). For the low-level tests and integration notes of the optional direct connection, see [EasyTier direct connection](docs/direct.md) (both docs in Chinese).

## License

[Apache-2.0](LICENSE). See [NOTICE](NOTICE) for attribution to the original project. Dependencies keep their own licenses.
