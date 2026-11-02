# Tasks pane for Claude Code

A pane beside the chat that lists every Claude Code session on this machine, sorted by what it needs from you:

- **Needs you**: a session waiting for your approval (a command, a file edit, a plan), a decision (a question it asked, the next-step box it ended its turn with, or a reply that asks you something or hands a decision back), or a session that says it is blocked without you. Each card shows what is asked, why, which session and folder, and how long it has waited. When the reply ends with a numbered list (options, or what is left to do), each item is on the card with **+ Later**.
- **Later**: the items you kept with **+ Later**, from any session. They stay after you answer the session, and after it ends, until you mark them **✓ Done** or **Remove** them.
- **Running**: sessions that are working, with their task list (steps done, the current step, what comes next, a progress bar) and the tool call in flight right now, such as `▸ Bash · Run the unit tests`.
- **Done recently**: the tasks finished in the last 24 hours, one row per request you typed (a session that did three things today shows three), with what you asked, which session, and its recap. The range can be set to 6 hours, 24 hours, 3 days or 7 days.
- **All**: every session and its state.

**Open session →** jumps to that session in the Claude desktop app.

<p align="center">
  <img src="docs/screenshots/pane.png" alt="Tasks pane with demo sessions: a blocked session, a decision and an approval under Needs you, two running sessions with their steps and the tool in flight" width="480">
</p>

<p align="center"><sub>The made-up sessions of <code>/tasklist demo</code>.</sub></p>

A **Tasks** button above the prompt, in every session, opens the pane. When other sessions need you it reads **Tasks N**, and a line under the buttons names the most urgent one (`Tasks · Build waits for your approval · 1 more`). When nothing needs you, the line says what is running (`Tasks · 2 running · Build: step 2/4: Run the tests`). So you can stay in one chat and still follow the others.

<p align="center">
  <img src="docs/screenshots/band.png" alt="The band above the prompt: Tasks 3 beside the other plugins' buttons, and the line 'Tasks · Checkout redesign waits for your approval · 2 more'" width="560">
</p>

**Toasts** tell you as it happens when another session reaches a step, asks for your approval or a decision, gets blocked, or finishes. **Notify** in the pane's header picks which of these you get.

Nothing is sent to a model: the pane reads files Claude Code already writes on this machine, so following the sessions costs no tokens.

## Install

```bash
claude plugin marketplace add https://git.verzth.work/ai/claude-tasklist.git
```

```bash
claude plugin install tasklist@claude-tasklist
```

Then run `/reload-plugins` (or start a new session) and open the pane with the **Tasks** button above the prompt, or `/tasklist`. (The command is not `/tasks`: in the desktop app that opens its own Background tasks panel.)

Requires Node.js 18 or newer on `PATH`: the session reader runs as a small Node script (`bridge/scan.mjs`, and `bridge/watch.mjs` while the pane is open).

## Using it

| Control | What it does |
| --- | --- |
| **Tasks N** (above the prompt) | Opens the pane. N counts what other sessions need from you. |
| `/tasklist` | Opens the pane. `/tasklist refresh` reads the sessions again now. `/tasklist demo` fills the pane with made-up sessions to try it out; run it again to see your own. |
| **Needs you / Later / Running / Done / All** | The first tab shows the sections together; the others show one list each. |
| **+ Later** | Keeps an item of a reply's numbered list in Later. The card then says *In Later*. |
| **✓ Done** / **Remove** (in Later) | Done moves the item to Done recently; Remove drops it. |
| **Open session →** | Opens that session in the desktop app (`claude://claude.ai/epitaxy/local_…`, the link the app itself gives a session). Sessions started in a terminal have no such link. |
| **Ignore** | Hides a Needs-you card until that session asks something new: a new question, approval or blocker brings it back. **N ignored · Show** lists the hidden ones, with **Unignore**. |
| **Clear list** | Empties Done recently. A session that finishes again shows up anew. |
| **Last 24 h** | How far back Done recently reaches: cycles 6 h → 24 h → 3 days → 7 days. A longer range reads each transcript again, further back, once. |
| **Show steps / Hide steps** | Shows a running session's whole task list or only its current step. |
| **Show more** | Done recently shows 10 tasks; this shows the rest. |
| **↻ Refresh** | Reads the sessions again now. |
| **Notify: …** | Cycles the toasts about other sessions: every step → needs you & finished → off. |

Ignore and Clear list only change this list. They never touch the session itself.

Ignore, Clear list, Notify, the range and the Later list are shared by every session: set them in one pane, and the panes and buttons of the other sessions follow within a second or two. Which steps and sections are shown stays with each pane.

While the pane is open, a small watcher (`bridge/watch.mjs`) checks every session about once a second and updates the pane whenever something changed: a step reached, a tool started or finished, a question, a finish. There is no need to press Refresh. Each check is cheap: of each transcript, only what was appended since the last check is read.

While the pane is closed, the button above the prompt is kept current by a one-shot scan: every 2 seconds the plugin checks whether any session's status file, or its report file under `~/.claude/tasklist/live/`, changed, and scans again when one did. Each session's copy of the plugin rewrites its report file when it reaches a step, wraps up or waits for an approval.

Other plugins can draw in the same band above the prompt. Plugins that follow the same layout keep all their buttons in one row and add their info lines in a list below it, so a long line never pushes a button aside.

## Where each item comes from

| Item | Source |
| --- | --- |
| Sessions | `~/.claude/sessions/<pid>.json`, the small status file every running session writes (name, folder, busy or idle). Sessions whose process has ended, and new sessions with nothing typed yet, are left out. |
| Tasks and steps | The session's transcript (`~/.claude/projects/…/<session>.jsonl`): each request you typed starts a task, and its task list is replayed from the session's own updates. A background task's notification continues the task it belongs to. The first read goes back as far as Done recently reaches (at most 48 MB of transcript for a day or less, 160 MB for longer); after that, only what was appended is read. |
| Decision | The next-step box a turn ended with (a question with answer buttons), a question the session is waiting on (`AskUserQuestion`), or a plain reply that asks something: a question in its last lines, or wording that hands a decision back, such as *decide*, *needs your go-ahead*, *let me know*, *keputusan* or *tolong konfirmasi*. A reply that passes on the ask of a session it links to, such as one it started, shows only until that session moves on: once you answer it there, or it shows its own card, the copy is left out. |
| Blocked | A turn that ended saying it cannot go on without you. |
| Listed items | The numbered list (counted from 1, at least two items) that the session's last reply ends with, with at most a few lines after it. Lists inside code, and lists followed by more explanation, are left out. |
| Running tool | The last tool call in the transcript that has no result yet. |
| Approval | Reported by each session's own copy of this plugin: when a tool call has to wait for your permission, the session writes it to `~/.claude/tasklist/live/<session>.json` and clears it once the call is answered or the turn ends. A terminal session waiting on a dialog is read from its status file. |
| Done | Each finished request the session answered, with its recap from the next-step box, or the start of its reply. Each session keeps up to 40 tasks per day of the range, 150 at most. |

### Limits

- Approvals, and step changes the moment they happen, come only from sessions that have this plugin loaded. A session started before you installed it shows them after `/reload-plugins`; until then its steps still show, within a few seconds.
- A plain reply counts as asking by its wording alone, so now and then a reply that only mentions a decision shows up in Needs you. **Ignore** hides it until the session replies again.
- A session in bypass permissions mode (or *don't ask*) settles its asks on its own, so they are not shown as approvals. The mode is the one the session's transcript recorded with your last prompt, so after you switch modes the change shows with your next prompt.
- The pane cannot tell which listed item a session went on to do, so nothing leaves Later on its own: mark it done or remove it.
- After you approve a long-running command, its card stays until the command finishes: the plugin hears about the call again only when it ends.
- `CLAUDE_CONFIG_DIR` is honoured when it is set; otherwise `~/.claude` is read.

## Privacy

Everything stays on this machine. The pane reads local files and writes only:

- `~/.claude/tasklist/live/<session>.json`: the tool name and a short excerpt of its input, such as the command, while it waits for your approval.
- `~/.claude/tasklist/cache/<session>.json`: where the reader stopped in each transcript, and short summaries of the tasks within the range. Dropped two days after the session ends.
- `~/.claude/tasklist/settings.json`: the settings every session shares (ignored cards, when the list was cleared, the Notify choice, the range), and the Later list: each item's text, its session's name and folder, and when it was kept or done. Items marked done are dropped after 7 days.
- In the plugin's own storage, per session: which steps and sections are shown.

Nothing is uploaded or sent to a model.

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

`node bridge/scan.mjs` prints what the pane reads, as one JSON line; `node bridge/watch.mjs` prints a new line each time it changes. Both take `--history-hours N` (default 24).

## License

MIT
