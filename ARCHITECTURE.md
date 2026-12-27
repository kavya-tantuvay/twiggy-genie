# Architecture

```mermaid
flowchart LR
  Web["Genie website"] -->|"chat, SSE"| Agent["Genie agent"]
  Agent <-->|"streaming, tool calls"| LLM["Gemini"]
  Agent -.->|"if the model fails"| Planner["Rule-based planner"]
  Agent -->|"MCP client, in process"| MCP["MCP server, 8 tools"]
  Planner --> MCP
  Other["Claude Desktop, Cursor, Inspector"] -->|"HTTP /mcp + bearer token"| MCP
  Web -->|"REST /api"| Service["Cart, orders, search"]
  MCP --> Service
  Service --> Rules["Safety rules"]
  Service --> DB[("Postgres")]
```

One Express app serves everything. The website, the REST API and the MCP tools all call the same functions, so there is no path around the safety rules. On Vercel the app runs as one function that keeps nothing important in memory. Every request finds its user from the token and its state from Postgres.

## Data model

| Table | Holds | Notes |
| --- | --- | --- |
| `restaurants`, `dishes` | The dataset, with its original ids | Read once per server and kept in memory, because it never changes |
| `users` | Login and food profile | Passwords are hashed with scrypt and a random salt |
| `tokens` | Website sessions and MCP tokens | Only a SHA-256 hash is stored, with an expiry |
| `carts`, `cart_items` | One cart per user, one restaurant per cart | `version` goes up on every change |
| `confirmations` | Ids from `preview_order` | Tied to a user, a cart version, a step and a 10-minute expiry |
| `orders` | A copy of the items and total at the time of ordering | Status is worked out from `placed_at` |
| `chats` | Recent messages, chat rules, and the id waiting for a yes | |

## Placing an order

1. `preview_order` checks the cart and saves a random confirmation id with the current cart version.
2. The user sees the items, total, address and ETA.
3. `place_order` runs in one transaction. It marks the confirmation as used, but only if it belongs to this user, is unused and has not expired. Then it checks that the cart version is the same and runs every safety rule again.
4. Above ₹2000, step 3 returns a second confirmation id instead of ordering. Only that one places the order.

**Why the confirmation id lives in code.** A prompt such as "always ask first" is a request, and a model can forget it or be talked out of it. An id that the database must accept is a fact. In Genie the model never receives `place_order` or the id. When the user's whole message is a plain "yes" straight after a preview, code places the order. "Yes, but make it two" is treated as a change. An outside assistant does hold the id, so the server can't prove that it asked its user, but it can't skip the preview, reuse an id, or order a changed cart.

## Ask or act

`clarifyingQuestion` in `src/understand.ts` decides this before the model runs. Genie asks when a message changes an empty cart ("make it two"), or gives nothing to search for ("something nice"). Otherwise it acts, because the preview is a cheap place to correct a wrong guess. It asks once, then acts on the next message.

## Guardrails

| Risk | What stops it |
| --- | --- |
| Allergens and diet | `whyBlocked` runs in search, add to cart, preview and order. It also reads dish names, in case a tag is missing. |
| "No peanuts" said in chat | Read by code and added to the rules for that chat. Chat can only make rules stricter. |
| "Under ₹300" | Code adds the limit to every search and to the preview, even if the model leaves it out. |
| Instructions hidden in restaurant text | Descriptions never leave the server. Tools return a line built from the cuisine and city. |
| Changed delivery address | No tool accepts an address. It always comes from the profile. |
| Another user's data | No tool accepts a user id. The user comes from the token. |

## Trade-offs

- **Rule-based planner as a backup.** Free model quotas run out. The planner keeps ordering working, with less natural language. The cost is a second path to maintain.
- **Status from the clock instead of a background job.** It suits servers that sleep, and it is always correct. It can't model random delays.
- **Stateless MCP.** Any server can answer any request, which suits Vercel. The server can't push messages to MCP clients.
- **Catalogue in memory.** 3,000 dishes are quick to filter and simple to test. A real catalogue would filter in SQL.
- **Descriptions removed instead of cleaned.** Filtering for bad phrases always misses some. We lose the original text, which here only repeats the cuisine and city.
- **Plain JavaScript website.** No build step and little code. React would be better if the interface grew.
