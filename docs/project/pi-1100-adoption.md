# Pi 1.10.0 adoption

Desktop aligns the Pi runtime packages at 1.10.0. The agent loop, provider
transports, Codemode sandbox, native Pi session compatibility, and bundled
sidecar all use this release group. Host persistence, the public Plugin SDK,
and the trusted Desktop extension shim retain their existing contracts.

Upstream notes: [Pi 1.9.0](https://github.com/earendil-works/pi/releases/tag/v1.9.0),
[Pi 1.9.1](https://github.com/earendil-works/pi/releases/tag/v1.9.1), and
[Pi 1.10.0](https://github.com/earendil-works/pi/releases/tag/v1.10.0).

## Desktop compatibility

- GPT-6.3 Astra comes from Pi's official OpenAI and Codex wire catalogs.
  The bundled models.dev snapshot supplies published chat metadata. ChatGPT
  discovery requests Codex 0.177.1 and uses the official deployment's default
  window. The account response determines which IDs the user can choose.
  Copilot's Pi catalog no longer pins Grok 4.6. A live account can still return
  it, in which case the existing Grok family mapping uses OpenAI Responses.
- The opted-in Desktop Codemode tool uses Pi's `api()` function to look up
  callable tools and their schemas. Older discovery functions remain available.
  Desktop admits active tools through its existing session lifecycle. The
  coding-agent CLI's pending namespace and `reachesTools` changes do not change
  when a Desktop MCP tool can run or which permission checks it receives.
- Native Pi sessions inherit upstream model identity and model-switch fixes.
  Desktop's own renderer and system-prompt pipeline remain independently owned.
- Pi's Google AI Ultra provider requires an application-owned OAuth client.
  Desktop has no registered client for that provider. TUI rendering, the
  llama.cpp CLI router and its template discovery, and the CLI's Radius
  introduction are managed by upstream entry points outside Desktop.

## Patch audit

The agent-core patch applies without changes. The Pi AI and coding-agent
patches were rebased from the pristine package archives. Anthropic's new
stream factory and default simple stream share Desktop's local request-error
projection. Hosted search, Responses request options, subscription OAuth,
transcript projection, and native compaction retain their Desktop contracts.
