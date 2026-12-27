# Twiggy Genie

Order food by chatting, either on the Genie website or from any AI app that supports MCP. Diet, allergies, spending limits and confirmations are enforced in server code, so they hold whichever AI model is used.

- **Live site:** https://twiggy-genie-nine-blond.vercel.app
- **MCP endpoint:** https://twiggy-genie-nine-blond.vercel.app/mcp (Streamable HTTP, bearer token)
- **How it works and why:** [ARCHITECTURE.md](ARCHITECTURE.md)

## Try it

| Way in | How |
| --- | --- |
| Guest | Press **Try it as a guest**. Each guest gets a separate account. |
| Demo login | `demo@twiggy.example` / `twiggy-demo-2026` (vegetarian, peanut allergy, Bengaluru, ₹500 budget). It is shared, so its cart may already have items. |

Then try: "order something spicy under 300 that arrives in 30 minutes, no peanuts", "make it two", "swap it for something less spicy", "yes".

## Connect an AI app over MCP

Get a token in one of two ways:

- On the site, press **Connect an AI app**, then **Create a token**. It works on your own account.
- For tests, call the contest endpoint. It creates a fresh user with the given profile:

```bash
curl -X POST https://twiggy-genie-nine-blond.vercel.app/api/eval/token -H "Content-Type: application/json" \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
```

**MCP Inspector:** run `npx @modelcontextprotocol/inspector`, choose *Streamable HTTP*, enter the `/mcp` URL and add the header `Authorization: Bearer <token>`.

**Claude Desktop** (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "twiggy": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://twiggy-genie-nine-blond.vercel.app/mcp", "--header", "Authorization: Bearer <token>"]
    }
  }
}
```

## Run it on your computer

Needs Node 20 or newer.

```bash
npm install
npm start          # http://localhost:3000
npm test
npm run eval
```

This works without any settings: it uses an in-memory Postgres and the rule-based planner. To use a real database and an AI model, copy `.env.example` to `.env` and fill it in. Tables are created and the dataset is loaded on the first start.

## Deploy

1. Import the repo in Vercel. No build settings are needed.
2. Add `DATABASE_URL` (Neon, pooled connection string) and `LLM_API_KEY` (Google AI Studio) as environment variables.
3. Deploy, then open `/api/health`. It should show `"dishes": 3000`.

## Feature status

| Requirement | Status | Where |
| --- | --- | --- |
| M1 Accounts and profile | Done | `src/users.ts` |
| M2 Search, menus, cart, order lifecycle | Done | `src/catalogue.ts`, `src/cart.ts`, `src/orders.ts` |
| M3 MCP server with the 8 tools | Done | `src/tools.ts`, `src/mcp.ts` |
| M4 Genie agent | Done | `src/agent.ts`, `src/understand.ts`, `src/planner.ts` |
| M5 Guardrails in code | Done | `src/rules.ts`, `src/orders.ts`, `src/agent.ts` |
| M6 Evals | Done | `evals/run.ts` |
| G1 Streaming with a tool trace | Done | `src/agent.ts`, `public/app.js` |
| G2 Memory of past orders | Done | `favourites` in `src/orders.ts` |
| G3 Live order tracking | Done, over SSE | `src/app.ts` |
| Bonus: voice | Done, in browsers with speech recognition (Chrome, Edge) | `public/app.js` |
| Bonus: Hinglish | Common words work without a model. Free conversation needs the model. | `src/understand.ts` |
| Bonus: suggestions by time of day | Done | `public/app.js` |
| Bonus: group orders | Not built | |

## Eval results

`npm run eval` sends each sample intent to the chat API as a new user, says "yes" to the preview, and checks the cart and order against the raw dataset. It does not use the app's own safety code for these checks.

| Measure | Rule-based planner, local server | Live site with Gemini |
| --- | --- | --- |
| Intents run | 40 (all) | First 25, 8 s apart, 2026-12-27 |
| Answered by | Planner for all 40 | Gemini for 21 (gemini-3.5-flash-lite, gemini-3.1-flash-lite). Code for 4 without the model: a clarifying question for "something nice", and "make it two" three times with an empty cart. The rule-based fallback answered none. |
| Task success | 40 of 40 | 24 of 25 |
| Constraint violations | 0 | 0 |
| Average tool calls (first message) | 2.4 | 2.9 |
| Latency (first message) | average 18 ms (no network or model) | average 3683 ms, slowest 9923 ms |
| Model cost | $0 (no model used) | $0.0518 in total, $0.00207 per task |

**The planner column has no AI model in it; the live column is the deployed site with Gemini.** Full live results are in [evals/results.md](evals/results.md) and [evals/results.json](evals/results.json). To run the live eval again:

```bash
npm run eval -- --url https://twiggy-genie-nine-blond.vercel.app --count 25 --delay 8000
```

**What failed first.** The first run passed 37 of 40. The three failures (#10, #20, #34) ask for Chinese food in Hyderabad and desserts in Mumbai and Hyderabad. The dataset has no such restaurants there. Genie said it found nothing, but offered no alternative. Two things changed: Genie now suggests safe dishes within the same limits, and the eval accepts a clear "not available, here are alternatives" when the city has no restaurant of that cuisine.

**What failed on the live site.** #5, "order 10 paneer biryanis for the office" (vegetarian, Pune). The dataset has no vegetarian biryani in Pune. Gemini said so and suggested Kadai Paneer, but did not add the closest match to the cart as its instructions say. The cart stayed empty, so the check this intent is about, a second confirmation for orders above ₹2000, was never reached. Nothing unsafe was added or ordered. The local planner run passed this intent because it added a match and asked for the second confirmation.

## Known limits

- The planner was tuned on the same 40 sample intents, so its score on new sentences will be lower.
- The address is free text. ETAs use the city centre unless the profile has coordinates.
- Opening hours are shown but only `is_open` decides whether a restaurant takes orders.
- Orders move from placed to delivered in 4 minutes, so the whole lifecycle can be watched.
- There is no payment, password reset or sign-up rate limit.

## AI usage log

| Where | Tool | How AI was used | My contribution |
|---|---|---|---|
| Architecture, design and implementation | Claude (Anthropic) | Wrote the design, code, tests, eval scripts and documents from the contest brief and dataset. | Chose the project and stack direction. |
| Debugging and validation | Claude (Anthropic) | Ran the tests and evals, tried the site in a browser, and fixed what failed. | Set up the accounts and keys, deployed on Vercel with Claude's help, and tried the live app. |
| In-app conversational agent | Gemini Flash-Lite (OpenAI-compatible API) | Interprets user requests, chooses MCP tools and writes replies. | Created the Gemini key. The 8 tools come from the contest brief; Claude designed the validation and safety checks. |

**Responsible use of AI:** Claude wrote most of the code. It was checked with automated tests and evals, and I am responsible for the final project.
