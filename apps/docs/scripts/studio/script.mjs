// What the fake AI does and says in the pictures and recordings, picked by a phrase in the message sent.
// `calls` run first; a call with `hold` keeps the bot working until `release(gate)` in ask.mjs lets it go on (`gate` is the scene's own name unless the call names one).
// A call with `server` is the app's own tool, really called.
import { PRICES } from './story.mjs';

export const SCENES = {
  brief: {
    says: 'every weekday at 8',
    reply: 'Done. Every weekday at 8:00 I’ll read your unread mail and today’s calendar, and send you what needs you in five lines or fewer.\n\nThe first one arrives **tomorrow at 8:00**.',
  },
  push: {
    says: 'open a pull request',
    calls: [{ name: 'Bash', input: { command: 'pnpm test', description: 'Run the tests' }, hold: 'idle' }],
    reply: 'Pushed, and pull request **#12** is open. It has one commit and all 48 tests pass.',
  },
  send: {
    says: 'Send Tom',
    calls: [{ name: 'mcp__composio__GMAIL_GET_DRAFT', input: { draft: 'Re: 14 March' }, hold: 'idle' }],
    reply: 'Sent. Tom will hold 14 March until Friday.',
  },
  choose: {
    says: 'Book me somewhere to stay',
    calls: [{ name: 'WebSearch', input: { query: 'quiet guesthouses in Lisbon near the ceramics fair' }, hold: 'idle' }],
    reply: 'Good choice. I found three quiet guesthouses in Alfama under £110 a night, all a ten-minute walk from the fair.',
  },
  first: {
    says: 'three name ideas',
    reply: 'Here are three:\n\n1. **Slow Clay** · calm, easy to say\n2. **First Bowl** · says exactly what they’ll make\n3. **Kiln & Kettle** · friendly, hints at the tea\n\nI’d pick **First Bowl** for beginners. Want me to check which web addresses are free?',
  },
  job: {
    says: 'What do other studios charge',
    calls: [
      { name: 'WebSearch', input: { query: 'beginner pottery class price two hours' }, hold: 'idle', gate: 'job-1' },
      { name: 'WebFetch', input: { url: 'https://riverside-pottery.example/classes', prompt: 'Price, length and class size' }, hold: 'idle', gate: 'job-2' },
      { name: 'WebFetch', input: { url: 'https://the-barn-kiln.example/beginners', prompt: 'Price, length and class size' }, hold: 'idle', gate: 'job-3' },
      { name: 'Write', input: { file_path: 'class-prices.csv', content: 'Studio,Price,Length,Seats\n' }, hold: 'idle', gate: 'job-4' },
      { name: 'attach_file', server: 'agents', input: { path: 'class-prices.csv' } },
    ],
    reply: PRICES,
  },
  weekly: {
    says: 'every Monday at 9',
    calls: [{
      name: 'trigger', server: 'agents', hold: 'idle',
      input: { action: 'create', when: 'schedule', name: 'Class price check', instructions: 'Check what the five studios charge for a beginner class. Write only if a price changed since last week.', schedule: { type: 'weekly', time: '09:00', weekdays: ['monday'] } },
    }],
    reply: 'Done. I’ll check all five every Monday at 9:00, and you’ll only hear from me if a price changed.',
  },
  addBot: {
    says: 'Call it Clay',
    calls: [{
      name: 'create_bot', server: 'agents', hold: 'idle',
      input: { name: 'Clay', role: 'Stock keeper', instructions: 'Keep the studio’s stock list up to date and warn Ada when something runs low.' },
    }],
    reply: '**Clay** is on the team. It keeps your stock list and tells you when something runs low.\n\nTry it: open Clay and write “We used 10 kg of stoneware today.”',
  },
};
