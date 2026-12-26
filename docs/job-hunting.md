# Job hunting

Your bots can search career sites, compare postings with your resume and prepare applications. They are told to show you
each one and wait for your approval before sending it. That is an instruction to the bot: MausBot does not block a submission itself.
The [Job Applications skill](../skills/job-applications/SKILL.md) works with the built-in browser alone. This page adds two
more browsers, both self-hosted:

| Browser | Used for |
|---|---|
| [CamoFox](https://github.com/jo-inc/camofox-browser), based on Firefox | Filling in forms on Ashby, Lever, Greenhouse and other career sites |
| [Obscura](https://github.com/h4ckf0r0day/obscura) | Reading job pages, with far less memory than a full browser |

Some career sites don't allow automated applications. Check a site's terms first: you are responsible for what is sent in your name.
The skill tells the bot to leave CAPTCHAs to you.

## Start the browsers

You need Docker and about 4 GB of free memory. Choose a key once and keep it:

```sh
cd deploy/job-hunt
[ -s .env ] || { key=$(openssl rand -hex 32) && rm -f .env && (umask 077 && echo "JOB_HUNT_KEY=$key" > .env); }
docker compose up -d --build
```

Put your resume in `deploy/job-hunt/files`. Forms can attach files only from there. To use another folder, add
`JOB_HUNT_FILES=/path/to/folder` to `.env`.

Both browsers listen on this computer only, and ask for the key. CamoFox's crash reports, which it sends by default, are turned off.

## Connect them to your bots

Open **Plugins → MCP servers → Add server** and paste this, with your key from `.env` in both places:

```json
{
  "mcpServers": {
    "camofox": {
      "command": "npx",
      "args": ["-y", "@askjo/camofox-browser-mcp@1.19.0"],
      "env": {
        "CAMOFOX_BASE_URL": "http://127.0.0.1:9377",
        "CAMOFOX_ACCESS_KEY": "your key",
        "CAMOFOX_USER_ID": "job-hunt"
      }
    },
    "obscura": {
      "type": "http",
      "url": "http://127.0.0.1:3000/mcp",
      "headers": { "Authorization": "Bearer your key" }
    }
  }
}
```

`CAMOFOX_USER_ID` names the browser profile. Keep it the same so that sign-ins last. Under **Bot access**, give these servers only to
the bot that does your job search: whoever uses CamoFox can use the accounts signed in there.

### If your bots run in the sandbox

CamoFox doesn't work from inside the [bot sandbox](bot-box.md), at either address on this page: its MCP server runs in the
sandbox, which can't reach other programs on this computer or in other containers. MausBot's Docker image turns the sandbox on
where it can. To use CamoFox there, turn the sandbox off:

- With the repository's `compose.yaml`, add `OMB_BOT_BOX: "0"` to the server's `environment` (`.env` alone doesn't set it).
- On a server set up by the installer, run the installer again with `--no-sandbox`.

This turns it off for **every** bot, so do it only on a server you alone sign in to. To keep the sandbox, use Obscura and the
built-in browser without CamoFox.

### When MausBot runs in Docker too

Use this instead of the command above: everything starts together, so that the containers can reach each other. Create
`deploy/job-hunt/.env` as above, or keep the one you have. If the browsers already run on their own, stop them with `docker compose down` in
`deploy/job-hunt`; their sign-ins are kept. Then, from the repository's root:

```sh
touch .env
JOB_HUNT_DIR=./deploy/job-hunt docker compose --env-file .env --env-file deploy/job-hunt/.env \
  -f compose.yaml -f deploy/job-hunt/compose.yaml up -d --build
```

If you set `JOB_HUNT_FILES`, make it a full path. In the JSON above, use `http://camofox:9377` and `http://obscura:3000/mcp`.

## Ask for it

> Find me jobs as a backend developer in Berlin or remote in the EU. Shortlist the five best matches for my resume.

> Prepare the job application for the second one.

The resume's path inside CamoFox is `/home/node/.camofox/uploads/`, followed by the file's name. Tell the bot the name once.

For a daily search, make an automation: *Every weekday at 9, do my job search: check these
companies for new roles and send me a shortlist.* The skill tells the bot to prepare applications there, not send them.
