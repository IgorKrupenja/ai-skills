---
name: claude-memory
description: Copy the user's claude.ai memory (what Claude remembers from their chats on claude.ai) into Claude Code as ~/.claude/rules/claude-ai-memory.md, which every Claude Code session loads. A launchd agent runs it daily at 17:30. Use when the user asks to sync, refresh or pull their claude.ai memory into Claude Code, says Claude Code doesn't know something they told Claude on claude.ai, or asks to install, check or remove the daily memory sync.
allowed-tools: Bash, Read
---

# claude-memory

claude.ai remembers things from the user's chats there (Settings > Capabilities > Memory), but
Claude Code can't see that memory. `sync.ts` reads it in a background tab of the skills-kit
browser, where the user is signed in to claude.ai, and writes it to
`~/.claude/rules/claude-ai-memory.md`. Claude Code loads every file in `~/.claude/rules/` in every
session, so the memory reaches all projects. The file lives outside every repo and is rewritten
only when the memory changed. Edits belong on claude.ai: the next sync overwrites the file.

## How to run

```bash
bun "${SKILLS_DIR:-$HOME/.claude/skills}/claude-memory/sync.ts"
```

It prints whether the memory changed. `--dry-run` prints the memory and writes nothing.

When it says claude.ai asks to sign in, have the user sign in to claude.ai in the skills-kit
browser window with their personal account, then run it again.

## Daily sync

A launchd agent runs the sync every day at 17:30, or on wake if the Mac slept through that time.
When the skills-kit browser isn't open, the run opens it in the background and closes it again at
the end. The log is `~/Library/Logs/claude-memory.log`, and a failed run, such as one that found
the sign-in expired, also shows a macOS notification.

```bash
bun "${SKILLS_DIR:-$HOME/.claude/skills}/claude-memory/sync.ts" --install    # install or update the agent
bun "${SKILLS_DIR:-$HOME/.claude/skills}/claude-memory/sync.ts" --uninstall  # remove it
launchctl kickstart "gui/$(id -u)/com.igorkrupenja.ai-skills.claude-memory"  # run it now
```

The agent runs the copy of `sync.ts` it was installed from, so install it from the checkout
Claude Code loads skills from, never from a worktree. It keeps the `PLAYWRIGHT_CLI_SESSION` it was
installed with, so install it again after changing that.
