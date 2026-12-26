import type { FaceName } from '../face';

/** One step of a scripted chat. A scene plays them in order. */
export type Step =
  | { you: string }
  | { work: string[] }
  | { reply: string; from?: FaceName; name?: string }
  | { team: { face: FaceName; name: string; job: string; done: string }[] }
  | { chart: { title: string; note: string; bars: [string, number][] } }
  | { plan: { does: string; next: string } }
  | { later: string }
  | { ask: { title: string; detail: string }; yes: Step[]; no: Step[] }
  | { mail: { to: string; subject: string; text: string }; sent: Step[] }
  | { app: { title: string; asks: [label: string, start: number][]; answer: (...values: number[]) => { big: string; small: string } } };

/** `height` fits the whole scene, so its first message is still in view at the end. */
export type Scene = { tab: string; bot: FaceName; name: string; height?: number; steps: Step[] };

export const SCENES = {
  team: {
    tab: 'Hand over a whole job', bot: 'mausbot', name: 'MausBot',
    steps: [
      { you: 'Get the spring workshop ready: pick a venue, write the announcement, and have it checked.' },
      { work: ['Splitting it up'] },
      {
        team: [
          { face: 'scout', name: 'Scout', job: 'Comparing three venues', done: 'Picked the Old Mill' },
          { face: 'nib', name: 'Nib', job: 'Writing the announcement', done: '58 words, friendly' },
          { face: 'vera', name: 'Vera', job: 'Checking it against your notes', done: 'Every date and price matches' },
        ],
      },
      { reply: 'All three are done. The Old Mill is **£240 a day**, and the announcement is ready to send. Want me to put it on your website?' },
    ],
  },
  brief: {
    tab: 'Put it on a schedule', bot: 'inbox', name: 'Postie', height: 480,
    steps: [
      { you: 'Every weekday at 8, read my mail and calendar and send me what needs me.' },
      { work: ['Setting it up'] },
      { plan: { does: 'Every weekday at 8 AM, Postie reads your mail and calendar', next: 'First run tomorrow 8:00 AM' } },
      { later: 'Tomorrow, 8:00' },
      { reply: 'Three things need you today.\n\n- **Tom** needs an answer about 14 March\n- **Priya** asks if beginners are welcome\n- **Accountant call** at 11:30' },
    ],
  },
  numbers: {
    tab: 'Ask about your numbers', bot: 'sigma', name: 'Sigma', height: 470,
    steps: [
      { you: 'How did workshop sign-ups go this week? Chart it, and tell me what to do next.' },
      { work: ['Reading signups.csv', 'Counting by day'] },
      { chart: { title: 'Workshop sign-ups', note: '46 people', bars: [['Mon', 3], ['Tue', 4], ['Wed', 5], ['Thu', 14], ['Fri', 11], ['Sat', 6], ['Sun', 3]] } },
      { reply: '**46 sign-ups**, up from 31. Most came right after Thursday’s newsletter, so I’d send another on Tuesday.' },
    ],
  },
  approve: {
    tab: 'Stay in charge', bot: 'dev', name: 'Dev',
    steps: [
      { you: 'The booking form accepts an empty email. Fix it and push it.' },
      { work: ['Reading BookingForm.tsx', 'Changing 1 line', 'Running 48 tests'] },
      {
        ask: { title: 'Dev wants to run a command', detail: 'git push origin fix/booking-email' },
        yes: [{ work: ['Pushing'] }, { reply: 'Pushed. The form now asks for a valid email, and all 48 tests pass.' }],
        no: [{ reply: 'OK, I won’t push it. The fix is saved on your computer in **fix/booking-email** whenever you want it.' }],
      },
    ],
  },
  first: {
    tab: 'Ask for something small', bot: 'mausbot', name: 'MausBot',
    steps: [
      { you: 'Give me three name ideas for a beginners’ pottery class.' },
      { work: ['Thinking'] },
      { reply: '1. **Slow Clay**: calm, easy to say\n2. **First Bowl**: says exactly what they’ll make\n3. **Kiln & Kettle**: friendly, hints at the tea\n\nI’d pick **First Bowl** for beginners.' },
      { you: 'First Bowl it is. Shorter tagline please.' },
      { work: ['Thinking'] },
      { reply: '**First Bowl.** Two hours, one bowl, plenty of tea.' },
    ],
  },
  triage: {
    tab: 'Sort the inbox and send a reply', bot: 'inbox', name: 'Postie', height: 570,
    steps: [
      { you: 'Go through my unread mail. Sort it, and draft a reply to whatever needs one. Don’t send anything.' },
      { work: ['Reading 43 unread emails', 'Writing 3 drafts'] },
      { reply: '**3 need a reply**: Tom, Priya and your accountant\n**5 are worth knowing**: two new bookings, a delivery date…\n**35 are noise**\n\nTom is the urgent one. Here’s your reply:' },
      {
        mail: { to: 'Tom at the Old Mill', subject: 'Re: 14 March', text: 'Hi Tom, yes please, keep 14 March for us. I’ll confirm by Friday.\nAda' },
        sent: [{ reply: 'Tom has it. **Priya** is next: shall I say beginners are welcome?' }],
      },
    ],
  },
  watch: {
    tab: 'Watch a price', bot: 'scout', name: 'Scout', height: 440,
    steps: [
      { you: 'Every three hours, check what the 5 kg clear glaze costs on this page. Tell me only when it changes.' },
      { work: ['Opening the page', 'Setting it up'] },
      { plan: { does: 'Every 3 hours, Scout checks the glaze price', next: 'Next: today 12:00' } },
      { reply: 'It costs **£26.40** now. You’ll hear from me when that changes.' },
      { later: 'Three days and 24 quiet checks later' },
      { reply: '**The clear glaze is down to £21.90.** It was £26.40.' },
    ],
  },
  trip: {
    tab: 'Plan a trip', bot: 'atlas', name: 'Atlas', height: 535,
    steps: [
      { you: 'Plan three easy days in Lisbon around the ceramics fair. Ask me what you need to know first.' },
      { work: ['Looking up the fair'] },
      { reply: 'The fair is on **Saturday 16 May**. Three questions: what’s your budget, how early do you like to start, and is there anything you must see?' },
      { you: '£450 without the flight. Never before 10. Tiles!' },
      { work: ['Checking opening hours', 'Timing the walks'] },
      { reply: '**Friday** · Tile shops in Alfama, dinner five minutes away\n**Saturday** · The fair, 11 to 3. Nothing booked after\n**Sunday** · Long lunch by the river, flight at 18:40\n\nAbout **£410**. Book the guesthouse this week, rooms go fast when the fair is on.' },
    ],
  },
  report: {
    tab: 'Research a question', bot: 'scout', name: 'Scout', height: 470,
    steps: [
      { you: 'What do studios near the Old Mill charge for a two-hour beginners’ class? Is £45 right for ours? Give me a link for every price.' },
      { work: ['Finding studios nearby', 'Reading 7 price pages', 'Writing it up'] },
      { reply: '**£45 is about right.** Five studios show a price, £38 to £52, and the middle one is £45.\n\n- Two hours: [Harbour Lane] £38, [Riverside] £42, [Old Bakery] £45\n- Longer classes: [The Barn] £48, [Station Road] £52\n\n**Couldn’t confirm:** two more show no price, so I left them out.' },
    ],
  },
  checked: {
    tab: 'Have it checked', bot: 'nib', name: 'Nib', height: 440,
    steps: [
      { you: 'Turn my notes into a reminder email for everyone who booked. Have it checked before you show me.' },
      { work: ['Reading notes.md', 'Writing the email'] },
      { team: [{ face: 'vera', name: 'Vera', job: 'Checking it against your notes', done: 'One mistake: the class ends at 12, not 1' }] },
      { work: ['Fixing it'] },
      { reply: 'Hi all, see you on **Saturday 14 March, 10 to 12**, at the Old Mill. Wear something you don’t mind getting muddy. Tea is on us.' },
      { reply: 'Vera caught a wrong end time. I fixed it, and a second check found nothing.' },
    ],
  },
  minutes: {
    tab: 'Notes to to-dos', bot: 'minutes', name: 'Minutes', height: 535,
    steps: [
      { you: 'Decisions and to-dos from this, please: “tom ok w 14 mar, 10–12. deposit £60 by fri, me. he opens up 9.15. priya tea urn??”' },
      { work: ['Reading your notes'] },
      { reply: '**Decided**\n- The workshop is on 14 March, 10 to 12\n\n**To do**\n- **Ada**: pay the £60 deposit, by Friday\n- **Tom**: open up at 9:15\n- **Priya**: bring the tea urn (unclear, ask her)' },
      { you: 'Remind me about the deposit on Thursday.' },
      { work: ['Setting it up'] },
      { reply: 'I will, **Thursday at 9:00**, right here.' },
    ],
  },
  app: {
    tab: 'Build a small app', bot: 'mausbot', name: 'MausBot', height: 560,
    steps: [
      { you: 'Make me a clay calculator. I put in how many people are coming and how many bowls each, and it says how much clay to buy.' },
      { work: ['Building it', 'Trying it out'] },
      {
        app: {
          title: 'Clay calculator', asks: [['People', 12], ['Bowls each', 2]],
          answer: (people, bowls) => {
            const kilos = people * bowls * 0.75, bags = Math.ceil(kilos / 12.5);
            return { big: `${kilos} kg of clay`, small: `${bags} ${bags === 1 ? 'bag' : 'bags'} of 12.5 kg, £${bags * 14}` };
          },
        },
      },
      { reply: 'It’s ready, try it. I counted **750 g a bowl** and £14 a bag. Tell me if yours differ.' },
    ],
  },
  bug: {
    tab: 'Fix a bug', bot: 'dev', name: 'Dev', height: 485,
    steps: [
      { you: 'Priya clicked Book twice and got two bookings. Find out why, fix it, run the tests, and show me the change. Don’t push it yet.' },
      { work: ['Reading BookingForm.tsx', 'Changing 1 line', 'Running 49 tests'] },
      { reply: '**Why:** the button kept working while the first booking was being saved.\n**Fix:** it now switches off after one click.\n\nI added a test that clicks twice. All 49 pass.' },
      { you: 'Good. Open a pull request.' },
      { work: ['Pushing fix/double-booking'] },
      { reply: 'Pull request **#13** is open: one line changed, one test added.' },
    ],
  },
} satisfies Record<string, Scene>;

export type SceneName = keyof typeof SCENES;
