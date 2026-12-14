# FAQ

**Is this just Cline with extra steps?**
Cline is the agent. Gatelane is the part that makes it usable from a phone: a queue,
a branch per task, a gate before commit, an approval before merge, and a chat that
survives you closing the laptop.

**Do I need to be a developer to run it?**
You need to be comfortable in a terminal for the first ten minutes (the wizard does
the rest) and with git for the first merge. After that it is Telegram.

**Can it run without a phone?**
Yes. The bridge is a long-poll loop; the Telegram part is replaceable. But the chat
is the point — approvals from a phone are why nothing merges itself.

**Why a queue file instead of an issue per task?**
Because order is a decision, and the file is where you can see and change it in one
place. If you live in Jira or GitHub, `TASK_SOURCE` reads and updates there instead;
the queue file then becomes optional.

**What happens if I stop the process mid-task?**
The task stays In Progress and the branch keeps whatever was written. When the
bridge comes back it asks the model to look at that unfinished task and resume
it. Sleep, a dropped Telegram poll, a dropped Cline hub, or a laptop restart
does the same: reconnect, then continue. `rework` still runs it again with a
note, and `ship it` still merges a finished branch.

**Two tasks at once?**
`MAX_CONCURRENT_TASKS=2` and they run in parallel on their own branches, telling you
how many are open. It is off by default because two agents in one working tree
overwrite each other.

**Does it commit to main?**
A work repo commits to `agent/<slug>` and pushes that. Merging is `ship it` (or
`AUTO_SHIP=true`, which you have to ask for explicitly). The queue repo is
separate: each time a task moves, that file is committed on the queue repo's base
branch. The wizard asks whether those commits stay on this machine
(`QUEUE_PUSH=false`) or are pushed to origin (`QUEUE_PUSH=true`). When they are
pushed, every start of the bridge pulls that branch first. It also fetches every
selected work repo, fast-forwarding its base branch when the checkout is clean.
A task fetches those repos again before it branches.

**What if the model is wrong?**
That is what the gate and the review are for. A red gate stops the commit; a bad but
green change is caught by you before `ship it`. `rework <note>` re-runs with your
correction in the prompt.

**Which model should I pick?**
Start with the default (DeepSeek via OpenRouter). Add a local model when you want
routine work to be free. Put a frontier model in `OPENROUTER_CODING_MODEL` for the
hard refactors and switch back after.

**Does my code go anywhere it should not?**
To your model provider, and nowhere else — unless you turn on GitHub or Jira, in
which case task text and results go there too. Telegram carries the conversation.
`docs/security.md` is honest about the rest.

**How do I see screenshots the agent took?**
Everything it saves under `EVIDENCE_DIR` - the queue repo's `.evidence/` folder, named after
the branch, and gitignored there - is posted back with `sendPhoto`. Ask for a UI
walkthrough in the task and the images arrive in the chat without opening a temp
folder anywhere.

**Can it work across several repos?**
Yes. Point the wizard at one checkout, or at a folder of GitHub checkouts and pick
one or more by name. Cline and the bot then work in every repo you picked. The
queue can still live in its own repo.

**Is the wizard the only way to configure it?**
It is the supported way, and everything is in `.env` if you prefer editing by hand.
`make doctor` checks whatever you wrote, and `rules` in the chat shows how it is
currently set.

**Can someone just run this for me?**
Yes. Gatelane is owned by Zelo LLC.
**[$200 per bridge per month](https://buy.stripe.com/dRm4gB63gebJaMrb436sw02)**
and Zelo LLC runs it, or **[$600 once per bridge](https://buy.stripe.com/aFacN79fsaZx9In8VV6sw03)**
and you run it after Zelo LLC sets it up. Your repo and model account stay yours, and
nothing is locked if you stop. What a bridge includes is on [gatelane.net](https://gatelane.net). You can
[book a 20-minute call](https://calendar.app.google/6YbMgQQ2rw7WRaS39) if you want
to talk it through first, or email [support@zelo.chat](mailto:support@zelo.chat).

**Can I run a second bridge myself?**
The first one is free. Another bot, on another repo, is [$50 a month](https://buy.stripe.com/6oU00lbnA0kTaMr7RR6sw04).
The quantity is how many extra bridges. `make wizard` asks before it creates one,
and it writes nothing until Stripe confirms the payment. The free bridge is the
first bot token registered for this machine at gatelane.net. Another copy of the
repo, another `.env`, a deleted local file, or a different home directory setting
does not create a second free one. The license service also records each extra bot, so deleting the local seat files does not open a new one, and another computer that copies this machine's install id shares those seats instead of getting its own. Every bridge asks again when it starts, so a
machine that cannot reach the license service does not start a bridge. A bridge
that is already answering asks again once a day. Cancelling the subscription
stops the extra bridge then. If the server cannot be reached, that bridge keeps
going for three days after the last answer, and then it stops. The free bridge
stays. `MAX_BRIDGES` can only lower the number the
license service allows. Raising it does not skip the seat.
Each extra bridge still needs its own bot token and its own repo. Reply `bridges`
in the chat to see them and `enable all` to bring them all up. Details are on
[gatelane.net](https://gatelane.net).

**What is not included?**
No hosted service, no web UI, no database, no sandbox. See "What this is not" in the
README.
