# nanogpt-acp

An **ACP (Agent Client Protocol)** coding agent for [NanoGPT](https://nano-gpt.com).

Use all **580+ NanoGPT models** (subscription or pay-as-you-go) directly inside the **official T3 Code Desktop, Web, iOS, and Android apps** (or any ACP-compatible client like Zed) — no fork or patches required.

## Features

- **Dynamic live model catalog**: Automatically fetches `/models?detailed=true` with context length, reasoning effort levels, vision, tool calling, service tiers, and pricing.
- **Subscription & Pay-as-you-go catalogs**: Switch between `All models` (`/api/v1`), `Subscription only` (`/api/subscription/v1`), and `Pay-as-you-go only` (`/api/paid/v1`) via CLI flag, environment variable, or directly in the composer's **Catalog** option.
- **Per-model options**:
  - **Reasoning**: Automatically advertises each model's supported reasoning efforts (`low`, `medium`, `high`, etc.) or thinking toggle.
  - **Web search**: Switch between `Off`, `Standard (:online)`, and `Deep (:online/linkup-deep)` per session.
  - **Service tier**: Exposed automatically for models supporting custom tiers.
- **Native coding tools & T3 permission modes**: `read_file`, `write_file`, `edit_file` (with rich inline diffs), `list_dir`, `glob`, `grep`, and `run_command` gated by ACP `session/request_permission` (honors T3 Code's Supervised, Auto-accept edits, and Full access modes).
- **MCP support**: Automatically connects to HTTP MCP servers passed by the ACP client (including T3 Code's built-in MCP server).
- **Built-in slash commands**:
  - `/usage` — Check NanoGPT USD/Nano balance and daily/weekly/monthly subscription quotas.
  - `/models [query]` — Search models in your active catalog with context length, capabilities, and pricing.
  - `/compact` — Summarize earlier turns to free context window.
- **Zero runtime dependencies**: Pure Node.js (>= 20) + TypeScript.

---

## Quick Start in Official T3 Code

### 1. Install `nanogpt-acp` globally (or run via `npx`)

```bash
npm install -g github:ramyodev/nanogpt-acp
```

Or run directly from a local clone:

```bash
git clone https://github.com/ramyodev/nanogpt-acp.git
cd nanogpt-acp
npm install
npm run build
npm link
```

### 2. Add to T3 Code

1. Open **T3 Code** → **Settings → Providers → Add provider → Show more → Local ACP command**.
2. Set:
   - **Display name**: `NanoGPT`
   - **Executable**: `nanogpt-acp` (or absolute path like `/usr/local/bin/nanogpt-acp`, or `npx` with arguments `-y` and `github:ramyodev/nanogpt-acp`)
   - **Arguments** *(optional)*: `--mode` and `subscription` (if you want to default to subscription-only models)
3. **Authenticate** (pick either way):
   - **Option A (Sign in button)**: Click **Sign in** on the NanoGPT provider card in T3 Code — it opens an interactive setup prompt where you paste your API key from [nano-gpt.com/api](https://nano-gpt.com/api) and choose your default catalog (`all` / `subscription` / `paid`). Credentials are saved to `~/.config/nanogpt-acp/config.json` with `0600` permissions.
   - **Option B (Environment variable)**: Add `NANOGPT_API_KEY` (and optionally `NANOGPT_ENDPOINT_MODE=subscription`) under that provider's **Environment** settings in T3 Code.

---

## CLI Usage

```bash
# Run interactive setup (validates key + saves to ~/.config/nanogpt-acp/config.json)
nanogpt-acp login

# Check active credentials, model count, balance, and subscription status
nanogpt-acp status

# Remove saved credentials
nanogpt-acp logout

# Start ACP stdio server (used by T3 Code / ACP clients)
nanogpt-acp [--mode all|subscription|paid] [--base-url <url>] [--model <id>]
```

### Environment Variables

| Variable | Description |
| --- | --- |
| `NANOGPT_API_KEY` | NanoGPT API key from [nano-gpt.com/api](https://nano-gpt.com/api) (also accepts `NANO_GPT_API_KEY`) |
| `NANOGPT_ENDPOINT_MODE` | `all` (default), `subscription`, or `paid` |
| `NANOGPT_BASE_URL` | Optional custom NanoGPT origin or `/api/.../v1` base URL |
| `NANOGPT_DEFAULT_MODEL` | Optional default model ID (e.g. `deepseek/deepseek-v3.2`) |
| `NANOGPT_PINNED_MODELS` | Optional comma-separated model IDs to pin at the top of the model picker |
| `NANOGPT_ACP_CONFIG_DIR` | Override config & session storage directory (default: `~/.config/nanogpt-acp`) |

## License

MIT
