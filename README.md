# Tasks pane for Claude Code

A pane beside the chat that lists every Claude Code session on this machine, sorted by what it needs from you:

- **Needs you**: a session waiting for your approval (a command, a file edit, a plan), a decision (a question it asked, or the next-step box it ended its turn with), or a session that says it is blocked without you. Each card shows what is asked, why, which session and folder, and how long it has waited.
- **Running**: sessions that are working, with their task list (steps done, the current step, what comes next, a progress bar) and the tool call in flight right now, such as `▸ Bash · Run the unit tests`.
- **Done recently**: sessions that finished in the last day, each with its recap.
- **All**: every session and its state.

**Open session →** jumps to that session in the Claude desktop app. A button above the prompt, **Tasks N**, shows in every session how many sessions need you and which one is most urgent; when nothing does, the line beside it says what is running (`● 2 running · Build: step 2/4: Run the tests`). So you can stay in one chat and still follow the others.

**Toasts** tell you as it happens when another session reaches a step, asks for your approval or a decision, gets blocked, or finishes. **Notify** in the pane's header switches between every step, only what needs you and finishes, and off.

Nothing is sent to a model: the pane reads files Claude Code already writes on this machine, so refreshing costs no tokens.

## Install

```bash
claude plugin marketplace add https://git.verzth.work/ai/claude-tasklist.git
```

```bash
claude plugin install tasklist@claude-tasklist
```

Then run `/reload-plugins` (or start a new session) and open the pane with the **Tasks** button above the prompt, or `/tasks`.

Requires Node.js 18 or newer on `PATH`: the session scan runs as a small Node script (`bridge/scan.mjs`).

## Using it

| Control | What it does |
| --- | --- |
| **Tasks N** (above the prompt) | Opens the pane. N counts what other sessions need from you. |
| `/tasks` | Opens the pane. `/tasks refresh` reads the sessions again now. |
| **Needs you / Running / Done / All** | The first tab shows the three sections together; the others show one list each. |
| **Open session →** | Opens that session in the desktop app (`claude://code/continue?session=…`). Sessions started in a terminal have no such link. |
| **Ignore** | Hides a Needs-you card until that session asks something new: a new question, approval or blocker brings it back. **N ignored · Show** lists the hidden ones, with **Unignore**. |
| **Clear list** | Empties Done recently. A session that finishes again shows up anew. |
| **Show steps / Hide steps** | Shows a running session's whole task list or only its current step. |
| **↻ Refresh** | Reads the sessions again now. |
| **Notify: …** | Cycles the toasts about other sessions: every step → needs you & finished → off. |

Ignore and Clear list only change this list. They never touch the session itself.

Each session's copy of the plugin reports its own progress: when it reaches a step, wraps up a turn or waits for an approval, it rewrites its small file under `~/.claude/tasklist/live/`. Every 2 seconds the plugin checks whether any of those files or any session's status file changed (a directory listing, nothing more) and reads the sessions again as soon as one did. While the pane is open it also watches the transcripts of working sessions, so the tool in flight stays current. Without any change, the sessions are read every 5 seconds while one is working and once a minute otherwise.

## Where each item comes from

| Item | Source |
| --- | --- |
| Sessions | `~/.claude/sessions/<pid>.json`, the small status file every running session writes (name, folder, busy or idle). Sessions whose process has ended, and new sessions with nothing typed yet, are left out. |
| Steps | The session's own task list, replayed from its transcript (`~/.claude/projects/…/<session>.jsonl`). Only the end of the transcript is read: 1 MB, or 8 MB when the current turn started earlier. |
| Decision | The next-step box a turn ended with (a question with answer buttons), or a question the session is waiting on (`AskUserQuestion`). |
| Blocked | A turn that ended saying it cannot go on without you. |
| Running tool | The last tool call in the transcript that has no result yet. |
| Approval | Reported by each session's own copy of this plugin: when a tool call has to wait for your permission, the session writes it to `~/.claude/tasklist/live/<session>.json` and clears it once the call is answered or the turn ends. A terminal session waiting on a dialog is read from its status file. |
| Done | The recap of the last next-step box, or the last thing the session said. Kept for a day. |

### Limits

- Approvals, and step changes the moment they happen, come only from sessions that have this plugin loaded. A session started before you installed it shows them after `/reload-plugins`; until then its steps still show, within a few seconds.
- After you approve a long-running command, its card stays until the command finishes: the plugin hears about the call again only when it ends.
- `CLAUDE_CONFIG_DIR` is honoured when it is set; otherwise `~/.claude` is read.

## Privacy

Everything stays on this machine. The pane reads local files and writes only `~/.claude/tasklist/live/<session>.json` (the tool name and a short excerpt of its input, such as the command, while it waits for approval) and its own settings (ignored items, when the list was cleared). Nothing is uploaded or sent to a model.

## Development

```bash
claude plugin test .
```

```bash
node --test tests/bridge/*.spec.mjs
```

```bash
claude plugin validate .
```

`node bridge/scan.mjs` prints what the pane reads, as one JSON line.

## License

MIT
