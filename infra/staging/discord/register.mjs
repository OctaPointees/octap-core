// Registers `/infra` in the OctaP Discord server (OCT-356). Run it once, and again only when the
// command changes. A server command shows up at once, unlike a global one.
//
//   DISCORD_APPLICATION_ID=… DISCORD_GUILD_ID=… DISCORD_BOT_TOKEN=… node infra/staging/discord/register.mjs
//
// The bot token is used here only, from your own terminal: the Lambda never needs it.
const env = (name) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

const subcommand = (name, description, options) => ({ type: 1, name, description, ...(options ? { options } : {}) });
const command = {
  name: 'infra',
  description: 'Staging: status, start, stop, and deleting a test account',
  // Server only, never in DMs.
  contexts: [0],
  options: [
    subcommand('status', 'What is running on staging now'),
    subcommand('start', 'Start staging (about 6 minutes)'),
    subcommand('stop', 'Stop staging so it stops billing'),
    subcommand('delete-account', 'Delete a console account and what it alone owns: preview first, then Delete', [
      { type: 3, name: 'email', description: "The account's Google email", required: true, max_length: 254 },
    ]),
  ],
};

const response = await fetch(
  `https://discord.com/api/v10/applications/${env('DISCORD_APPLICATION_ID')}/guilds/${env('DISCORD_GUILD_ID')}/commands`,
  {
    method: 'PUT',
    headers: { authorization: `Bot ${env('DISCORD_BOT_TOKEN')}`, 'content-type': 'application/json' },
    body: JSON.stringify([command]),
  },
);
if (!response.ok) {
  console.error(`Discord answered ${response.status}: ${await response.text()}`);
  process.exit(1);
}
console.log('Registered /infra status, start, stop and delete-account.');
