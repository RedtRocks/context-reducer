# Context Reducer Extension

Reduces LLM context before each model call using BFS import-graph analysis.
Runs as a `BeforeModel` hook and exposes 11 MCP tools for on-demand code analysis.

## BeforeModel Hook (automatic)

Fires before every model API call. When the user's message contains file path references
(absolute or repo-relative), the hook:

1. Runs BFS traversal of the import graph from each referenced file
2. Ranks files by importance: graph depth × semantic similarity to the query
3. Injects full source for high-priority files, stubs for lower-priority ones
4. Notifies the model of any file-system changes since the last query

Fail-open: any error passes the original request through unchanged.

## MCP Tools (`context-reducer` server)

### Knowledge base (`specs/`)
- `list_subsystems` — list subsystem spec docs
- `get_files_for_subsystem(key)` — source files from a spec doc
- `search_context_documents(query)` — full-text search across specs
- `find_relevant_context(task)` — semantic retrieval of relevant spec docs
- `suggest_agent(task)` — match task to specialist agent via Trigger Table

### Code analysis
- `get_code_skeleton(file_path)` — signature-only stub for a source file
- `find_references(symbol)` — BFS to find all dependents of a symbol
- `search_symbol(name)` — locate where a symbol is exported
- `get_context_scope(files)` — BFS scope summary for a set of entry files
- `check_spec_drift(last_n_commits)` — cross-reference git changes vs spec docs

### Bootstrapping
- `bootstrap_specs` — auto-generate `.gemini/specs/` subsystem documents
