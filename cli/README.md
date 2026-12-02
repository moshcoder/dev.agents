# @profullstack/devagents

The command line for [dev.agents](https://dev.agents.pit.world), an agentic software toolchain on the c0mpute network.

```sh
npm i -g @profullstack/devagents
devagents login --token dak_...          # create a token at https://dev.agents.pit.world/account
devagents agents search "security audit"
devagents agents load kolega-skills:review
devagents build "a markdown note taker" --wait
devagents code owner/repo "add a /health endpoint" --github-token $GITHUB_TOKEN --wait
devagents secure owner/repo --github-token $GITHUB_TOKEN --wait
devagents runs
devagents mcp                            # stdio MCP server for Claude Code, Cursor, moshcode
```

`devagents publisher` is for c0mpute node operators: it publishes queued Build results to c0mpute hosting with `c0mpute hosting publish`.

Zero dependencies. MIT.
