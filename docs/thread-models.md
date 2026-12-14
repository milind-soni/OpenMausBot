# A thread's model

This page is for a person who changed a bot's model and wants its threads on it too, or who asks how to put all of a
bot's threads on one model. A routine given a model of its own (its `modelSelection`) runs each of its threads on that
model instead, and keeps it when the bot's model changes.

## Which model a thread uses

Every thread runs on its bot's model. Change the bot's model in **Bot settings → Model** and its threads change with it,
including old ones a routine, a delegation or a hand-off opens again. A thread keeps a model of its own only when you
pick one in that thread, from the model menu in its chat header. Choosing the bot's own model in that menu (for a bot
named Ada, **Use Ada's model**) puts the thread back on the bot's. A thread that follows the bot shows **(bot's model)**
beside that model.

## Switching all of a bot's threads to one model

When some threads use their own model, **Bot settings → Model** says how many, under the bot's model, with
**Switch them too** (**Switch it too** for one thread). That moves them all back onto the bot's model once; it is not a setting, so a
thread where you pick another model later keeps that one. A thread that is working keeps its model until it finishes,
and the line says how many were kept: press it again when they are done.

To put every thread of a bot on one model, set that model as the bot's model in **Bot settings → Model**, then press
**Switch them too**. There is no single switch for all bots: do it for each bot.

## When a thread's own model can't run

If a thread's own model can't run (its engine was removed, turned off, can't start, or isn't allowed), the turn runs on
the bot's model instead, the thread uses the bot's model from then on, and one line in the thread says so. A thread
whose engine is signed out does the same only when the bot's model is on another engine that can run; on the same
engine you see the sign-in prompt.
