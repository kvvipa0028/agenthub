# AgentHub Repository Guidelines

- Keep `apps/server` free of native C++ SQLite dependencies (use Node 22+ built-in `node:sqlite`).
- Never commit personal LAN IPs, usernames, `.env`, `*.token`, or real credentials.
- Keep MCP exposure in `apps/cli/src/mcp.ts` strictly to the 3 standard tools (`archive_artifact`, `read_artifact`, `check_code_state`).
- Run `npm run typecheck && npm run typecheck -w @agenthub/desktop && npm test` before committing changes.
