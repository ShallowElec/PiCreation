---
status: proposed
date: 2026-11-22
---

# ADR-0006: A built-in main agent; external agents connect as clients

## Context and problem statement

MossStudio's latest version connects external agents (Codex, Claude Code) through ACP and MCP. In practice the team found that an external agent's system prompt cannot be controlled or must be adapted per agent, that it loses focus on long tasks, and that it sometimes generated through the backend instead of the canvas. The team agreed to build its own main agent, modelled on the logic of pi (a minimal, extensible agent harness), and to treat external agents as subordinate. The question: what is the built-in agent, what does it know, and where do external agents fit?

## Decision drivers

- The agent's prompt, tools and skills are ours, versioned with the app.
- The agent acts only through the command registry ([ADR-0005](0005-one-command-layer.md)).
- Skills scale with the number of plugins without filling the context window.
- Knowledge that outlives a conversation (prompt libraries, style notes, character sheets, project memory) is stored as data the person can see and edit.
- Any LLM the person chooses: OpenAI-compatible, Anthropic, or a local server.

## Considered options

1. External agents as the main agent over ACP (the MossStudio approach).
2. A built-in main agent; external agents connect as MCP clients of the command registry, opt-in.
3. Both as equals.

## Decision outcome

Chosen option: 2.

1. **Loop.** A small agent loop in `packages/agent`, running in the agent host process: a short system prompt, tools generated from the command registry, and skills. We reimplement the ideas of pi; we do not copy its code.
2. **Tools.** Read commands (canvas summary, selection, node details, effective capabilities, look at an image downscaled) and write commands (create, connect, set parameters, run). The tool set for a turn is filtered by context: what is selected and which plugins are active.
3. **Skills.** Markdown files contributed by plugins and node types ("how to prompt MOSS", "how to lay out regions for Noob2") and by the person. The system prompt lists each skill's name and one-line description; the agent loads the full text with `skill.read` when it needs it.
4. **Knowledge base.** Global and per-project memory, prompt libraries (法典) and reference sets are files under the data root and the project, browsable in a panel, readable and writable by the agent through commands.
5. **Behaviour.** For multi-step or costly work the agent shows a plan and the estimated cost before running ([ADR-0005](0005-one-command-layer.md) policy). Every turn is one undo group. Results appear on the canvas as they arrive.
6. **Providers.** Language model connections are configured in settings; keys are stored encrypted. The agent needs a model with tool calling; looking at images needs vision.
7. **External agents.** An MCP server over the same command registry lets Claude Code, Codex or any MCP client drive PiCreation. It is off by default, listens on loopback only, and its actor is `external:<client>` with the stricter policy. Delegating side tasks from our agent to an external agent (ACP subagents) is a later decision.
8. **Panel.** The agent is one dock panel among others, not a fixed sidebar.

### Consequences

- Good: one prompt and tool set we can test and improve; behaviour does not depend on which external agent a person installed.
- Good: external agents get the same parity and visibility rules, with nothing to adapt per agent.
- Bad: we own an agent loop and its quality; it needs its own evaluation set (scripted canvas tasks with expected end states).
- Bad: people who prefer their own agent use it over MCP with fewer integration niceties than the built-in one.

### Open questions

- The evaluation harness for the agent: tasks, expected document states, run in CI against the fake backend.
- Memory format and limits: what is remembered automatically and what only on request.

## More information

- pi: <https://github.com/badlogic/pi-mono>, the harness whose design we follow.
- MossStudio ADR-0016 for the opt-in, loopback, approval and audit rules this keeps for external clients.
- MCP: <https://modelcontextprotocol.io/specification>. ACP: <https://agentclientprotocol.com>.
