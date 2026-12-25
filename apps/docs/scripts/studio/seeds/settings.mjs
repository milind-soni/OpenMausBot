// What the Vault holds in the pictures of Settings. The sites are made up, and the values are words no chat in the story uses, because the app hides them wherever they appear.
const LOGINS = [
  { site: 'old-mill.example', username: 'ada@example.com', password: 'Teasel-Lantern-4417', bots: ['research'] },
  { site: 'northfield-clay.example', username: 'ada-pottery', password: 'Quillwort-Harbinger-2093', totp: 'KRUGS4ZANFZSAYJA', bots: 'all' },
  { site: 'market-square.example', username: 'ada@example.com', password: 'Larkspur-Tinderbox-7786', bots: ['analyst', 'editor'] },
];

export async function fill({ api, bots }) {
  for (const login of LOGINS) await api('POST', '/api/logins', { ...login, bots: login.bots === 'all' ? 'all' : login.bots.map((template) => bots[template]) });
  await api('POST', '/api/vault/secrets', { name: 'Website key', value: 'cowslip_9f27c1d4e8b0a653', bots: [bots.coder] });
}
