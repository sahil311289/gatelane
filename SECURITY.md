# Security policy

Gatelane runs a coding agent with your permissions, in a repo you point it at, and
answers one Telegram chat. That shape has three risks worth naming: secrets, the
chat itself, and prompt injection from the content the agent reads.

## Reporting a problem

Open a private security advisory on the repository (Security -> Report a
vulnerability) for Zelo LLC, with a description and, if you can, a reproduction. You can also email [support@zelo.chat](mailto:support@zelo.chat). Please do not open a public
issue for a token leak, a way to reach the bot from another chat, or a path that
commits a secret. Aim to answer within three days.

## What is already defended

| Risk | Defence |
|---|---|
| Someone else's chat driving your agent | only `TELEGRAM_CHAT_ID` is obeyed; every other chat is logged and dropped before parsing |
| A secret riding along in the agent's commit | `BLOCK_SECRET_COMMITS=true` refuses to commit `.env`, `*.pem`, key-shaped strings, and names the file |
| Your uncommitted work swept into a commit | a task commit includes files already in the work tree. Set `ALLOW_DIRTY_TREE=false` to refuse a start until the tree is clean |
| A hung or hostile agent run | one task per run, a timeout that kills the process group, `stop` in the chat |
| Anything merging itself | `MERGE_REQUIRES_APPROVAL=true` by default; Done only on `ship it` |
| Tokens in logs | the wizard masks them, doctor never prints them, `.env` is `0600` and gitignored |

## What is not defended

- **Prompt injection.** Task text, issue bodies and files are untrusted input to a
  model. The branch/gate/approval flow limits the damage; it does not stop a model
  from being talked into something.
- **A stolen bot token.** It lets someone read updates and send as your bot. Revoke
  with BotFather `/revoke`, then `make wizard`.
- **A group chat as `TELEGRAM_CHAT_ID`.** Everyone in that group can drive your
  agent.
- **The agent reading your secrets.** It runs as you. If a `.env` with production
  credentials sits next to the code, the agent can read it.

## Before you point it at something real

The checklist in `docs/security.md` is the short version: `0600` env, your own chat
id, a real gate, approval before merge, a `.clinerules` that says what must never
happen, and a protected base branch on the remote.
