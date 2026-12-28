# Agentastic magpie plugin (prototype)

Agentastic's hosted models as a magpie / OpenCode provider, bridged through
the local Agentastic CLI over ACP (`agentastic acp`, experimental).
Modelled on magpie-community/plugins' ACP plugins (`agy-cli`, `mistral-vibe`).
Agentastic itself issues no API key and its Task API is not open yet; this
uses your own signed-in CLI, the way those plugins use theirs.

## Use

1. Install the Agentastic CLI:
   `curl -fsSL https://releases.agentastic.ai/agent/install.sh | sh`
   (the documented `npm install -g @agentastic/cli` 404s as of 2026-12-28)
2. `magpie plugin add ./agentastic-magpie-plugin`
3. `magpie plugin login agentastic` — opens the `agentastic login
   --no-browser` link; sign in, paste the one-time code back.
   (Or sign in first with `agentastic login --no-browser` in a terminal.)
4. `magpie provider test agentastic`, then use models as
   `agentastic/agentastic:code-free` etc. The model list is read live from
   ACP `session/new` configOptions.

Binary lookup: `$AGENTASTIC_BIN`, `./.agentastic-home/bin/agentastic`
(this folder's test install), `~/.agentastic/bin/agentastic`, then PATH.

## Prototype limits

- One ACP process + session per request; conversation history is flattened
  into the prompt (no session reuse / prompt cache).
- No tool-call bridge: sessions run in `ask` mode in an empty temp dir and
  permission requests are rejected — the model answers, it does not act.
- Text only (no images; ACP here reports `promptCapabilities.image: false`).
- Usage/quota hook not implemented; Hobby-plan allowance unverified.
- Whether magpie accepts model ids containing `:` (e.g.
  `agentastic:code-free`) is unverified — first thing to check in magpie.

## Smoke test (no magpie)

```
node smoke.mjs          # binary + live model list (works signed out)
node smoke.mjs prompt   # one prompt (needs `agentastic login` first)
```
