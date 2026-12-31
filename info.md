You are away from your desk while a conductor waits for an answer. Code Live lets you hear it and reply by voice. Gemini, Google's voice model, is the one you talk to. A conductor is a Claude session you steer; a worker is a session it hands work to.

![Example phone view: a plan and a spoken yes.](images/approve-phone.light.webp)

Gemini follows conductors you create, prompt or ask it to watch. When one stops on a plan, Gemini reads it and asks you. Say yes to approve, or say what to change.

## Ask what is running

Ask what is running, and Gemini lists your live conductors and their state. Calls and results stay in the transcript.

![Example transcript: a question, its tool result and the answer.](images/conversation.light.webp)

## Set your key, voice and instructions

Before your first Start, open Settings at the bottom of the page, paste your Gemini API key and press Save. Choose a voice and add instructions there too; both apply from the next Start.

![Example settings with a dummy key, voice menu and instructions.](images/settings.light.webp)

## What it adds to cc

- A **Live** page in cc's nav, with Start, Stop, Pause mic and Take over.
- Voice requests to list, create, watch, prompt, read, answer, approve and reject conductors.
- Conductors and workers get nothing new.

## Good to know

- **Needs:** Node.js 22.12 or later, and your own Gemini API key. The microphone needs `https` or `localhost`.
- **Data:** your microphone audio, what Gemini reads from conductors, and your custom instructions go to Google's Gemini API. Google's terms for your key's tier apply.
- **Key and access:** only the account running cc can read the key file. The page has no sign-in, and neither does cc: anyone who can open cc can start, take over or stop a session.
- **Permissions:** conductors Gemini creates, or whose plan you approve, run every tool without asking.
- **One conversation:** one session at a time, shared across devices. While your page controls it, the microphone stays open even after you leave the Live view. **Pause mic** stops your audio going to Google, but the mic indicator stays on and conductor updates still go to Gemini. Stop, a handoff, the session ending or closing the page releases the mic.
