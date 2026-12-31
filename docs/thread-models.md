# A thread's model

This page is for a person who changed a bot's model and wants its threads on it too, or who asks how to put all of a
bot's threads on one model.

## Which model a thread uses

Every thread runs on its bot's model. Change the bot's model in **Bot settings → Model** and its threads change with it,
including old ones a routine, a delegation or a hand-off opens again. A thread keeps a model of its own when you pick
one in that thread, from the model menu in its chat header, or when the bot opens it from a thread that has a model of
its own: the new thread starts on that model and keeps it after the bot's model changes. Choosing the bot's own model in
that menu (for a bot named Ada, **Use Ada's model**) puts the thread back on the bot's. A thread that follows the bot
shows **(bot's model)** beside that model. A routine given a model of its own runs its threads on that model instead,
also after the bot's model changes.

## Switching all of a bot's threads to one model

**Switch them too** is in Advanced mode: turn on **Settings → Advanced mode** (the switch at the bottom of the list of
pages) first. In Simple mode, **Bot settings → Model** opens a smaller page without it.

When some threads use their own model, **Bot settings → Model** says how many, under the bot's model, with **Switch them
too** (**Switch it too** for one thread). That moves them all back onto the bot's model once; it is not a setting, so a
thread where you pick another model later keeps that one. A thread that is working keeps its model until it finishes,
and the line says how many were kept: press **Switch them too** again when they are done.

To put every thread of a bot on one model, set that model as the bot's model in **Bot settings → Model**, then press
**Switch them too**. There is no single switch for all bots: do it for each bot.

## Seeing where the model changed

When a reply came from another model than the reply before it, the chat shows a line above the message it answers:
**Context handoff**, the model before and the model after. The line appears once that reply is finished, and it also
marks a change nobody picked, such as a backup AI that took over. A short message answered by the engine's quick model
gets no line: **Quick reply with …** under the message already says so. Rooms with several bots don't show it.

## When a thread's own model can't run

If a thread's own model can't run (its engine was removed, turned off, can't start, or isn't allowed), the turn runs on
the bot's model instead, the thread uses the bot's model from then on, and one line in the thread says so. A thread
whose engine is signed out does the same only when the bot's model is on another engine that can run; on the same engine
you see the sign-in prompt.
