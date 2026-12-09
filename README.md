# CodeSync

**A shared coding room with live collaboration and isolated code execution.**

CodeSync is a full-stack project for working through code together. Each room has a shared editor, collaborator presence, language selection, and a run panel. The editor uses Yjs updates so concurrent edits merge; the API relays room events through Redis when it is available. Local execution is delegated to short-lived Docker containers with resource limits.

> CodeSync is a portfolio project and local development build. The runner is intentionally bound to localhost in Docker Compose. Do not expose it to the public internet without adding a dedicated, hardened execution service, abuse controls, and operational monitoring.

## What is implemented

- Create a room and share its invite URL.
- Edit the same document concurrently with Yjs and CodeMirror.
- See active collaborators and live cursor selections.
- Run Python, JavaScript, C++, Java, and Go snippets in disposable, network-disabled Docker containers.
- Use Redis pub/sub to relay edits and presence across API instances; a local in-memory relay is available for development.
- Use signed room-scoped tokens for room access.

## Start locally

Requirements: Node.js, Python 3.11+, Docker, and Docker Compose.

```bash
cp .env.example .env
docker compose up --build
```

Open [http://localhost:4173](http://localhost:4173). The API listens on `http://localhost:8000` and is bound to loopback by default. Redis is used for cross-instance room events. The Docker daemon must be available to the API for snippet execution; the API container has Docker socket access, so keep this development stack on a machine you control and never publish that service as-is.

For frontend-only development, run the Vite dev server from `web/` and set `VITE_API_URL=http://localhost:8000`.

## Architecture

```text
CodeMirror + Yjs
       │ WebSocket room events
       ▼
FastAPI ── Redis pub/sub + room update log
       │ local execution request
       ▼
Docker sandbox (one disposable container per run)
```

The API treats document updates as opaque Yjs binary updates. It relays and stores bounded room history; clients merge updates with Yjs. Room tokens are signed with `JWT_SECRET`, expire, and are scoped to a single room. Execution accepts a small language allowlist and enforces source size, output size, time, memory, CPU, process, filesystem, and network limits.

## Project structure

```text
api/       FastAPI room API, relay, token handling, Docker runner
web/       React, TypeScript, CodeMirror, Yjs client
```

## Configuration

Copy `.env.example` to `.env` and set a unique `JWT_SECRET` before running. Redis can be disabled for a single-process local session. The language container images are pulled by Docker on the first run.

## Current limits

- The room relay is designed for a portfolio/demo workload; room update history is capped and expires.
- There is no durable account system or long-term project storage.
- Container isolation is a useful local safeguard, not a complete multi-tenant security boundary. A public hosted runner needs a separately isolated worker pool and stronger abuse controls.
- No benchmark or test coverage claims are made in this repository.

## License

MIT
