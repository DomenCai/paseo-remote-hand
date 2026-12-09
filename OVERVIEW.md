Remote hand runs an agent on another machine while it works on a project on this machine. The machine that holds the project is the **hand**. The machine that runs the agent is the **brain**. Any machine can take either role, or both.

On the hand, start a session with the brain's provider, named after the brain, and pick one of its models. The session runs on the brain with that brain's provider, such as Claude or Codex. In the default **remote mode**, file reads, writes, searches and shell commands for the project run on the hand, so the project never has to be copied to the brain.

You can also opt in to **mirror sessions** per brain (requires mirror-capable versions of Remote hand on both machines and a git worktree). Mirror sessions sync the project's text files to the brain so the agent can use its native read, edit and search tools, while git, builds, tests and Paseo commands still run on the hand when permitted. Edits are written back to the hand’s working tree without touching the git staging area. Both sides must negotiate support for `hand_view` and `hand_paseo`; upgrades do not add new tools to existing sessions.

## Setup

- Install Paseo 0.16.1 or later on both machines, turn plugins on and install Remote hand on both. The brain must be able to run the chosen provider in Paseo.
- On the brain, open the plugin's **Connected devices** tab and create a pairing code. The code is valid for five minutes and works once. Send it to the hand through a private channel.
- On the hand, open the **Remote machines** tab, paste the code, review the risk notices and add the brain. It then appears as a provider of its own in the model picker, named with the display name you gave it.
- The two machines talk over an end-to-end encrypted channel through a relay. The default relay is `relay.paseo.sh:443`. You can use your own relay that speaks the same protocol and has a valid TLS certificate. You do not need the Paseo daemon relay or daemon pairing.

The [README](https://github.com/DomenCai/paseo-remote-hand#readme) and the [illustrated install guide](https://github.com/DomenCai/paseo-remote-hand/blob/main/docs/install-guide.en.md) cover setup step by step, including command-line pairing.

## Controls on the brain

- **Connected devices** lists paired devices, whether they are online and how many sessions each is running. You can revoke a device at any time.
- **Allowed providers** limits which providers paired devices can use. By default all providers are allowed.
- **Let devices choose permission modes** is off by default. While it is off, a device can only use the brain's default mode for each provider. When it is on, a device can pick any mode the provider offers, including full access.
- **Max running sessions per device** limits how many sessions from one device can start or work at the same time. Idle sessions do not count. The default is 1 on a Linux brain, which allows at most 2, and 2 on other systems.

## Controls on the hand

- Each brain starts at the **Restricted** level. File tools and `hand_view` (image viewing) can only reach projects you started sessions in, `hand_bash` shell commands are refused, and `hand_paseo` allows only `provider ls` and `provider models`, rejecting `run`, `send`, `ls`, `wait`, `logs`, `inspect`, `--mode`, and `--env`. You can revoke a project from the brain's page.
- The **Full** level lets the brain's agent read and write any file, run shell commands (`hand_bash`), and invoke all eight subcommands listed above through `hand_paseo` with the hand user’s permissions. Neither level exposes `stop` through `hand_paseo`. Use Full only for brains you trust.
- **Allow mirror** (off by default) is independent of the permission level—a Restricted brain can also use mirror sessions, just without `hand_bash`. Turning it on registers an extra mirror provider for that brain; both sides need mirror support. Mirror sessions currently start from the current workspace (including uncommitted changes); automatic new worktree creation is not yet available pending Paseo support. The session’s **Mirror writebacks** panel shows per-turn model and writeback states when the hand’s Paseo host supports `addAgentPanel`; updating the plugin alone may not suffice.
- If the brain moves to another relay, you can update the address without pairing again.
- **Available models** allows every model by default; turn it off to check which models appear in the model picker. With none checked, the brain offers no models.
- Adding, renaming, removing a brain, or toggling **Allow mirror** reloads the plugin automatically. Remote sessions on the hand disconnect, and if the hand is also a brain, hand tools other devices are using are interrupted.

## Data and access

- Prompts, agent output, and the file contents and command output the agent requests travel between the two machines over the encrypted channel. The brain sends prompts and tool results to its own agent provider, as any session on that machine would. `hand_view` sends processed previews or original images to the brain and its model provider; originals may retain metadata.
- In mirror sessions, project text source files are stored on the brain's disk; mirroring is not a sandbox. File selection follows gitignore rules only (including `.git/info/exclude` and global excludes), so `.env` and secret files that are not ignored or are already tracked will be synced to the brain. Binary files stay on the hand. Revoking a project or turning off **Allow mirror** stops future syncs and asks the brain to remove its copy, but cannot guarantee deletion of files already copied.
- The agent on the brain keeps the brain's native tools. It can read and change files on the brain as the brain's Paseo user, within the selected permission mode. Keeping brain native Bash to read-only commands is only a usage convention and cannot be enforced by the plugin. A paired device can answer that agent's permission requests. Invite only devices you trust.
- On a shared brain, sessions from different devices are visible to each other in that brain's Paseo.
- The plugin connects to the local Paseo daemon with the daemon's local credential to create and manage agents. It stores its keys and paired devices in its Paseo plugin data directory.

## Optional direct connections

Experimental EasyTier direct connections can carry traffic after pairing instead of the relay. You turn them on in both machines and run your own rendezvous node. The setting notes that turning it on downloads the EasyTier program, which then comes from its GitHub releases or a mirror. You can also import the official ZIP yourself. The plugin checks a pinned hash before it extracts and starts the program.

## Limitations

- The model can still use the brain's native tools instead of the hand tools, so some actions can happen on the brain.
- Current behavior, pending user confirmation: mirror turns reject follow-up messages while running. Wait for the turn to finish and write back before sending the next message. Operate mirror sessions from the hand; default-list visibility and direct access by ID on the brain still need verification. Hiding a session is not access control.
- Requests and tool output have a 128 KiB frame limit. If the connection drops while a write or command is running, its result may be unknown.
- Claude has passed cross-machine testing. Codex, Antigravity, Grok, Kimi and Pi have passed cross-machine file-read checks.
- Windows hands have not been tested on real hardware.
