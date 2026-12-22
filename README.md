# Aside

A private meeting copilot for your Mac. It listens to both sides of a call, answers when you are asked
something, saves every conversation, writes notes when you ask, and stays out of screen sharing.

Everything runs on this Mac. Answers come from the Claude and Antigravity command-line tools you are
already signed in to, so there are no API keys and no extra login. There are no Aside servers, accounts,
analytics or updaters.

## Run it

```bash
npm install        # once
npm run app        # builds dist/Aside-darwin-arm64/Aside.app
open dist/Aside-darwin-arm64/Aside.app
```

Drag `Aside.app` to Applications if you want it there. For development, `npm start` runs it straight
from this folder and `npm test` runs the unit tests.

The first time you press **Start**, macOS asks for two permissions. Allow both, then press Start again:

- **Screen & System Audio Recording** — to hear the other people, and to take screenshots when you ask.
- **Microphone** — to transcribe what you say. Optional; turn it off in Settings.

macOS applies the screen recording permission only after Aside restarts: use **Restart Aside** on the
message, or in Settings, which also shows whether each permission is allowed.

`npm run app` installs the code to `~/Library/Application Support/Aside/app` and leaves `Aside.app` itself
untouched, because macOS ties permissions to the exact signed app. Updates therefore keep your
permissions. Only a new launcher (`npm run app -- --force`, or an Electron upgrade) makes macOS ask again.

## Using it

| Shortcut | What it does |
| --- | --- |
| ⌘ ⌥ L | Start or stop listening |
| ⌘ ⌥ A | "What should I say?" — answers the latest question |
| ⌘ ⌥ S | Screenshot the screen under the pointer and solve what is on it |
| ⌘ \ | Hide or show the window |

- **Auto** answers by itself whenever the other side asks a question. Turn it off to answer only on demand.
- **Fast** makes any model answer as quickly as it can: the thinking step is skipped and answers are kept
  to a couple of sentences. Turn it off for hard problems where a slower, deeper answer is worth the wait.
- **Mic** turns your microphone on or off, also in the middle of a meeting. Off really releases the
  microphone; the other side keeps being transcribed.
- **Model** switches between Claude (Haiku, Sonnet or Opus, each at Low, Medium or High thinking; Haiku Low
  is the fastest) and your Antigravity models.
- **Add code folder** lets it read a project (read-only) so it can answer questions about that code.
- **Image** or paste or drag an image in to ask about it.
- **Stop** ends a meeting and saves its transcript and answers. Notes are written only when you press
  **Summarise**, on the card that appears or later from the saved conversation.
- **☰** shows everything saved: meetings, and the questions you asked while not listening.
- Aside has no Dock or menu bar icon (both would show in a screen share). Quit from Settings. If the
  window is hidden and you forget the shortcut, open the app again.

Meetings and settings are stored in `~/Library/Application Support/Aside`.

## How it works

- `helper/main.swift` — captures system audio and the microphone (ScreenCaptureKit) and transcribes both
  with Apple's on-device speech recognizer. Audio never leaves the Mac.
- `main/engines.js` — keeps `claude` or `agy` running in the background and streams questions to it, so an
  answer starts in under a second instead of paying start-up time per question. It never reads login tokens.
- `main/session.js` — the live transcript, and the rules for spotting a question.
- `main/main.js` — the window (excluded from capture), shortcuts, screenshots, meetings.
- `renderer/` — the interface. Menus and the file browser are drawn inside the window on purpose: native
  pop-ups are separate windows that a screen share would show.

## Good to know

- What is sent out: the transcript, your questions, screenshots you take, and any code the model reads go to
  Anthropic or Google through their own tools, under your subscription. Nothing else leaves the Mac.
- Expect the answer to start about two seconds after the question ends: roughly one second for the
  recognizer to settle the sentence, and under one for Claude Haiku. Antigravity models take a few seconds.
- The window is hidden from capture, but your mouse pointer is not, and macOS shows its own recording
  indicator while Aside listens.
- With speakers instead of headphones, the microphone also hears the other side. Aside drops those echoes,
  but headphones give a cleaner transcript.
- Tell people when you are transcribing a call where the law or your workplace requires it.

Aside was written from scratch after studying how Natively (by Natively AI Private Limited) approaches the
same problem. It contains none of Natively's code, prompts, branding or services.
