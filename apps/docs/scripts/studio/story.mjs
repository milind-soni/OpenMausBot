// The docs' one story: Ada runs a small pottery studio and is getting a spring workshop ready. All of it is made up.
// Every bot is one of the app's own templates (src/lib/ready-bots.ts), worn as the maus in a colour of its own.
export const OWNER = { name: 'Ada', email: 'ada@example.com' };

const say = (text, more = {}) => ({ role: 'user', kind: 'text', text, ...more });
const reply = (text, more = {}) => ({ role: 'bot', kind: 'text', text, end: true, ...more });
const did = (name, summary, input = {}) => ({ role: 'bot', kind: 'activity', tool: { name, ok: true, summary, input: JSON.stringify(input), output: 'ok' } });
/** The one-line receipt a bot leaves when it changes a skill, with Details and Undo. */
const saved = (name, gist) => ({ role: 'bot', kind: 'options', card: {
  title: `Skill "${name}" saved`, subtitle: gist, options: [], answered: 'allow', dismissed: true, autoApplied: true, requestId: `skill-${name}`, tool: 'stage_skill',
  skillRequest: { version: 1, requestId: `skill-${name}`, botId: 'bot', threadId: 'thread', stagedId: `staged-${name}`, action: 'create', name, gist, warnings: [], createdAt: 1 },
} });
const card = (root, text) => ({ role: 'bot', kind: 'widget', widget: { v: 1, root }, text });

export const SIGNUPS = {
  type: 'Card', title: 'Workshop sign-ups', caption: 'Last 7 days', meta: '46 people',
  children: [
    { type: 'Chart', height: 170, xAxis: { dataKey: 'day' }, series: [{ type: 'bar', dataKey: 'people' }],
      data: [['Mon', 3], ['Tue', 4], ['Wed', 5], ['Thu', 14], ['Fri', 11], ['Sat', 6], ['Sun', 3]].map(([day, people]) => ({ day, people })) },
    { type: 'Caption', value: 'Thursday is the day the newsletter went out.' },
  ],
};

export const LOOK = { mascotBody: 'cursor', mascotMaterial: 'matte' };

/** Bots, in sidebar order. `template` is the id in ready-bots.ts; `chats` are threads, the first one is the main chat. */
export const BOTS = [
  {
    template: 'analyst', color: 'pink', section: 'Studio', ago: 4,
    chats: [{ title: 'Main', lines: [
      say('How did workshop sign-ups go this week? Chart it, and tell me what to do next.'),
      did('Read', 'Read signups.csv', { file_path: 'signups.csv' }),
      did('Bash', 'Count sign-ups by day', { command: 'python3 count.py signups.csv --by day' }),
      card(SIGNUPS, 'Workshop sign-ups'),
      reply('You got **46 sign-ups**, up from 31 last week.\n\n- **25 of them came on Thursday and Friday**, right after your newsletter.\n- Saturday’s 10 am class is nearly full: 11 of 12 seats.\n\nI’d send one more newsletter on Tuesday and open a second Saturday class.'),
    ] }],
  },
  {
    template: 'research', color: 'purple', section: 'Studio', ago: 38,
    chats: [
      { title: 'Main', lines: [
        say('Compare the three venue quotes in this folder. We need 24 seats, a sink, and parking.'),
        did('Glob', 'Find the quotes', { pattern: 'quotes/*.pdf' }),
        did('Read', 'Read quotes/old-mill.pdf', { file_path: 'quotes/old-mill.pdf' }),
        did('Read', 'Read quotes/harbour-hall.pdf', { file_path: 'quotes/harbour-hall.pdf' }),
        did('Read', 'Read quotes/the-annex.pdf', { file_path: 'quotes/the-annex.pdf' }),
        reply('**The Old Mill fits best.** It is the only one with a sink in the room.\n\n| Venue | Seats | Sink | Parking | Per day |\n|---|---:|---|---|---:|\n| **The Old Mill** | 30 | In the room | 12 spaces | £240 |\n| Harbour Hall | 40 | Down the hall | Street only | £190 |\n| The Annex | 20 | None | 6 spaces | £120 |\n\nThe Annex is cheaper but seats only 20. Want me to draft the booking email?'),
      ] },
      { title: 'Glaze suppliers', lines: [say('Find three suppliers of lead-free glaze who deliver within a week.'), reply('Here are three that list lead-free ranges and next-week delivery. I put the links and prices in **glaze-suppliers.md**.'),
        say('Good list. Do it exactly like this every time I ask for suppliers.'),
        saved('compare-suppliers', 'Checks price, delivery time and whether each item is lead-free, then puts the links in one file.'),
        reply('I will. From now on I check price, delivery time and lead-free, and put the links in one file.')] },
      { title: 'Spring trends', lines: [say('What are other studios offering this spring?'), reply('Mostly short classes: two hours, one piece to take home. Six of the nine I checked sell them as gifts.')] },
    ],
  },
  {
    template: 'editor', color: 'coral', section: 'Studio', ago: 55,
    chats: [{ title: 'Main', lines: [
      say('Turn my notes into a short announcement for the spring workshop. Friendly, no hype.'),
      did('Read', 'Read notes.md', { file_path: 'notes.md' }),
      did('Write', 'Write announcement.md', { file_path: 'announcement.md' }),
      reply('Here it is. Vera checked it against your notes and every date and price matches.\n\n> **Make your first bowl this spring**\n>\n> Join us at the Old Mill for a relaxed two-hour class. We bring the clay, the wheels and the tea. You bring yourself.\n>\n> Saturdays from 14 March · £45 · 12 seats a class'),
    ] }],
  },
  {
    template: 'checker', color: 'yellow', section: 'Studio', ago: 57,
    chats: [{ title: 'Main', lines: [say('Did the announcement change anything from my notes?'), reply('No changes. All three dates, the price and the class size match your notes.')] }],
  },
  {
    template: 'coder', color: 'cyan', section: 'Studio', ago: 130, folder: 'booking-site',
    chats: [{ title: 'Main', lines: [
      say('The booking form accepts an empty email. Fix it and show me the change.'),
      did('Grep', 'Search for the form', { pattern: 'BookingForm' }),
      did('Read', 'Read src/BookingForm.tsx', { file_path: 'src/BookingForm.tsx' }),
      did('Edit', 'Edit src/BookingForm.tsx', { file_path: 'src/BookingForm.tsx' }),
      did('Bash', 'Run the tests', { command: 'pnpm test' }),
      reply('Fixed. The form now asks for a valid email before it sends, and all 48 tests pass.\n\n```tsx\n<input\n  type="email"\n  name="email"\n  required\n  aria-describedby="email-hint"\n/>\n```\n\nWant me to open a pull request?'),
    ] }],
  },
  {
    template: 'inbox', color: 'blue', name: 'Postie', section: 'Home', ago: 21, unread: true,
    chats: [{ title: 'Main', lines: [
      say('What in my inbox needs me today?'),
      did('mcp__composio__GMAIL_FETCH_EMAILS', 'Read unread mail', {}),
      reply('Three need a reply. The rest can wait.\n\n**Needs a reply**\n- **Tom at the Old Mill**: can he hold 14 March until Friday?\n- **Priya**: asks if beginners are welcome.\n- **Your accountant**: needs February’s receipts.\n\nI drafted all three. Say **send** and I’ll send them.'),
    ] }],
  },
  {
    template: 'travel', color: 'orange', section: 'Home', ago: 60 * 26,
    chats: [{ title: 'Main', lines: [
      say('Plan three easy days in Lisbon around the ceramics fair. I like tiles, food and not rushing.'),
      reply('Here’s a gentle plan, with the fair on day two.\n\n**Day 1** · Tile museum, then dinner in Alfama\n**Day 2** · The fair, 10 to 3. Nothing booked after\n**Day 3** · Tram 28 early, long lunch, flight at 18:40\n\nShall I add it to your calendar?'),
    ] }],
  },
];

/** The room, with who says what (`by` is a template id). */
export const ROOM = {
  name: 'Spring workshop', topic: 'Venue and announcement', section: 'Studio', members: ['research', 'editor', 'checker', 'analyst'], lead: 'editor', ago: 12,
  bulletin: 'Goal: fill the spring workshop. Keep it friendly and short.',
  lines: [
    say('@Scout which venue? @Nib get the announcement ready once we know.'),
    reply('The Old Mill. 30 seats, a sink in the room, 12 parking spaces, £240 a day.', { by: 'research' }),
    reply('Thanks. The announcement is ready with the Old Mill in it. @Vera can you check it against the notes?', { by: 'editor' }),
    reply('Checked. Dates, price and class size all match.', { by: 'checker' }),
  ],
};

export const PRICES = 'Most charge **£38 to £52**. Your £45 sits in the middle. Each price links to its page in the file.\n\n| Studio | Price | Length | Seats |\n|---|---|---|---|\n| Harbour Lane | £38 | 2 h | 14 |\n| Riverside | £42 | 2 h | 12 |\n| Old Bakery | £45 | 2 h | 10 |\n| The Barn | £48 | 2.5 h | 10 |\n| Station Road | £52 | 3 h | 8 |';

/** The Chief of Staff's own chats, newest first. */
export const CHIEF = {
  ago: 9,
  chats: [
    { title: 'Spring workshop', lines: [
      say('Get the spring workshop ready: pick a venue, write the announcement, and have it checked.'),
      reply('All three are done.\n\n- **Venue**: Scout picked the Old Mill, £240 a day.\n- **Announcement**: Nib wrote it, 58 words.\n- **Check**: Vera found nothing to fix.\n\nWant me to put it on your website?'),
    ] },
    // One for each look of the clip `schedule-it`, which writes in it.
    { title: 'Class prices', lines: [say('What do other studios charge for a beginner class? Compare five and save a spreadsheet.'), reply(PRICES)] },
    { title: 'Class prices', lines: [say('What do other studios charge for a beginner class? Compare five and save a spreadsheet.'), reply(PRICES)] },
  ],
};

export const ROUTINES = [
  { bot: 'inbox', name: 'Morning brief', prompt: 'Read my unread mail and today’s calendar. Send me what needs me, in five lines or fewer.', schedule: { type: 'daily', time: '08:00', weekdays: [1, 2, 3, 4, 5] } },
  { bot: 'analyst', name: 'Weekly numbers', prompt: 'Chart this week’s sign-ups from signups.csv and tell me what changed since last week.', schedule: { type: 'daily', time: '16:00', weekdays: [5] } },
  { bot: 'research', name: 'Glaze price watch', prompt: 'Check the price of the 5 kg clear glaze. Tell me only if it changed.', schedule: { type: 'interval', everyMinutes: 180, anchorAt: 0 } },
  { bot: 'editor', name: 'Newsletter draft', prompt: 'Draft Tuesday’s newsletter from this week’s news in the room.', schedule: { type: 'daily', time: '10:00', weekdays: [1] } },
];
