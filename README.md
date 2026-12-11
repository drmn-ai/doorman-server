# Doorman.ai server

Doorman.ai is an AI doorman for a website. People talk to it in chat and by voice. Personal agents talk to it over PACT, the Personal Agent Protocol, using `/.well-known/poppy.json`. A site may also publish MCP on its own host. This server does not serve MCP, and it does not depend on a site builder's private API path.

One deployment can answer for several sites. You list them in the `DOORMAN_SITES` environment variable, each with its own subdomain, so a real site's details live in your hosting project and not in this repository. Rows are kept apart by site id. They share one database.

Without `DOORMAN_SITES`, the server answers for an example site on `agent.example.com` (`https://www.example.com/`). Set `DOORMAN_SITES` before you deploy.

**Setting up a server?** Follow [docs/setup.md](docs/setup.md), step by step. `npm run setup` asks a few questions and prints the `DOORMAN_SITES` value and the other settings to paste into Vercel.

Install guides: [drmn.ai/docs](https://drmn.ai/docs) and [doorman-install.md](https://drmn.ai/docs/doorman-install.md).

## License

Apache License 2.0. See [LICENSE](LICENSE). Copyright 2026 Arnaud Budkiewicz.

## Architecture

- **The site** stays on its own domain. A script tag at the end of `<body>` loads the widget from the agent host. There is no `embed.js` file to copy. The server generates it.
- **This service** answers on the agent subdomain (`agent.example.com` in the example). It reads public pages from `{website}/sitemap.xml`, answers visitors and personal agents from those pages, and serves `/.well-known/poppy.json` on the agent host. `organization.domain` on that document is the agent host.
- **Vercel** runs it. `vercel.json` builds with `npm ci` and `npm run typecheck`, serves `public/`, and sends every path except `/assets/*` to `api/index.ts` (60s). `api/maintain.ts` is a private scheduled function with no public URL. It runs at 10:17 UTC (`17 10 * * *`): recrawl, close conversations idle for a day, delete closed ones after 90 days, and drop expired cache rows.
- **Postgres** holds sessions, conversations, pages, and rate-limit counters. The driver uses `prepare: false`, so a pooled URL works. Tables are created on the first request and by `npm run migrate`. There is no migrations directory. The schema is `SCHEMA` in `src/store.ts`.

Chat calls an OpenAI-compatible `POST {base_url}/chat/completions`. The example site uses xAI (`https://api.x.ai/v1`, `grok-4.7`, `reasoning_effort: low`). Voice is a separate choice. The default is xAI: `POST {base_url}/realtime/client_secrets`, then `wss://{host}/v1/realtime`. Set `voice_provider` to `deepgram` to use [Deepgram's Voice Agent](https://developers.deepgram.com/docs/build-a-voice-agent) instead. Another host works for chat when it speaks that chat API. Leave the xAI voice settings unless that host implements the same voice API.

The server does not capture leads, sign-ins, or orders. It gives information from public pages. It cannot book, sign up, or change accounts.

## Quick start

Needs Node.js 22.18 or newer.

```sh
git clone https://github.com/drmn-ai/doorman-server
cd doorman-server
npm ci
npm run typecheck
```

`npm test` needs Postgres at `TEST_DATABASE_URL`. If that variable is unset, the default is `postgres://doorman:doorman@localhost:5432/doorman_test`. Do not point tests at a production database.

`DOORMAN_PLUGIN_DIR` is optional. When it is unset, tests still pass. When it points at a checkout whose `assets/` folder contains `widget.js` and `mic-worklet.js`, those tests also check that `public/assets` matches that checkout.

```sh
npm run migrate   # needs DATABASE_URL or POSTGRES_URL
npm test
npm run dev       # DATABASE_URL, optional DOORMAN_DOMAIN, TLS_CERT, TLS_KEY
```

Copy [`.env.example`](.env.example) to `.env` for a local run. `.gitignore` ignores `.env*` and keeps `.env.example`.

`DOORMAN_ALLOW_PRIVATE=1` is local only. It lets the crawler and other outbound fetches use loopback and private addresses. Never set it in production.

`DOORMAN_AI_BASE_URL` points chat, and xAI voice, at a stand-in base URL for a local test. It must use `https://` unless `DOORMAN_ALLOW_PRIVATE=1` is set. It does not change a Deepgram voice endpoint. Do not use the stand-in in production.

Relative imports keep a `.ts` extension. Node 22.18 and later strip types and load those files as they are. `rewriteRelativeImportExtensions` in `tsconfig.json` is for the Vercel build, which compiles traced `.ts` files to `.js`. Do not remove it, and do not strip the `.ts` extensions from relative imports.

## Configure the site

The quickest way to build this setting is `npm run setup`: it asks for each site, checks every answer with the server's own rules, and prints the value. `npm run setup -- --check '<value>'` (or `--check -` to read it from standard input) checks a value you already have and shows what each site resolves to. Neither saves or sends anything.

Set `DOORMAN_SITES` to a JSON array with one object per site. The fields are `SiteConfig` in [`src/sites.ts`](src/sites.ts). Only `id`, `domain`, `website` and `name` are required:

```json
[
  {
    "id": "acme",
    "domain": "agent.acme.com",
    "website": "https://www.acme.com/",
    "name": "Acme",
    "origins": ["https://www.acme.com", "https://acme.com"],
    "instructions": "Answer for Acme, warmly, in a few sentences.",
    "text": { "greeting": "Hi! Ask me anything about Acme." }
  }
]
```

- `id` keeps the site's rows apart: `a-z`, `0-9` and `-` only. Keep it the same once the site is live, or its conversations and pages stay under the old id.
- `domain` is the agent host, with no scheme or path.
- `website` is the origin the crawler reads, with a trailing slash. It must use `https://`, like `origins` and `ai.base_url`; `http://` is accepted only with `DOORMAN_ALLOW_PRIVATE=1`, for a local run.
- `origins` are the exact `Origin` values allowed to call `/v1/*` (scheme and host, no path, no trailing slash). The default is the origin of `website` alone.
- Brand voice: `instructions`, `assistant_name`, `description`, `text.title`, `text.greeting`. Leave `instructions` out for the default voice: a short, friendly assistant that answers only from the pages it was given.
- `ai`, `limits`, `text` and `deepgram` take only the fields you change. The rest keep the defaults in `src/sites.ts` (xAI `grok-4.7`, xAI voice `eve`, key in `XAI_API_KEY`, 500 replies a day).
- Voice provider: omit `voice_provider`, or set it to `xai`, and voice stays on xAI. Set `voice_provider` to `deepgram` to use Deepgram for calls. `DOORMAN_VOICE_PROVIDER` is the deployment default when a site omits the field. A site's own value wins. Chat is unchanged either way.

A host that is not a site's `domain` and not in `DOORMAN_ALIASES` gets HTTP 404. A call whose `Origin` is not in `origins` gets HTTP 403.

### Voice providers

Voice is off when `voice` is false, or when that provider's key is missing. The widget then has no microphone button. Text chat keeps using `ai.base_url`, `ai.model`, and `ai.api_key_env`.

**xAI (default).** `POST /v1/voice/session` calls `{ai.base_url}/realtime/client_secrets` and returns `provider: "xai"`, a short-lived token, and the realtime session (voice `ai.voice_name`, default `eve`). The widget opens `wss://{host}/v1/realtime` with the `xai-client-secret.` subprotocol. Same limits as before: 4 sessions per 10 minutes per visitor, `limits.daily_voice` per day (default 40), and `limits.voice_minutes` per call (default 5).

**Deepgram.** Set `voice_provider` to `deepgram` and put the key in `DEEPGRAM_API_KEY`. Do not put the key in `DOORMAN_SITES`. The session endpoint exchanges it at `POST https://api.deepgram.com/v1/auth/grant` (`Authorization: Token …`) for a JWT of about 30 seconds with `usage::write` for `/agent`. The response tells the widget to open the Voice Agent socket with subprotocols `bearer` and that token. The socket stays open after the token expires. The browser is given the Settings message and nothing else: no key, no grant URL, no model credentials.

Defaults, in `src/sites.ts` and overridable per site or with the environment variables below:

| Setting | Default | Site field | Environment |
| --- | --- | --- | --- |
| Voice | `aura-2-thalia-en` (Aura, speak version `v1`) | `deepgram.voice` | `DEEPGRAM_VOICE` |
| Speech-to-text | `nova-3` | `deepgram.listen_model` | `DEEPGRAM_LISTEN_MODEL` |
| Think provider | `open_ai` (a Deepgram-managed model, so no second key) | `deepgram.think_provider` | `DEEPGRAM_THINK_PROVIDER` |
| Think model | `gpt-4o-mini` | `deepgram.think_model` | `DEEPGRAM_THINK_MODEL` |
| WebSocket | `wss://agent.deepgram.com/v1/agent/converse` | `deepgram.endpoint` | `DEEPGRAM_ENDPOINT` |

A site field wins over the environment variable. Think providers are the managed ones: `deepgram`, `open_ai`, `anthropic`, `google`, `groq`, `nvidia`. `aws_bedrock` is rejected because it would put cloud credentials in the browser.

The socket URL has to be `wss://` with a path and no user, password, query, or fragment. Regional Voice Agent URLs are `wss://api.us.deepgram.com/v1/agent/converse`, and the same for `eu`, `au`, and `in`. A token for those hosts is minted on that same host. Any other socket, including a proxy you run, still mints the token on `api.deepgram.com`, so the key is not sent to that proxy.

Audio is 16-bit PCM at 24 kHz, which is what the widget records and plays. The agent greets with `text.greeting`, speaks from the same voice instructions as xAI, and can call `search_site`. The widget sends `KeepAlive` every 8 seconds only while the microphone is not streaming, stops playback on `UserStartedSpeaking`, and answers `FunctionCallRequest` with `FunctionCallResponse`. A `FunctionCallCancelled` gets no answer.

```json
{
  "id": "acme",
  "domain": "agent.acme.com",
  "website": "https://www.acme.com/",
  "name": "Acme",
  "voice_provider": "deepgram",
  "deepgram": { "endpoint": "wss://api.eu.deepgram.com/v1/agent/converse" }
}
```

If `DOORMAN_SITES` is not valid, the server does not start: the error names the site and the field. A one-line JSON value is easiest to paste into the Vercel dashboard (Project, Settings, Environment Variables), as the value itself with no quotes around it. Keys stay in their own variables; never put a key in `DOORMAN_SITES`. Redeploy after you change it.

The crawler reads every URL in `{website}/sitemap.xml` on that same host. A sitemap index is followed one level, up to 20 child sitemaps, and at most 150 page URLs. If the sitemap is missing or not HTTP 200, the only page read is the `website` URL. It does not fetch `llms.txt`. Page text comes from the HTML (title, meta description, and the visible body), capped at 30,000 characters. Matching is keyword search.

```sh
npm run migrate
npm run crawl -- example
```

Output looks like `example: 12 pages read`. A page that leaves the sitemap is deleted. A fetch that fails is kept.

## Deploy on Vercel

Use a new Vercel project for this doorman only. Framework **Other**. Root directory unchanged. Vercel Hobby is enough. `vercel.json` already sets the install command, the typecheck build, and `outputDirectory` to `public`.

Give the project its **own** Neon or other Postgres database, connected only to this project. A Vercel team has one Neon install. Add a new database on that install. Do not point this project at a database another app already uses. Prefer the pooled connection string. Neon can set `DATABASE_URL` when the database is connected only to this project.

Production environment variables (set in the dashboard under Settings, Environment Variables, or with `npx vercel env add`, never committed). `npm run setup` prints `DOORMAN_SITES`, `DOORMAN_ALIASES` and a new `VISITOR_SALT`; [docs/setup.md](docs/setup.md) walks through every step.

| Name | Purpose |
| --- | --- |
| `DOORMAN_SITES` | JSON list of the sites this deployment answers for. See [Configure the site](#configure-the-site). |
| `DATABASE_URL` | Postgres URL for this project only. `POSTGRES_URL` is the fallback. |
| `XAI_API_KEY` | Provider key named by `ai.api_key_env` (default `XAI_API_KEY`). Chat uses it. xAI voice uses it too. |
| `DEEPGRAM_API_KEY` | Deepgram key, only when voice uses Deepgram. The browser never receives it. |
| `DOORMAN_VOICE_PROVIDER` | Optional. `xai` (default) or `deepgram`, for sites that don't set `voice_provider`. |
| `VISITOR_SALT` | Long random secret. `openssl rand -hex 32`. |
| `DOORMAN_ALIASES` | JSON of extra hosts to site id. Include the `*.vercel.app` host, for example `{"doorman-server.vercel.app":"example"}`. Use the real project host. |
| `DOORMAN_POSITION` | One of the five positions below. Default `bottom-right`. |

Do not set `DOORMAN_ALLOW_PRIVATE` on Vercel.

```sh
npx vercel link
npx vercel deploy --prod
```

Redeploy after environment changes when the new process must see them.

Another host works only if it runs Node.js 22.18 or newer, serves HTTPS, sets the same variables, and can run `npm run crawl` on a schedule. There is no Dockerfile. `npm run dev` is the Node server.

## Agent subdomain and DNS

Add the agent hostname on the Vercel project **first**. Copy the DNS target the project shows. Only then create the DNS record.

For a subdomain, that record is a CNAME to the target Vercel shows. Wait until the project says the configuration is valid and the certificate is issued. A CNAME created while the domain is missing on the project fails TLS.

Dashboard: Project, Settings, Domains, add `agent.example.com`. Or, after `vercel link`:

```sh
npx vercel domains add agent.example.com PROJECT
```

`PROJECT` is the name from `npx vercel project ls`. That connects a hostname you already own. It does not buy a domain.

## Embed

On every page, at the end of `<body>`:

```html
<script src="https://agent.example.com/embed.js" defer></script>
```

`embed.js` is sent with `Cache-Control: public, max-age=0, must-revalidate`. It sets `window.DoormanAi` and loads `/assets/widget.js` and `/assets/mic-worklet.js` with `?v=` set to a 12-character hash of that file (or a short git SHA, or the package version, if the file cannot be read). Versioned asset URLs are cached for a year. Unversioned `/assets/*` responses are cached for an hour.

`data-position` on the script tag overrides `DOORMAN_POSITION` when it is one of these five values. Anything else is treated as `bottom-right`.

| Value | Place |
| --- | --- |
| `bottom-right` | 20px from the right and the bottom (default) |
| `bottom-left` | 20px from the left and the bottom |
| `bottom-center` | centered along the bottom |
| `middle-right` | 20px from the right, vertically centered |
| `middle-left` | 20px from the left, vertically centered |

On viewports 520px wide or narrower, `middle-right` and `middle-left` drop to the bottom so the button stays on screen.

```html
<script src="https://agent.example.com/embed.js" data-position="bottom-left" defer></script>
```

The widget only calls back from origins listed in `origins`.

## poppy.json

The agent host generates its own document at `https://agent.example.com/.well-known/poppy.json`. Do not hand-write that one. `organization.domain` is the agent host. `endpoint` is `https://agent.example.com/v1/conversations`. `auth` is `{ "disabled": true }`. If `agents` is false in the site config, that URL returns 404. `logo_uri` is included only when the site config sets an https URL. The response is cached for 5 minutes and allows any origin.

```json
{
  "protocol_version": "1.0",
  "organization": {
    "name": "Example",
    "domain": "agent.example.com"
  },
  "auth": { "disabled": true },
  "agent": {
    "protocols": [
      {
        "type": "poppy",
        "endpoint": "https://agent.example.com/v1/conversations",
        "description": "Questions about Example. It gives information only and cannot book, sign up, or change anything."
      }
    ]
  }
}
```

On the main site, publish a document at `/.well-known/poppy.json` only when you control that path. `organization.domain` there is the host that serves the file. `endpoint` still points at the agent host. If the site host already serves that path, leave the existing file. Do not add a cross-host redirect. Since 16 October 2026 a cross-host redirect of this document describes the target host, not the site the visitor typed.

Personal Agent routes on the agent host:

- `POST /v1/conversations`
- `POST /v1/conversations/:id/messages`
- `GET /v1/conversations/:id/events`
- `POST /v1/conversations/:id/handoff`
- `POST /v1/conversations/:id/handoff/cancel`
- `POST /v1/conversations/:id/close`

Unknown ids return 404 `conversation_not_found`. Other methods on the collection return 405.

`GET /` returns plain text: `Doorman.ai answers here for Example.`

## Rate limiting

The app's own caps are per site, set by `limits` in `DOORMAN_SITES` (defaults in `src/sites.ts`) and in `src/app.ts`:

- Chat: 20 messages per 5 minutes per visitor, then HTTP 429 with `{"message":"You're sending messages quickly. Please wait a few minutes."}`.
- Voice: 4 sessions per 10 minutes per visitor, and 40 sessions per day, 5 minutes each, then HTTP 429.
- Search: 40 requests per 10 minutes per visitor, then HTTP 429 with `{"message":"Too many searches."}`. `/v1/search` only answers when `voice` is true.
- Replies: 500 per day across chat and personal agents. Past that, the HTTP status is still 200 and the reply is `The assistant has answered as many questions as it can today. Please try again tomorrow, or use the contact page.`
- Personal agents: 300 requests per minute.

A visitor bucket is an HMAC of the IP with `VISITOR_SALT`. The IP is not stored.

Put a Vercel Firewall rule on this project as well. It is not a file in this repo. Recommended rule: **30 requests per minute per IP**, path prefix `/v1`, exceeded action HTTP 429. `/embed.js`, `/.well-known/poppy.json`, and `/assets/*` stay outside the rule.

```sh
npx vercel firewall rules add "Doorman /v1 per IP" \
  --condition '{"type":"path","op":"pre","value":"/v1"}' \
  --action rate_limit \
  --rate-limit-window 60 \
  --rate-limit-requests 30 \
  --rate-limit-keys ip \
  --rate-limit-action rate_limit \
  --yes
npx vercel firewall diff
npx vercel firewall publish --yes
```

Counters are per Vercel region, so the worldwide total can be higher than 30. If the plan cannot add the rule, keep the in-app caps.

## Verify

Replace the hosts.

```sh
curl -sI https://agent.example.com/embed.js
curl -sI https://agent.example.com/.well-known/poppy.json
curl -sI https://www.example.com/.well-known/poppy.json
curl -s https://agent.example.com/v1/chat \
  -H 'Origin: https://www.example.com' \
  -H 'Content-Type: application/json' \
  -d '{"messages":[{"role":"user","content":"What do you offer?"}]}'
```

Expect:

- `embed.js`: HTTP 200, `content-type` contains `javascript`, `cache-control` contains `must-revalidate`.
- Agent `poppy.json`: HTTP 200, `protocol_version` `1.0`, `organization.domain` is the agent host, `endpoint` is `https://agent.example.com/v1/conversations`.
- Main-site `poppy.json`: HTTP 200 when you published that file. Skip the check when you left an existing file in place.
- Chat: HTTP 200 and a JSON `reply` string. The first reply can be the unavailable sentence if the crawl has not finished or the key is missing. A 403 means `Origin` is not in `origins`.

Do not call `/v1/voice/session` in a loop, and do not print a voice token. An xAI voice token lasts about 120 seconds. A Deepgram token lasts about 30 seconds and is only for opening the socket; the call keeps going after it expires.
