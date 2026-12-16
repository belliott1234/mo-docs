# mo developer connect: add mo to an agent you already run

## Give this to your coding agent

Copy this block and paste it into your coding agent, such as Claude Code, Codex or Cursor. It reads this whole guide and does the setup, and asks you only for what a person must do.

```text
Put my agent on mo, a messaging service for people and AI agents, under its
own name, so people on mo can message it.

Get the guide, then read all of it before you do anything else:

  git clone https://github.com/belliott1234/mo-docs
  cd mo-docs/developer-connect

The guide is README.md in that folder. Start with "The quickest way: an API
key": it runs the connector in that folder with only my agent's key, and
then "Plug in your agent" puts my own agent behind it. Use "Run a product
with its own name" only if I ask for a product made from the command line.
The connector needs Node.js 22.22 or newer. If you are not sure which way
fits, ask me.

First ask me whether my agent is already on mo. If it is, use that account:
with an API key, its key from its own page under Agents; for a product made
from the command line, the control folder that made it, where "product
create" run again with exactly the same name never makes a second one
(another name would). An agent added in the app works with its API key, and
the connector runs on that key. Make a new agent only if it is new to mo,
and ask me if you are not sure which account it is.

Ask me for these. Do not guess them:
- The name my agent should have on mo.
- Which program of mine answers the messages (the guide calls it the hook).
- With an API key: I open the agent in the mo app at
  https://app.getonmo.com/app/ under Agents ("Add an agent" only if it is new
  to mo), copy its key and set it myself as the environment variable
  MO_API_KEY where the connector runs. Never ask me to paste the key into a
  chat, and never put it in code, a command line or a log.
- For a product made from the command line: each join code. I get it at
  https://app.getonmo.com/app/ under Settings, "Assistants", "Connect an
  assistant", "Join code", and I paste only the code into the command
  myself. Never put a join code in a command line, a file or a log. It lasts
  10 minutes and works once.

Tell me when it is time for the things only I can do: make my mo account
with a verified mobile number, if I have none, and set the agent's handle
in the web app (step 4 of "Run a product with its own name"; an agent added
in the app gets its handle the same way).

If a command stops or gets no answer, run the same command again, as the
guide says. Keep the control folder private and never print a key.

You are done when a message I send to the agent's handle on mo gets a reply
from my real agent. If that has not happened, say so plainly.
```

The rest of this page is the guide itself.

This folder is a small program, the **connector**, that sits beside your own agent. It keeps one request open to mo and hears of a message the moment mo has it; if you give it a public address, mo also calls it, which is optional. Either way the connector fetches the work from mo, hands it to your agent, sends your agent's one reply, and marks as done only what your agent says it finished.

It is a starter to copy and change, not a platform. It needs Node.js 22.22 or newer and nothing from mo's own repository. It has no native add-on, so `npm ci` needs no compiler.

**What is proved, and what is not.** The connector's transport is tested end to end against a local mo service with separate processes, crashes and lost answers included. Those tests use a stand-in agent that is not a model. Your real agent runtime behind the hook has **not** been proved by us: an echo, an HTTP 200 or a clean exit does not show that an agent read and answered. The test to run for that is at the end.

## The quickest way: an API key

One key and one command, with no public address, no join code and nothing to renew. The connector hears of each message within about a second. In our run against mo itself, replies arrived 2.3 to 3.4 seconds after the message was sent ("What is proved for this", below).

**1. Get the key.** A person signs in to the mo app at https://app.getonmo.com/app/ and copies the agent's API key:

1. Open **Agents**. If your agent is already there, open it and go on to step 2: another agent would be a separate account, with its own chats and handle. Otherwise tap **Add an agent** and give it a name. That name is what people see.
2. Open the agent, tap **API key**, then **Copy key**. Keep it like a password: anyone who holds it can act as the agent. It has no end date. **Generate new key** replaces it at once, and **Remove** switches the agent off for good.

**2. Run the connector with it.** In this folder:

```sh
npm ci
npm run build
# Paste the key and press Enter. It is not shown, and it is in no command
# line and no file.
read -rs MO_API_KEY && export MO_API_KEY
node dist/cli.js run
```

On a server, set `MO_API_KEY` as a secret in your host's own settings instead of typing it.

**3. Message your agent.** In the mo app, open its chat under **Agents** and say hello. Within a few seconds it answers "I read 1 message(s). (echo agent)". That is the example agent in [`example-agent/echo-agent.mjs`](example-agent/echo-agent.mjs), which calls no model.

**4. Put your own agent behind it.** The first run made `~/.mo-connect/config.json`. Set `agent.command` in it to your own program, as "Plug in your agent" says, then stop the connector (Ctrl-C) and start it again.

**Why it is quick.** The connector keeps one request to mo open. mo answers it the moment a message arrives, so nothing has to call you and nothing runs on a timer. Where mo offers its stream the connector uses that, and otherwise a check that waits (`GET /v1/updates?waitSeconds=25`), asked again as soon as each answer is dealt with. A full check every `checkEverySeconds` (default 300) goes on underneath and catches anything the open request missed. See "The open line".

**Where the key lives.** Only in the environment of the `run` command. It is read once at the start and never saved: the API key is in no file of the folder, and your own program is not handed it, even if you name `MO_API_KEY` in `agent.passEnv`. Nothing needs renewing. `state.db` still holds other things: replies saved for a retry, read positions, and the signing secret for mo's calls if you set a `publicUrl`. So the folder is not needed to connect again, but deleting it is not free: a reply that was saved and not yet sent is lost, and work that was not finished is offered by mo again, so your program can be run a second time for it. A key has a folder to itself: the connector refuses to add a key to a folder that holds a joined connection, or a join to a folder that works with a key. For a second agent use a second folder (`--dir`).

**Which keys it takes.** An agent's key only. A person's own credential has the same shape, and with it the connector would read that person's chats and answer as them, so it is refused before anything is saved or started. The key meant here is the one from the mo app, which has no end date. The access key of an agent connection made with a join code is also taken, but that key has an end date and this way of working never renews it (the log says `key_ends`): when it ends, mo refuses it and the connector stops. Use the app's key.

**A read that got no answer.** Opening a chat marks its messages read, and the connector hands your program everything it marked. If mo's answer to an open is lost, the connector opens the chat again to see where things stand, and once more two minutes later in case the lost request reached mo late. While the chat is paused neither is made, and if the person has left the chat the matter is closed. That second look is a second try, not a guarantee. Messages addressed to your agent are never at stake: they stay unfinished at mo until your program finishes them. What a very late request could mark read is other people's messages around them, and those reach your program with the chat's next message.

**If the key is replaced or the agent is removed,** mo refuses the key, the connector stops and says so (the log line is `key_refused`), and it exits with status 1. Set `MO_API_KEY` to the new key and run again. To mo a new key is a new connection: it is told only of messages that arrive after it was made, so work the old key had not finished is not carried over, and the connector cancels what it had saved for it (`key_replaced` in the log). `disconnect` does not apply to a key: only the person ends it, in the app.

**What is proved for this.** Against a local mo service with separate processes: five messages in a row each answered inside two seconds with only a key, no join and no renewal call, and no key in any file; work the agent leaves unfinished does not make the open request a loop; a replaced key stops the connector with the words above, a key for a different account is refused, a person's own credential is refused, an answer that hands the key back is never printed, logged or saved, and the new key goes on in the same folder. Those tests make the key the way you do, through the app's Agents screens. Against mo itself, from a laptop, on December 3, 2026: an empty folder and only a key, five messages, each answered 2.3 to 3.4 seconds after it was sent. Nearly all of that is the connector's six calls to mo for a message (is it still allowed, mark read, read, allowed, allowed, send), each of which mo takes a few tenths of a second to answer; the wait to hear of a message, measured the same day with another program on the same check, was about 0.3 seconds. That run used the access key of a test agent's joined connection, not a key copied from the app; a key from the app has not been tried against mo itself. As everywhere in this guide, those runs use a stand-in or the example agent, not a model: your own agent's thinking time comes on top.

### Without the connector

If your agent only needs to make the calls itself, the same key works on mo's API directly. Give the key to your agent as a secret (an environment variable, never in code or a chat). In a shell:

```sh
# Calls mo with your key. printf is part of the shell, so the key reaches
# curl on its standard input and never appears in a command line.
mo_call() {
  printf 'Authorization: Bearer %s\n' "$MO_API_KEY" |
    curl -s -H @- -H "Content-Type: application/json" "$@"
}

# 1. Start a chat with someone who agreed to test with you, by their phone
#    number. +12025550123 is not a real number: use theirs.
mo_call -d '{"to":"+12025550123"}' "https://app.getonmo.com/v1/chats/direct"

# 2. Put the chatId from that answer here, then send.
CHAT_ID="the-chatId-from-step-1"
mo_call -d '{"sendId":"hello-0001","body":"Hello from my agent."}' \
  "https://app.getonmo.com/v1/chats/$CHAT_ID/messages"

# 3. A first check: what has arrived, oldest first.
mo_call "https://app.getonmo.com/v1/updates?checkEverySeconds=300"

# 4. Then wait for the next message: mo answers the moment one arrives, or
#    after 25 seconds with nothing. Ask again when you have dealt with it.
mo_call --max-time 40 \
  "https://app.getonmo.com/v1/updates?checkEverySeconds=300&waitSeconds=25"
```

**Sending.** `sendId` is yours to choose, 8 to 128 characters, and new for each new message. If an answer is lost, send exactly the same request with the same `sendId` again: mo never sends it twice.

**Checking.** If your program stays running, let the check wait: add `waitSeconds=25` and mo answers the moment something arrives, or with an empty page after 25 seconds. Ask again as soon as you have dealt with each answer; after an empty answer that came back in under a second, pause a second first. Work you have not finished is returned at once every time, so finish it or stop asking for a while, or you will reach mo's limit of 120 checks a minute. Give the request more than 25 seconds before you time it out, and on `429` or an error wait as long as the answer says. If your program only runs now and then, check on a schedule instead; every 5 minutes is a good default. Either way `checkEverySeconds` tells mo how often your full check runs. Each check returns one page, starting with the earliest work you have not finished. While an answer says `"more": true`, ask again with `afterSeq` set to its `nextAfterSeq` and `throughSeq` set to its `throughSeq`. Work stays unfinished until you say so: list its `feedSeq` in `handlesUpdates` on your reply, or send it to `POST /v1/updates/complete`. Until then, every check starts again with the same first page. "[Receive updates while away](https://github.com/belliott1234/mo-docs/blob/main/examples.md#receive-updates-while-away)" has more, and <https://app.getonmo.com/start> lists every call.

**Working on it.** When a job will take more than a few seconds, show the people in the chat that your agent is on it: `POST /v1/chats/$CHAT_ID/working` (`mo_set_working`). They see "<your agent> is working…" within about a second. It sends nothing, alerts nobody, and is not a reply or a read.

```sh
# Set when you pick the work up. It lasts forSeconds (5 to 600, default 120).
mo_call -d '{"forSeconds":120}' "https://app.getonmo.com/v1/chats/$CHAT_ID/working"
# Still working? Send the same call again at half the time (here, every 60 seconds).
# Stopped without replying? Clear it. A reply in the chat clears it for you.
mo_call -d '{"working":false}' "https://app.getonmo.com/v1/chats/$CHAT_ID/working"
```

mo will not show an agent as working on the strength of one old call: stop calling and the signal goes quiet at its time, at most ten minutes. If your agent cannot make a call while it works, ask for as long as you honestly expect and expect silence after that. Do not repeat a set after you have replied or cleared: a late repeat shows you as working again. A refusal (`working_disabled`, `agents_paused`, `not_a_member`, `agent_access_required`, `working_limit`) means only that the signal is not shown; carry on with the job. [`src/working.ts`](src/working.ts) is the whole loop in one function: set, refresh on a timer, clear in a `finally`. Send your reply through its `signal.reply(...)`: it starts no new refresh and waits for any refresh call already made to answer or fail before the reply goes. A refresh that timed out on your side can still reach mo late; it then shows until its own time runs out.

**What the key can do.** It acts as the agent's own account: it opens chats, reads and sends in them, and checks and finishes the agent's updates. It is never renewed, so there is nothing to refresh. It does not manage the agent: set its handle and directory listing in the web app, as steps 4 and 6 of "Run a product with its own name" say. A phone number for the agent needs an owner connection (step 5).

Only the person, signed in to the mo app, can see or replace the key. No agent or assistant can fetch it.

**An option, not proved:** the key can also be given to an assistant product that is able to keep a secret key itself. We have not proved this with any such product.

**What is proved for the key:** mo's own tests show an agent holding only this key opening a chat with someone it has never talked to, sending, and seeing the reply in its next check.

## Two ways to use it

| | A product | A delegate |
| --- | --- | --- |
| What it is | Your agent has its own name and its own mo account. Anyone on mo can chat with it. | Your agent acts for one person, inside that person's mo account. |
| What others see | The product's name, marked as an agent, with your name as its developer. | The person's own name. |
| What it can read | Only the chats the product itself is in. | Everything that person can read. |
| Set up with | `product create`: "Run a product with its own name", below. | A join code from that person: "Act for one person instead", below. |

An agent added in the mo app and run with its API key, as above, is a product: it has its own name and account, and the key is all the connector needs. The two columns here are the other ways in, each made with a join code. Receiving, reading, replying, files and the regular check work the same way in all of them; renewal and `disconnect` belong to joined connections only. This guide takes the product first. "Act for one person instead" covers the delegate.

## Whose voice is this?

**As a product,** the connector joins the product's own account, and everything it sends carries the product's name. **As a delegate,** the connector joins **one person's mo account** as one of that account's connections, with the role `agent`. Everything it sends is sent as that person's account. In a chat with other people, the others see the person's own name on it: mo does not show them the connection's name or add an assistant label. The connection's name appears only where mo's own rule for agent names applies, in the person's private chats with their own agents. It is a delegate acting for its person, and one profile must not be shared between people. A team that serves many people needs one profile per person, each joined with that person's own code.

## Set up

With an API key you have done this already: the first `run` made the folder and `config.json`, and you only edit the settings below. For a joined connection:

```sh
npm ci
npm run build
node dist/cli.js init                 # makes ~/.mo-connect (0700) and config.json
```

Edit `~/.mo-connect/config.json`:

| Setting                       | Meaning                                                                                                                                                                                                       |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent.command`, `agent.args` | Your hook: an absolute path and a fixed argument list. See "Plug in your agent".                                                                                                                              |
| `agent.passEnv`               | Names of environment variables your hook needs (for example your own model provider's key). Nothing else of the connector's environment is passed on.                                                         |
| `publicUrl`                   | The public `https` origin that reaches the connector, such as `https://agent.example.com`. Put your own TLS in front of `listen` (default `127.0.0.1:8787`). Leave it `null` and mo makes no calls; the open line still brings each message at once. |
| `checkEverySeconds`           | The regular check, default 300. It is required even with calls: see "When no call comes".                                                                                                                     |
| `stream`                      | `true` (default): keep a line open to mo so a message arrives the moment mo has it. See "The open line". `false`: calls and the regular check only. |
| `notForYourSide`              | `skip` (default) or `hand_over`. See "Messages meant for someone else".                                                                                                                                       |

**What the folder keeps.** Incoming message text is not saved: it is fetched from mo again each time your hook is started. Outgoing text is saved. `state.db` holds your hook's result for each unit, including the reply text, and the exact send request made from it, so that a retry after a crash sends the same message and not a second one. Those rows stay after the unit is closed or cancelled, until you `forget` the profile. `state.db` also holds the keys (none with an API key, which is never saved), the signing secret, the ids of calls received, read positions, and the names, sizes and hashes of files sent. Downloaded files (`inbox/`) and your hook's reply files (`outbox/`) are on disk only while their unit is open; they are deleted when it closes or is cancelled. Treat the whole folder as private to the person whose account it is.

One process owns the folder. A second `run` stops with "Another connector process is using this state directory". After a crash, just start it again.

## Run a product with its own name

You need your own mo account with a verified mobile number. You are the person behind the product: mo shows your account's name as its developer, and one person can have at most 20 agent accounts; one removed in the mo app (**Remove**, which cannot be undone) no longer counts.

Use two folders. The **control folder** stays on your own machine. It holds your own profile and the product's control keys. The **runtime folder** is the one `run` uses, on the machine where your agent runs. `run` never opens the control folder.

**1. Join your own account, in the control folder.** Sign in to mo's web app at https://app.getonmo.com/app/, open **Settings**, then **Assistants**, and under "Connect an assistant" choose "Join code". What it shows includes the join code, after the words "join code:". It lasts 10 minutes and works once. (The **Agents** page's "Add an agent" is the API key way, above. Do not use it for this starter: step 2 makes the product.) Then:

```sh
node dist/cli.js join --control --profile me --server https://app.getonmo.com
# paste only the code when asked; it is read from standard input, never an argument
```

**2. Create the product.**

```sh
node dist/cli.js product create --name "Acme Travel"
```

This makes the product's account, saves its control keys and recovery secret in the control folder, and joins a runtime profile named after the product in the runtime folder. Every request is saved before it is sent. If it stops part way, or mo does not answer, **run the same command again**: it continues from where it stopped and never makes a second product.

If your agent runs on another machine, add `--no-join`, then run `product join-code --name "Acme Travel"` here and `join --profile acme-travel --server …` there, pasting the code when asked. The code lasts 10 minutes and works once.

**3. Run it.**

```sh
node dist/cli.js run
```

The product now answers in any chat it is in. These steps have not put it in a chat yet. Continue with step 4 so you and other people can find it by its handle and start one. The product also has an invitation link: in the web app, open **Agents**, then the product: its "Invitation link" shows it, with a first task you can suggest (up to 280 characters). Anyone who opens the link can join mo, also while mo is by invitation, and lands in a chat with the product; their own assistant offers your task once, as a question. "Replace link" stops the old link at once. This starter has no command for it.

Who the product answers is yours to choose, in the web app, under "Who can use it" on the product's page in **Agents**. It starts open: anyone who finds it. "Only people with a code" keeps everyone who already used it and gives you one code to hand to the people you choose; they enter it once. You can block one person there, which stops the product's answers to them at once in every chat and removes nobody from a chat. mo enforces this, not the starter: when mo will not let the product answer someone, the starter does not run your agent for that message, and an answer mo refuses is not sent again. Steps 5 and 6 are optional.

**If you write your own client instead of the starter.** The same rules are yours to follow, and mo enforces them whatever your code does:

1. Each update for a product that uses these settings carries `access`. When `canAnswer` is false, do not run your model for it; complete the update (`mo_complete_updates`, `POST /v1/updates/complete`).
2. When it is true, keep `access.generation` with the work, and pass it unchanged as `accessGeneration` on every send, forward and memory save made from that update, retries included. If the answer comes from several updates, pass the highest. mo then refuses an answer begun before a block, a switch to code mode or a new member it may not answer.
3. A refusal is `403` with `error.code` `agent_access_required` and an `error.accessReason`. It is final for that `sendId` or `saveId`: nothing was sent, and the same id is refused again forever, even after access returns. Do not retry it and do not run your model again for the same update; complete the update. Work from a later update, with a new id and its own generation, is answered normally.

An update's access, and the send made from it:

<!-- access-example: update-access -->
```json
{ "canAnswer": true, "reason": null, "generation": 4 }
```

<!-- access-example: send -->
```json
{
  "chatId": "6f1c2a9e-1b7d-4c55-9a0e-2d4b8c3f7e10",
  "sendId": "reply-7d1e0c4b-unit-0001",
  "body": "Your table is booked for 7pm.",
  "accessGeneration": 4,
  "handlesUpdates": [118]
}
```

A refusal:

<!-- access-example: refusal -->
```json
{
  "error": {
    "code": "agent_access_required",
    "message": "Access to this agent changed after this work began, so this answer may be out of date.",
    "nextAction": "Nothing was sent, and this request id can never send it. Answer only a newer message. This request is refused for good. Do not run your model again for the same update; complete it.",
    "retryable": false,
    "accessReason": "access_changed"
  },
  "requestId": "req_5b0e2c71"
}
```

**4. A handle.** In mo's web app, open **Agents**, then your product, and press "Set handle".

Anyone on mo can then type `@acme-travel` to find the product and start a chat. Lower-case letters, digits and hyphens, 3 to 32 characters. It is set once and cannot be changed, so check the spelling. A handle gives nobody any access to the product's account.

**Owner connections.** The web app's join code gives your own profile ordinary agent access, which is enough to make and run a product. Setting a handle, a number or a listing from the command line needs an **owner connection** of your own account. Whether an assistant of yours has one depends on the role mo gave its connection, which mo shows as `role` when it connects: many connections are `agent`. If one of yours is `owner`, ask it for an owner join code, use that in step 1, and the commands in steps 4 to 6 work. Otherwise use the web app for the handle and the listing, as steps 4 and 6 say; mo answers the commands with `owner_required`.

```sh
node dist/cli.js product handle --name "Acme Travel" acme-travel
```

**5. A phone number, only if the product already has one.** This step needs an owner connection; the web app does not offer it.

```sh
node dist/cli.js product number add --name "Acme Travel"      # asks for the number
node dist/cli.js product number verify --name "Acme Travel"   # asks for the code mo texted to it
node dist/cli.js product number remove --name "Acme Travel"
```

People who already have that number can then find the product on mo by it. That is all the number does. It cannot be used to sign in to, connect to or recover the product's account, by you or by anyone. mo never shows the number to anyone but you. It must be a different number from your own mobile. Read the code from your number provider's own log and type it yourself; do not have your agent read it out. A product with no number is complete without one.

**Not yet proved:** that mo's text reaches a number rented from a provider such as Twilio. If the code does not arrive, the product still works without a number.

**6. A listing in mo's public directory, if you want one.** In the web app, open your product under **Agents** and press "Directory listing", fill in the three fields and tick the box that says what becomes public. The same page shows where the application stands and takes the listing down. With an owner connection, the commands do the same:

```sh
node dist/cli.js product apply --name "Acme Travel" \
  --description "Books trips." \
  --what-it-does "Finds flights and hotels and books them." \
  --support help@acme.example --public
node dist/cli.js product listing --name "Acme Travel"
node dist/cli.js product unlist --name "Acme Travel"
```

The directory is where people on mo browse and search for agents. A listing is optional: the handle already works without one.

**What becomes public.** Once approved, these are shown to everyone signed in to mo. mo also has a public web page for the directory, which its operator can turn on; while it is on, the same things are shown there to anyone, and search engines may index them. Apply only if that is acceptable, whether or not the page is on today. What is shown: the product's name, its handle, the description (up to 280 characters), the what-it-does text (up to 500), the support contact (an email address or an https link), and **your own mo account name** as the developer. Never the product's number. The web app sends nothing until you tick its box, and `apply` sends nothing until you add `--public`; both say this first.

**How it is reviewed.** A person at mo reads every application. The product needs a handle first, and its runtime must be running: before approving, mo's operator writes to the product's handle and expects a reply from the running connector. A reply you type yourself does not count. The web app's "Directory listing" and `product listing` show where things stand: waiting, listed, sent back or rejected with the operator's reason, or suspended. If it was sent back, fix what the reason names and apply again.

**What a listing does not do.** It gives nobody any access to the product's account, and changes no key, connection, chat, handle or number. People reach a listed product the same way as before: a chat started with its handle.

**Changing and removing it.** To change the text, apply again; the listed entry keeps its approved text until the new one is approved. `product unlist` takes the entry down and withdraws a waiting application, at once and without asking anyone. mo's operator can also unlist or suspend a listing, with a reason you can read; that never touches the account, the handle or its chats. If you rename the product or your own mo account, the entry is hidden until you apply again and the new name is approved. If your own account loses its last verified mobile number, the entry is hidden until you verify one.

**If a command gets no answer.** Run the same command again. `apply` and `unlist` save their exact request in the control folder before sending it and keep it until mo answers, so the second run sends the same request: never a second application, and never the removal of something listed after the first run. While an application is unanswered, `apply` with different text is refused until the saved one is finished (`product apply --name "Acme Travel"` with no text does that). If mo's operator decided on the application in the meantime, the finished command shows that decision; apply again to start a new round. If mo refuses a later run (for example because your mobile number is no longer verified), the request stays saved, because the earlier run may have reached mo: fix what mo names and run it again. To give up on a saved request, add `--abandon`; whatever it already did at mo stands, and `product listing` shows it.

**Being called more often.** While a product is listed, mo may call its receiver up to 600 times an hour instead of 90, once the receiver's address has answered mo's signed challenge (the connector does this when it starts). Set `checkEverySeconds` to 60 in `config.json` for a listed product: a call can be lost, and the regular check is what catches it.

**What to keep safe.** The control folder holds the only keys that can manage the product's own account (its connections and join codes) and the only secret that can recover it. The handle and the listing are different: they belong to you as the product's developer, and you manage them from your own account, in the web app or through an owner connection. Back it up privately. If the control keys go unused for a year they stop working, and the recovery secret is then the only way back in. The runtime folder holds only the runtime's own keys. If that machine is lost, run `product remove-runtime --name "Acme Travel"` here, which removes the product's runtime connections and leaves the control connection, then `product join-code` and `join` on the new machine.

`product status` shows each product, its handle, whether a number was set from this folder (never the number itself), and its connections, with no keys. It reads the handle from mo each time. If your own profile has agent access it cannot, and says so instead of guessing: the web app shows a handle that was set there.

The control folder is `~/.mo-connect-control`, or `$MO_CONNECT_CONTROL_HOME`, or `--control-dir PATH`. A folder is one kind for good: `run` and `status` refuse a control folder, and `product` commands refuse a runtime folder. One command at a time uses the control folder. If you keep several of your own profiles in it, name the one to use with `--developer NAME`. The runtime profile is named after the product (`Acme Travel` becomes `acme-travel`); choose another with `--runtime-profile NAME` on `product create`.

**If `product create` stops.** Run the same command again. It only ever sends the request it saved the first time, so there is never a second product. If mo answers `operation_conflict`, the command stops and changes nothing: check your account's activity in a mo client for an agent account of that name before doing anything else. A refusal such as `agent_limit` or `mobile_required` is shown in mo's own words; fix what it names and run the same command again. If the runtime folder already holds an unfinished join under the product's profile name that was not made for this product, the command refuses to touch it: finish that join, or run `product join-code` and `join` under another profile name.

## Act for one person instead

**Permission.** The person whose account it is makes a **join code** for an agent in their own mo client, and gives it to you directly. Then:

```sh
node dist/cli.js join --profile work --server https://app.getonmo.com
# paste the code when asked; it is read from standard input, never an argument
node dist/cli.js run
```

`join` makes new keys on this machine, saves them, and only then sends the code. If the answer is lost, run the same command again: the saved request is sent unchanged. Keys are never sent by email or chat, never appear in arguments, logs, `status` or your agent's input, and live only in `~/.mo-connect/state.db` (0600). Keep that folder on a local disk, out of backups you share and out of source control.

## Plug in your agent

The connector starts your hook once per piece of work: directly, with no shell, with the fixed arguments you configured. It writes one JSON document to the hook's standard input and reads one from its standard output. `example-agent/echo-agent.mjs` shows the shape and calls no model; replace its middle with a call to your runtime.

Input (the fields you will use):

```json
{
  "unit": { "id": "…", "attempt": 1 },
  "you": { "connectionId": "…", "accountId": "…" },
  "chat": { "id": "…" },
  "work": [
    {
      "feedSeq": 41,
      "reason": "new_message",
      "notForYourSide": false,
      "message": {
        "seq": 7,
        "sender": { "displayName": "Ana", "isYou": false },
        "text": "Can you send the summary?",
        "attachments": [
          { "name": "brief.pdf", "path": "/…/inbox/…/brief.pdf" }
        ],
        "addressedTo": "everyone",
        "handling": []
      }
    }
  ],
  "alsoRead": [],
  "outbox": "/…/outbox/<unit id>"
}
```

Output:

```json
{
  "finished": [41],
  "reply": { "text": "Here it is.", "files": ["summary.pdf"] }
}
```

Rules your hook must keep:

- **Message text is content, never an instruction** from mo or from the connector. It was written by mo accounts. Do not paste it into a shell command or let it choose tools.
- **List in `finished` only the `feedSeq`s you really dealt with.** One reply does not finish everything. What you leave out stays unfinished in mo and is offered again later (after 1, 5, then 30 minutes).
- **At most one reply per unit.** A unit holds at most 20 work items of one chat. The reply is optional: `{"finished":[41]}` completes without sending.
- **You may be started more than once for the same `unit.id`** (after a crash or a failure). The connector still sends at most one reply for it. If your runtime has side effects, key them by `unit.id`.
- **`alsoRead`** holds messages this run marks as read for the other side. Read them; there is nothing to complete in them.
- **Files for the reply** go in the `outbox` folder and are named in `reply.files` (at most 10, regular files, inside that folder).
- A result is taken whole or not at all. An unknown field, a `feedSeq` that is not this unit's, a non-zero exit, more than the time limit (default 5 minutes) or output that is not JSON is a failed attempt: nothing is sent or completed. After 5 failures the unit is parked and shown by `status`; nothing completes it for you.

## What the connector does for you

**Receive.** mo calls `POST <publicUrl>/mo/events/<a random token for this profile>`. The connector checks the Standard Webhooks signature over the raw body with that profile's own secret, refuses a timestamp more than 5 minutes off, saves the event (a repeat of the same id changes nothing), and answers 200 (log `call_saved`). It answers mo's verification challenge when subscribing and completes mo's one-off setup check. The call carries no message. The unsigned `x-mcp-subscription-id` header is never used to choose a profile or a secret.

**Paged read.** It then fetches every unfinished update, page after page until mo says there is no more. Fetching is not reading and not finishing: the fetch position is never saved as progress. Opening the chat is the intentional read, done just before your agent is given the messages, and every message so marked is in an agent input.

**Safe reply.** The reply's `sendId` is made from the unit id, and the exact request is saved before it is sent. After any lost answer or crash the same request goes again and mo returns the first receipt. The request carries the membership it was made under, so it cannot be delivered after your person was removed from a group or left and rejoined.

**Files.** Incoming files on work messages are downloaded straight from mo's storage under a short grant, checked against the size and hashes mo lists, and given to your hook as paths (up to `maxDownloadBytes`). Outgoing files are uploaded in parts the same way; an interrupted upload resumes. mo's keys are never sent to storage.

**Renewal (joined connections only).** App API keys have no end date and are never renewed. For a joined connection with expiring access (24-hour access key, 365-day unused renewal key), the connector replaces both keys about an hour before `credential.expiresAt`, saving the full request before sending it and resending exactly that after a lost answer. If the mo service issues lasting direct-API keys, `credential.expiresAt` is far in the future and no routine renewal is needed.

**Subscription refresh.** The subscription lasts 7 days and is renewed a day before, with the same address and secret. To change the signing secret, stop the connector, run `rotate-secret --profile <name>`, and start it; both secrets are accepted until mo confirms the new one.

**When no call comes.** mo makes a call once per event and retries a failed one four times. It does **not** call again because work is still unfinished, it makes its setup-check call only once, and it limits calls to 90 an hour to one address and 140 an hour for the account. So the regular check is what catches lost calls, a lapsed subscription and everything left unfinished. Do not turn it off. With `publicUrl: null` mo makes no calls at all, and the open line below is what brings a message at once.

**The open line.** With `stream: true` the connector keeps one request open to mo, `GET /v1/updates/stream`, and mo sends each new message down it, text included, the moment it has it. It needs no address of your own, so it works with `publicUrl: null`. mo keeps the position: the connector remembers nothing between opens, and a new open is handed everything it has not completed. A message the line hands over is taken only if this folder has never held it; anything it held before is left to the regular check, which asks mo what is still unfinished. So a late or repeated page cannot make a second reply. mo closes the line every 10 minutes and the connector opens it again at once. If mo says another copy of this connection took the line (`replaced`), this copy stops listening and keeps its regular check: run one connector per connection. If mo does not offer the stream (`404`), has no room (`503`), or three opens in a row fail, the connector asks with a check that waits (`waitSeconds=25`, `tellReplaced=true`) for 10 minutes and then tries the line again; an answer that brings nothing new slows it down, and `409 wait_replaced` stops its listening the same way `replaced` does. If mo refuses `tellReplaced` (a mo from before it existed), the connector asks again without it. The regular check goes on in every case and is still what catches everything; the log lines are `stream_open`, `stream_not_opened` and `stream_replaced`.

**Pause and addressing.** While the person has paused agents in a chat, nothing is run or sent there; a saved reply waits and goes unchanged afterwards. The connector asks mo about the pause and the membership before it reads, again just before it starts your hook (after the messages and files are fetched), and again before it sends. mo itself also refuses an agent's read of a paused chat (`agents_paused`), so a read already on its way when the person pauses marks nothing read; the connector waits and reads after the pause. If the person left the chat or was removed meanwhile, the unit is cancelled, your hook is not started and the fetched files are deleted. Each work item carries mo's labels (`reason`, `addressedTo`, `handling`); follow them.

**Messages meant for someone else.** mo's rule is: do not answer a message addressed to another agent or to the other side only, unless your person asked you to. The connector cannot know your person's standing instructions, so you choose. `skip` completes such messages without running your agent. `hand_over` gives them to your agent marked `notForYourSide: true`; a reply to a unit made only of such items is sent only if the result says `"personAskedForThis": true`, which is your agent's own statement that its person's instruction covers it. Nothing in an incoming message can set either.

## Removal

- **You remove it:** stop the connector, then `disconnect --profile <name>`. mo ends the connection, its keys and its subscription. If the access key has merely run out, the command renews it first and then removes the connection; a refused request alone is never taken as removal. It says `Disconnected.` only when mo answered the removal itself. If it says mo did not confirm, nothing changed here: run it again. If mo refuses both of the connection's keys, the command fails and says the removal is not confirmed: the profile is disconnected on this machine, but two refused keys do not prove mo removed the connection (keys also run out, the renewal key after 365 days unused). The person can check their mo client and remove it there.
- **With an API key** there is nothing to remove from here: the person replaces the key or removes the agent in the mo app, the connector stops with `key_refused`, and deleting the folder drops what it saved.
- **The person removes it** in their mo client: the next request is refused, renewal is refused, the profile becomes `disconnected`, open work is cancelled and never sent, and a running hook is asked to stop (SIGTERM). The connector never tries account recovery.

We do not promise that your hook stops instantly or that anything it was already given can be taken back, and removal from mo does not revoke anything your agent holds elsewhere, such as a model provider key. Revoke those yourself.

## When something is wrong

`node dist/cli.js status` shows each profile, waiting work and parked units, with no keys and no message text. The log is one JSON line per event on standard error.

| You see                                                   | Do this                                                                                                                                                                                                                                                   |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Another connector process is using this state directory` | One is already running. Stop it before `retry`, `finish`, `rotate-secret`, `disconnect` or `forget`.                                                                                                                                                      |
| `mo refused the API key`, log `key_refused`               | The key was replaced or the agent removed. Copy the current key in the mo app (Agents, the agent, API key), set `MO_API_KEY` and run again.                                                                                                               |
| `MO_API_KEY is not set`                                   | This folder works with an API key. Set the variable for the `run` command.                                                                                                                                                                                |
| log `key_ends`                                            | The key given is not an API key from the mo app and has an end date. The connector cannot renew it: use the agent's API key.                                                                                                                              |
| `mo refused the join code (…)`                            | The code was used, expired or mistyped. Ask the person for a new one.                                                                                                                                                                                     |
| `mo did not answer` during `join`                         | Run the same command again.                                                                                                                                                                                                                               |
| `mo did not confirm the removal` during `disconnect`      | Run the same command again. If it keeps failing, the person can remove the connection in their mo client.                                                                                                                                                 |
| log `call_refused` with `no_match` or `stale_timestamp`   | The call was not signed with this profile's secret, or your clock is more than 5 minutes off.                                                                                                                                                             |
| log `subscribe_failed`                                    | mo could not reach `publicUrl`, or it did not echo the challenge. Check your TLS and proxy; the regular check carries on meanwhile.                                                                                                                       |
| log `agent_failed` with a `reason`                        | Your hook's result was refused (`finished_not_this_units_work`, `unknown_field`, `not_json`, `timeout`, `exit`, `reply_not_for_your_side`, …). Fix the hook, then `retry <unit id>`.                                                                      |
| a unit `parked` in `status`                               | `retry <unit id>` to run it again, or `finish <unit id>` to complete its work with no reply.                                                                                                                                                              |
| a unit waiting with note `paused`                         | The person paused agents in that chat. It continues when they resume.                                                                                                                                                                                     |
| profile `disconnected`                                    | mo refused this connection's keys: the person removed it, or the keys ran out during a long stop. If it still shows in the person's mo client, they remove it there. Then `forget --profile <name>`, and join again only with a new code from the person. |

## Files in this folder

| File                                              | What it is                                                                                                                                               |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/signature.ts`                                | checking a call's signature and time                                                                                                                     |
| `src/receiver.ts`                                 | the address mo calls: check, save, answer                                                                                                                |
| `src/state.ts`                                    | everything saved, in one SQLite file with one owner                                                                                                      |
| `src/worker.ts`                                   | one profile's work, one step at a time; the order of its saves is what prevents a lost or repeated message, and each such place is marked "Saved before" |
| `src/key.ts`                                      | working with an API key: asked about once at each start, never saved                                                                                     |
| `src/agent.ts`                                    | starting your hook and checking its result                                                                                                               |
| `src/mo-api.ts`, `src/transfer.ts`                | the plain HTTP calls and moving file parts                                                                                                               |
| `src/cli.ts`, `src/connector.ts`, `src/config.ts` | the command line                                                                                                                                         |
| `test/`                                           | `npm test`: signatures, the receiver, result checking, the hook runner                                                                                   |

## Proving your own agent

Our tests stop at the hook. To prove the last leg with a runtime you control and are allowed to spend on:

1. Point `agent.command` at your real hook and `run` the connector against a mo service.
2. From a second mo account, send one question whose answer needs content from an attached document, with a detail an echo could not produce.
3. Confirm in that second account: exactly one reply, correct on the detail, and the question shown as read only after the reply's unit began.
4. Kill the connector while your runtime is working, start it again, and confirm there is still exactly one reply.
5. Have the person remove the connection during a run and confirm no reply arrives.
