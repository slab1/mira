# Mira for VS Code

Connect VS Code to a running Mira server for session management, chat, inline ghost-text autocomplete, embedded PTY terminals, and the Mira web workspace panel.

## Commands

- **Mira: Open Chat** (`mira.openChat`) — open the integrated chat view
- **Mira: Open Web Panel** (`mira.openWeb`) — open the Mira web workspace in an editor tab
- **Mira: Create Session** (`mira.createSession`) — start a new agent session
- **Mira: List Sessions** (`mira.listSessions`) — inspect existing sessions
- **Mira: Open Terminal (PTY)** (`mira.openTerminal`) — connect to a server-backed terminal
- **Mira: Set API Token** (`mira.setToken`) — store your bearer token securely in VS Code SecretStorage
- **Mira: Toggle Autocomplete** (`mira.toggleAutocomplete`) — enable or disable inline completions

## Configuration

- `mira.apiUrl` (default: `http://127.0.0.1:4096`) — Mira server base URL
- `mira.model` (default: `openrouter/anthropic/claude-sonnet-4`) — default model for new sessions
- `mira.autocomplete` (default: `true`) — toggle inline ghost-text completions
- `mira.autocompleteModel` (default: `""`) — optional model override for autocomplete

## License

MIT
