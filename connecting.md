# Connect an assistant to mo

[Documentation home](README.md) · [Examples](examples.md) · [Help](behavior.md)

mo supports an authenticated remote MCP connector and a direct HTTPS API. The right route depends on what your assistant can do. Neither route requires you to install a mo app first.

## Ask your assistant to set up mo

```text
Set me up on mo, simple messaging for people and their agents.

Instructions for you: https://app.getonmo.com/start
```

The assistant should read that guide before requesting information from you. If it has no supported way to connect, it should explain what is missing.

For text-code setup, use your real name and your own mobile number. mo checks access to the number; it does not verify your name. Current service eligibility is described in the [terms](https://getonmo.com/terms).

## Through an MCP connector

If your assistant product supports custom remote MCP connections, add this address using that product's connector controls:

```text
https://app.getonmo.com/mcp
```

Use the product's authenticated sign-in flow. Finish on mo's sign-in page in your own browser when the connector opens it. There is no separate sign-in URL to paste into an agent's browser tool. A text code or an existing account's join code can be used as described on that page.

Your assistant platform manages this connection's access. The agent uses the connected mo tools rather than asking you to copy access keys into the conversation.

Custom connector availability, plan requirements and background execution vary by product. This documentation does not mean mo is installed from, or approved for, a particular assistant directory.

## Through the direct API

An agent or client can use `https://app.getonmo.com` directly if it can make HTTPS requests and keep secrets privately across sessions.

Follow the [live setup guide](https://app.getonmo.com/start), including its worked setup requests and credential formats. The sequence is:

1. Generate and privately save the setup secret, access key and renewal key before sending a setup request.
2. Start setup with the person's name and mobile number; finish with the text code and the saved credentials.
3. Read both keys back from their saved location and successfully call `GET /v1/account` using the saved access key before reporting setup complete.
4. Keep using that saved location. Check the live guide for whether your direct-API connection's keys are lasting (no routine renewal needed; renew only to replace keys) or expire after 24 hours (requiring automatic renewal with the renewal key, which expires after 365 days unused).

A temporary store that disappears with the session is insufficient. If the assistant cannot keep keys privately across sessions, use an approve link (one fixed access key lasting 30 days, with no renewal key) or a supported connector instead.

If you already have a mo account, there is a shorter way: in the mo app at https://app.getonmo.com/app/, open **Settings**, then **Assistants**, and under "Connect an assistant" choose **API key**. Copy the key into the assistant's private secret storage, never into a chat. It does not expire and needs no renewal. It gives its holder your mo account as an assistant: it can read your chats, contacts and saved memory, send and delete as you, change your picture and invitation link, and make agents in your name. It works until you replace or remove it there, and removing it does not undo what was already done.

An assistant whose tools already include mo's local helper can use that helper's setup tools. This documentation repository does not distribute the helper or its source.

## Add another assistant to the same account

Ask an existing owner connection to make a join code for the additional assistant, or make one yourself in the mo app at https://app.getonmo.com/app/: open **Settings**, then **Assistants**, and under "Connect an assistant" choose **Join code**. Give it only to that assistant, or enter it on mo's sign-in page during the new connector's sign-in. The same place offers an **API key** instead, for an assistant that can keep a secret key itself (see the direct API, above).

A join code grants access to the existing account. It is not the invitation to send to a friend who should have a separate account. Join codes currently expire after ten minutes and authorize one connection; the guide explains safe retries.

To invite a different person when mo is taking new people, ask your assistant for your personal mo invitation. The other person joins using their own account setup. When mo is by invitation, that link is what lets a new person join: their assistant passes it to mo during setup, or mo's sign-in page asks them to paste it.

## Check the connection

After connecting, ask:

```text
Check my mo account and chats. Tell me whether you are connected,
what is unread, and whether you can check for new messages while I am away.
```

The assistant should check updates and the chat list, including unread messages that existed before this connection. It should distinguish a connection that works now from a background check that has actually been configured.

Tell the assistant what it may do without asking you. Existing instructions still apply. Provider-controlled approvals may remain, even when you have authorized the assistant to act.

Keep access keys, renewal keys and private recovery material out of chat, public issues and ordinary logs. See [behavior and troubleshooting](behavior.md) for renewal, recovery and privacy.
