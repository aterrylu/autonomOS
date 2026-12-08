# T3 Code (pingdotgg/t3code): source-level study

> **Date:** 2026-12-08
> **Studied at:** commit `60e30d52` of <https://github.com/pingdotgg/t3code> (v0.1.15 line)
> **Researcher:** T3Code-Research (agent), for Terry
> **Status:** Research only. Nothing here is implemented. The adopt list is a proposal.

## How this was done, and how far to trust it

- The repo was cloned read-only into a scratch directory and read at the commit above. Every claim about t3code cites `path:line` **in their repo at that commit**.
- It was also run locally: server and web client only, loopback ports 14873/5733, a throwaway home directory, a clean environment, and a `PATH` with no `claude`, `codex` or `gemini` binary. No login of any kind. The UI confirmed the isolation (every agent showed "Not set up"). Content in the screenshots comes from their own `Replay (dev)` provider, which plays recorded transcripts with no model call (`apps/server/scripts/dev-replay-agent.ts:3-8`).
- The desktop (Electron) and mobile apps were **not** run. Claims about them come from source and their docs.
- Claims are marked by how they were checked:
  - **[code]** read in source by me or by a delegated reader, with the line cited.
  - **[ran]** observed in the running app.
  - **[doc]** stated in their own docs and not traced through code.
- Not verified at all: the hosted relay's real deployment, runtime behaviour of their updater, and anything about how vendors treat subscription logins used through an SDK.

## Summary

T3 Code is not "autonomOS without the terminal". It is a different architecture aimed at the same job, and it is further along than the buzz-versus-substance worry suggested.

1. **It drives the real vendor CLIs headlessly, through each vendor's structured protocol.** Claude through the Claude Agent SDK (which spawns the user's own `claude` binary), Codex through `codex app-server` JSON-RPC on stdio, and eight more through ACP, vendor SDKs or an RPC mode. No agent loop is reimplemented and no agent TUI runs in a PTY.
2. **It does have agents starting and messaging agents.** Every agent session gets a first-party MCP server with `delegate_task`, `t3_thread_send`, `schedule_task` and the rest of a 100-tool surface across 18 toolkits. The shape is a parent-to-child task tree keyed by thread id, where ours is a named fleet with an org chart.
3. **The UI is the strongest part.** A triage-inbox sidebar, structured approval and question cards, a real diff and review panel, a `when`-clause keybinding system, and unusually disciplined UI engineering.
4. **The architecture is heavier and more capable than ours:** an event-sourced SQLite store, one typed RPC WebSocket serving desktop, web and native mobile, scoped sessions, and an optional vendor-hosted relay. It costs them roughly ten times our server code.

The honest answer to "what is the CLI's moat if a GUI can drive it headlessly" is in [section 1](#the-moat-question). Short version: the terminal is not a moat for the vendor and not much of one for us. What we have that they do not is fidelity, coverage of any CLI, and a fleet model. What they have that we do not is everything that needs structure: approvals from a phone, review, and typed events.

## Project facts

| | |
|---|---|
| License | MIT, © 2026 T3 Tools Inc. (`LICENSE:1-3`). A separate `TRADEMARK.md` governs the name; forks must rebrand (`README.md:38`). |
| Age | First commit 2026-02-07. Ten months old. |
| Commits | 17,345 total; 7,621 in the last 30 days; 1,774 in the last 7. |
| Authors | 1,512 distinct commit authors; 795 in the last 30 days. Top author has 6,491 commits. |
| GitHub | 92.8k stars, 15.9k forks. 1,653 open issues (10,673 closed). 2,957 open PRs (16,979 merged). |
| Releases | 1,158 tags. Stable plus several nightlies per day. Still `v0.1.x`. |
| Size | ~387k non-test lines in `apps/server/src` alone; 28,971 TS/TSX files repo-wide. For scale, autonomOS's server is ~41k non-test lines and the dashboard ~34k. |
| Positioning | "The open-source control plane for coding agents" (`README.md:9`). They do not resell tokens (`README.md:32`). |

Assessment: this is a funded team shipping at a pace a solo project cannot match, with real engineering discipline (see [tooling](#engineering-tooling)). It is also pre-1.0, with a persistence layer already rewritten once in place (`orchestration-v2`, `statev2.sqlite`), 47 dependency patches including one on its core framework, and an open-PR queue of nearly three thousand. Mature in practice, unsettled in structure.

---

## 1. Multi-agent support: how, really

### Mechanism per provider

The registry is ten drivers (`apps/server/src/provider/builtInDrivers.ts:31-42`) **[code]**.

| Provider | Mechanism | Real vendor binary? | Evidence |
|---|---|---|---|
| **Claude** | `@anthropic-ai/claude-agent-sdk` `^0.3.321`, streaming `query()`. Not `claude -p`. | Yes. The user's installed `claude` is passed as `pathToClaudeCodeExecutable`. | `apps/server/package.json:37`; `apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts:278,1454-1456,1920` |
| **Codex** | `codex app-server` JSON-RPC over **stdio**. | Yes. Args are `["app-server", "-c", "thread_unload_delay_secs=0", …]`. | `apps/server/src/provider/codexLaunchArgs.ts:19-28`; `packages/effect-codex-app-server/src/protocol.ts:454,520` |
| **OpenCode** | Spawns `opencode serve`, talks HTTP through `@opencode-ai/sdk`. | Yes | `packages/provider-opencode/src/server/OpenCodeRuntime.ts:595,633,661` |
| **Kiro** | ACP over stdio (`kiro-cli acp …`). | Yes | `packages/provider-kiro/src/server/acpSupport.ts:23,83-84` |
| **fx** | ACP over stdio (`fx acp`). | Yes | `packages/provider-fx/src/server/acpSupport.ts:363-364` |
| **Pi** | `pi --mode rpc`. | Yes | `packages/provider-pi/src/server/adapter.ts:560` |
| **Muse Code** | `@muse-code/sdk` against the user's binary. | Yes | `packages/provider-muse/src/server/sdk.ts:7,171-175` |
| **Antigravity** (Google) | ACP against the `agy` binary. | Yes (session argv not traced) | `apps/server/src/provider/acp/AntigravityAcpSupport.ts` |
| **Grok Build** (driver id `cursor`) | `@cursor/sdk` 1.5.5 in-process, with a repo patch. | SDK, not a CLI | `packages/provider-cursor/src/server/driver.ts:69`; `patches/@cursor__sdk@1.5.5.patch` |
| **ACP registry** | Fetches a public registry at runtime and installs agents as binary, `npx` or `uvx`. Also accepts any local ACP command. | Depends on the agent | `packages/provider-acp-registry/src/server/AcpRegistrySupport.ts:53,100-107` |

Two things worth noticing:

- **There is no Gemini CLI driver.** The only "gemini" hits are Antigravity model names. Gemini CLI might be reachable through the ACP registry, but the registry list is fetched at runtime and not vendored, so this is unconfirmed. autonomOS runs Gemini CLI natively today.
- **The adapters are enormous.** The Claude adapter is 17,153 lines and the Codex adapter 10,302. That is the price of translating a vendor protocol into one normalized event schema (`packages/provider-core/src/server/ProviderAdapter.ts:101-253`).

### What survives from Claude Code

Because the SDK spawns the real binary, far more survives than "headless" suggests:

| Claude Code feature | In a T3 Code thread | Evidence |
|---|---|---|
| Subscription login | Reused. "T3 Code never reads, stores, or sends Claude's credentials" | `apps/server/src/provider/ClaudeAuth.ts:24-28` |
| `CLAUDE.md`, user and project settings, user hooks | **Loaded.** t3code does not set `settingSources` on the main query, and the SDK they pin documents "When omitted, all sources are loaded (matches CLI defaults)". | `ClaudeAdapterV2.ts` (absent on the session query; present only on probes at `:4252,:6593`); SDK `sdk.d.ts:2357-2367` at 0.3.321 |
| MCP servers | The user's servers plus an injected `t3-code` server | `ClaudeAdapterV2.ts:3044-3056` |
| Permission modes | Mapped to `plan`, `dontAsk`, `acceptEdits`, `bypassPermissions`, `default`, `auto` | `ClaudeAdapterV2.ts:3995-4016` |
| Permission prompts | Surfaced through the SDK's `canUseTool` callback, in every mode | `ClaudeAdapterV2.ts:1686-1687,14109-14375` |
| Resume and fork | SDK `resume`, `resumeSessionAt`, `forkSession` | `ClaudeAdapterV2.ts:2758-2760,2833,17011-17012` |
| Subagents | Lifecycle shown, read-only. Cannot wait on or close them. | `ClaudeAdapterV2.ts:760-775` |
| Plugins | `--plugin-dir` becomes SDK `plugins` | `ClaudeAdapterV2.ts:2894-2896` |
| Thinking, effort, live model switch | Yes | `ClaudeAdapterV2.ts:2184,2216,2827-2842` |
| Usage limits | From the SDK's `get_usage` control response | `apps/server/src/provider/claudeUsageLimits.ts:186-217` |

### What a headless driver loses

Verified in their code:

- **Everything that exists only as terminal UI must be rebuilt per provider.** Skills are dispatched by rewriting the message to begin with `/name`, limited to one skill per message (`apps/server/src/provider/Drivers/ClaudeSkillDispatch.ts:4-8`). `/compact` is sent as a synthetic turn (`ClaudeAdapterV2.ts:16513-16517`).
- **The Claude adapter declares its own gaps:** `streamsToolOutput: false`, `canReadThreadSnapshot: false`, `supportsRuntimeModeSwitchInSession: false`, `approvalCallbacksAreLiveOnly: true`, `pendingRequestsSurviveRestart: false` (`ClaudeAdapterV2.ts:705-775`). A pending approval does not survive a server restart.
- **The session is not a stock Claude Code session.** t3code appends a system prompt block, injects an MCP server with pre-approved tools, and adds its own `SubagentStart` and `Stop` hooks (`ClaudeAdapterV2.ts:2864-2893,3040-3056`). autonomOS does the same kind of thing (`--append-system-prompt`, `--mcp-config`, `--settings` hooks), so this is a wash.
- **No TUI means no vendor-native interactive flows:** `/login`, the plugin manager, statusline, any dialog the vendor adds next week. Each must be noticed and rebuilt.
- **Codex "managed" mode holds credentials.** In one optional setup mode t3code runs its own ChatGPT OAuth and "holds and refreshes refresh tokens itself" (`apps/server/src/provider/CodexChatGptAuth.ts:868-916`). autonomOS has a standing rule never to refresh a vendor token. The default mode leaves `auth.json` to the CLI (`apps/server/src/provider/CodexCliAuth.ts:34-36`).
- **ACP agents get a reduced client:** no file-read capability and non-PTY terminals (`packages/provider-acp/src/server/AcpSessionRuntime.ts:1906`, `clientTerminals.ts:157-159`).

There **is** an embedded terminal, but it is a user shell beside the chat (node-pty on the server, a libghostty WASM renderer in the browser), not where agents run (`apps/server/src/terminal/Manager.ts:691-695`; `apps/web/src/terminal/ghostty/README.md:3-10`).

### The moat question

> What is the CLI coding agent's moat if a GUI can drive it headlessly?

**For the vendor: the terminal UI is not the moat.** Claude Code's value is the harness (tool loop, context management, permissions, hooks, MCP, skills), the model, and the subscription pricing. All three reach t3code intact through the SDK, because the SDK runs the same binary. Codex is the same story through `app-server`, which OpenAI built precisely so that front ends other than the TUI could exist. The vendors have chosen to expose their harness as a protocol. A GUI on top is the intended use.

**For autonomOS: "it runs the real terminal" is a thinner differentiator than it feels.** It buys real things, and it costs real things.

Where the terminal is genuinely better:

1. **Zero-lag parity.** A new slash command, dialog or mode works the day the vendor ships it. t3code has to notice it, model it in a 17k-line adapter, and build UI.
2. **Exact vendor behaviour.** No translation layer means no divergence. Their skill-by-text-rewrite and synthetic `/compact` are approximations of things that just work in a TUI.
3. **Any CLI, including ones with no protocol.** We run Gemini CLI natively. They have no Gemini driver.
4. **Vendor-native resume.** After a restart we reattach with the CLI's own `--resume`. They inject a synthetic prompt: "Continue where you left off. Your last turn was cut short, so a command or other action it started may have finished or may still be running…" (`apps/server/src/orchestration-v2/RestartContinuation.ts:39-40`), capped at 3 tries in 5 minutes.
5. **Trust and transparency.** The operator sees exactly what the agent sees. Nothing is summarized, folded or hidden by a renderer.
6. **Small surface.** Our whole server is about a tenth of theirs.

Where the terminal is worse, and a structured client wins:

1. **Approvals and questions as data.** They render a card with Approve and Decline on the exact command, mark the thread "Approval" in the sidebar, and can do it from a phone. We needle-match terminal output and derive status from hooks.
2. **Prompt delivery.** Our `promptDelivery.ts`, settle-gated windows and paste fallback exist because a PTY is a lossy way to hand a prompt to a program. Their `turn/start` either is accepted or is not.
3. **Review.** Per-turn diffs, checkpoints, inline comments back to the agent. A terminal has no place for this.
4. **Multi-client and mobile.** A typed event stream renders on a phone. A terminal on a phone is a last resort.
5. **Reconnect cost.** They resume from a sequence cursor. We replay up to 1 MB of scrollback and carry a long list of invariants to keep that correct (ADR-072, ADR-113, ADR-135, ADR-161, ADR-162).
6. **Search, history and accessibility.** Structured messages can be searched, announced and virtualized.
7. **Cross-provider moves.** Switching model mid-thread with a budgeted history handoff is natural for them (`docs/user/portable-handoffs.md:3`) **[doc]**.

**The risk on their side** is protocol churn across ten vendors and dependence on vendors continuing to allow headless use of subscription logins. I could not verify any vendor's policy on that, so treat it as an open risk and not a prediction. **The risk on our side** is TUI churn, which our own CLAUDE.md documents at length (auto-trust needles, flagless-manual running as auto, alternate-screen scroll bugs).

**Conclusion.** The durable differentiator for autonomOS is not the terminal. It is the fleet model: named, persistent agents with a visible hierarchy that message each other as peers, on any CLI, with the real TUI as ground truth. The practical lesson from t3code is that we should stop treating the PTY as our only channel. We already hold two structured streams (Claude Code hooks, including `PermissionRequest`; the Codex app-server connection we use for inbound). A structured "attention" layer drawn from those, sitting beside the real terminal, gets most of t3code's approval and triage UX without giving up fidelity. That is adopt candidate 1.

---

## 2. Inter-agent communication and agents spawning agents

**Verdict: yes, it exists, and it is extensive.** The premise that t3code is one human talking to many independent threads is wrong at this commit.

### What agents can do

Every agent session is given an MCP server named `t3-code`, at `http://<host>:<port>/mcp`, with a random 32-byte bearer token scoped to that thread (`apps/server/src/mcp/McpSessionRegistry.ts:113-160`) **[code]**. Instructions for using it are injected into every session (`packages/provider-core/src/server/orchestrationInstructions.ts:5-26`).

| Capability | Tool | Evidence |
|---|---|---|
| Spawn a child agent, optionally another provider, another machine, or its own worktree | `delegate_task`: "Start one child agent with only `task`. No parent history." | `apps/server/src/mcp/toolkits/orchestrator/tools.ts:92-94` |
| Message any thread | `t3_thread_send`: "Send a message to any thread. The target cannot run with broader modes than yours." Modes `auto`, `queue`, `steer`, `restart`. | `tools.ts:290-292` |
| Read, wait on, interrupt, update any thread | `t3_thread_read`, `t3_thread_wait`, `t3_thread_interrupt`, `t3_thread_update` | `tools.ts:385-407` |
| Create top-level threads | `create_threads`, `t3_thread_launch` (only when the user asks) | `tools.ts:232`; `orchestrationInstructions.ts:19` |
| Schedule work | `schedule_task`: interval, fixed time, once, or webhook | `tools.ts:176-178`; `packages/contracts/src/scheduledTask.ts:30,35,68,172` |
| Be woken by PR events | `watch_pull_request`: failed checks, passed checks, new reviews, conflicts, merge | `apps/server/src/mcp/toolkits/pullRequests/tools.ts:423-425` |
| Open and merge PRs, read CI logs, file issues | `pull_request_create`, `pull_request_merge`, `ci_logs`, `create_issue` | `pullRequests/tools.ts:706,813,868`; `issues/tools.ts:284-333` |
| Ask the human for a secret without putting it in chat | `request_secret` | `tools.ts:385-407` |

Child-to-parent traffic is handled by the server, not by the child choosing to send:

- **Completion wake.** When a delegated child finishes, up to 16,000 bytes of its result are inlined into a message to the parent (`apps/server/src/orchestration-v2/Orchestrator.ts:1060-1084`).
- **Question escalation.** A child blocked on a question produces "Delegated task … is blocked on a question…" in the parent, which answers through `t3_pending_request` (`apps/server/src/orchestration-v2/DelegatedTaskQuestionReactor.ts:41-59`).

A child can never run with a broader permission mode than its parent (`apps/server/src/mcp/delegatedTaskModes.ts:35,48-55`). That is the same idea as our ADR-169 ceiling, anchored to the parent where ours is anchored to the operator's default.

There are also two outside doors: a host CLI (`t3 thread start|send|show|list`, `apps/server/src/cli/thread.ts:966-1200`) and the same `/mcp` endpoint for external clients over OAuth with read-only through full-access tiers (`packages/contracts/src/auth.ts:270-291`).

### What it is not

- **No names.** Threads are addressed by id. A search for `agent://`, `create_agent`, `kill_agent` and `org chart` across server, web, contracts and docs returned nothing.
- **No standing hierarchy.** There is no `set_manager`, no persistent roles, no chart. The tree is whatever `delegate_task` calls happened.
- **Peer mesh is possible but discouraged.** A thread can `t3_thread_send` to any id it knows, but children are told "do the work yourself. Start no subagents unless your task says to" (`orchestrationInstructions.ts:18`), and review round-trips are told to be new `delegate_task` calls, never a send.
- **No cron syntax.** Schedules are interval, fixed time with weekdays, once, or webhook.
- **Thread groups (the latest commit) are sidebar labels only**, Labs-gated, with no messaging meaning (`apps/server/src/orchestration-v2/threadGroups.ts:22-35`; `docs/user/thread-sidebar.md:55`).

### Compared with autonomOS

| | T3 Code | autonomOS |
|---|---|---|
| Addressing | Thread id | `agent://name` |
| Topology | Parent → child task tree | Named fleet; any agent can message any agent |
| Hierarchy | Implicit, from delegation | Explicit `managerId`, `set_manager`, live org chart with message flow |
| Spawn | `delegate_task` (child), `create_threads` (top-level) | `create_agent`, templates, env presets |
| Child → parent | **Automatic** completion wake and question escalation | The report has to choose to `send` |
| Delivery semantics | `started / queued / steered / restarted` returned to the caller | Truthful accept ack per provider (ADR-064) |
| Schedules | Interval, fixed time, once, **webhook**; can start a thread | Cron and one-time; delivers to a running agent only |
| Event triggers | PR watch, issue and PR polling, webhooks | None yet (on our roadmap under "Next") |
| Privilege ceiling | Child ≤ parent's mode | Agent-initiated spawn ≤ operator's default (ADR-169) |
| Visibility of the other agent | Read its structured timeline | Watch its real terminal |

**Where they are ahead:** server-mediated child-to-parent wakes, and event-driven triggers. Both are things we have discussed and not built.

**Where we are ahead:** identity and structure. Persistent named agents, an explicit and editable hierarchy, peer messaging as the default, and an org chart that shows messages moving. Their model is "one agent fans out helpers". Ours is "a team".

---

## 3. UI/UX and tooling worth learning from

Stack **[code]**: React 19.3 with the React Compiler mandatory, TanStack Router, Effect atoms plus zustand, Tailwind 4.3, Base UI under shadcn-style wrappers, lucide icons, `@legendapp/list` for virtualization, `@pierre/diffs` for diffs, Tiptap for the composer, and no animation library (CSS keyframes only). Fonts are the system stack first (`apps/web/src/index.css:185-190`). Our dashboard shares React 19, Tailwind 4 and zustand, so most patterns below port without a stack change.

### Thread list as a triage inbox

![A finished thread with the sidebar, timeline and details card](t3code/03-thread.webp)

- Sections are pinned, active, working, snoozed and settled, not a project tree (`packages/client-runtime/src/state/threadList.ts:31,133-144`). **[ran]** A thread that needed me sat at the top with an "Approval" or "Input" badge, and dropped into a collapsed "Working" section the moment it no longer did.
- Status has one strict priority order, reused for the window title: Pending Approval, Awaiting Input, …, Working, Failed, Plan Ready, Completed (`apps/web/src/components/Sidebar.logic.ts:1210-1327,1066-1085`).
- **Shift guard.** A row that the list just moved under the pointer ignores clicks for 500 ms, unless the move followed the user's own input (`apps/web/src/components/Sidebar.shiftGuard.ts:1-12`). This is the right fix for mis-clicks on a live-reordering list.
- Settle, snooze and archive are three different exits. Threads auto-settle when their PR merges (`packages/contracts/src/settings.ts:107-115`).

*For autonomOS:* our sidebar sorts by recency and shows status labels, so the shift guard is directly relevant (`packages/dashboard/src/components/Sidebar.tsx`). A "Needs you" section above everything else is the single most valuable idea in this document.

### Approvals and questions

![An approval card inline in the timeline, with the sidebar row marked Approval](t3code/07-approval.webp)

![A structured question docked above the composer with numbered choices](t3code/08-question.webp)

- Approve and Decline sit on the exact tool call. "Always allow this session" is in the overflow menu (`apps/web/src/components/chat/ComposerPendingApprovalActions.tsx:27-125`).
- Typing a message while an approval is pending declines it and redirects the agent. **[ran]** The composer placeholder changes to say so.
- **Typing guard.** An approval or question that arrives while you are typing is held until 1.5 s of idle, so a stray keystroke cannot answer it (`apps/web/src/components/chat/composerTypingGuard.ts:1`).
- Questions show numbered options answerable with keys 1 to 9 (`apps/web/src/components/chat/ComposerPendingUserInputPanel.tsx:136-184`).
- Gap on their side: no keyboard shortcut to approve or decline was found.

*For autonomOS:* see adopt candidate 1.

### Work log, model picker, permissions

![One frame showing the collapsed work log, the model picker and the four-step permission control](t3code/06-permissions.webp)

- Consecutive tool calls merge into one collapsible group; after a turn, everything but the final answer folds into "Worked for 6.6s" (`apps/web/src/components/chat/MessagesTimeline.logic.ts:1307-1360,2262-2395`).
- Streaming markdown is split into blocks memoized by index, so only the last block re-renders (`apps/web/src/components/chat/markdownStreamBlocks.ts:24-28`).
- Elapsed timers are written straight to the DOM on one shared tick, with no React render (`apps/web/src/lib/tickTextContent.ts:3-18`). We already do the equivalent for sidebar ages.
- Permissions are one four-step control: Supervised, Auto-accept edits, Auto, Full access (`apps/web/src/components/chat/runtimeModeConfig.ts:20-47`). This is their own vocabulary mapped per provider. We deliberately moved the other way in ADR-115 (each CLI's own words), and I would not reverse that.

### Diff and review

![The diff panel open beside a thread, with scope and base pickers](t3code/14-diff.webp)

- Scopes: one tool call, branch against a pickable base, unstaged, one commit, one turn (`apps/web/src/diffPanelStore.ts:23-38`).
- **Inline comments become structured context.** A comment on a diff line becomes a composer chip that expands to a `<t3_context kind="review-comment">` block with file, range, comment and a clamped diff excerpt (`packages/shared/src/composerContextReferences.ts:409-470`).
- Checkpoints are hidden git refs under `refs/t3/orchestration-v2/checkpoints`, so per-turn revert never touches the user's branch (`apps/server/src/vcs/VcsDriver.ts:14`).
- Commit, push and open-PR are one stacked action with a generated message (`packages/contracts/src/git.ts:20-26`). In-app PR review exists for GitHub and GitLab; other forges are partial (`packages/source-control-definitions/src/registry.ts:14-49`).

*For autonomOS:* a read-only diff pane per agent, with "send this comment to the agent", is the piece that fits us. It would be a new dockview panel type under `packages/dashboard/src/layout/`, fed by a server route that runs `git diff` in the agent's directory, and it would deliver comments through the existing gateway. Checkpoints and PR review are a much larger commitment and not proposed.

### Keyboard

![The keybindings settings page with editable when-clauses](t3code/11-keybindings.webp)

- VS Code-style rules `{key, command, when}` with a small boolean expression language over context keys such as `terminalFocus`, `composerFocus` and `turnRunning` (`packages/contracts/src/keybindings.ts:150-214`). One key can mean different things by context: `mod+d` splits the terminal when it is focused and toggles the diff otherwise (`packages/shared/src/keybindings.ts:75,84`).
- User-editable in the UI and in `keybindings.json`; new defaults merge on startup (`docs/user/keybindings.md:50-59`).
- F6 cycles the major areas and each remembers its last focused control (`apps/web/src/lib/workspaceFocus.ts:15,101-102`).
- The command palette has command, file and content modes, and searches message text (`apps/web/src/components/CommandPalette.logic.ts:85`).

![The command palette](t3code/09-palette.webp)

*For autonomOS:* our registry (ADR-063) already centralizes chords and already asks "is the terminal focused". A `when` field on registry entries would be an incremental change in `packages/dashboard/src/shortcuts/registry.ts`. User rebinding is a larger feature and not urgent for a one-operator tool. Growing mod+K from an agent switcher into a command palette is cheap and useful.

### Theming and appearance

![Appearance settings with paired light and dark themes](t3code/12-appearance.webp)

![The same thread in dark mode](t3code/15-dark.webp)

- Each theme is a light and dark pair; contrast and "glass opacity" are sliders. VS Code themes can be imported, including syntax colours (`apps/web/src/vscodeThemeImport.ts:274`).
- Custom CSS targets stable `data-slot` attributes, not class names (`docs/user/appearance.md:38`).
- Animations pause unless on screen, in a visible tab, with motion allowed, through one shared IntersectionObserver (`apps/web/src/lib/visibleAnimation.ts:9-17`).

*For autonomOS:* low priority. The `data-slot` idea is the same as our `data-org-card` hooks.

### Narrow screens

![The web client at phone width](t3code/16-mobile-web.webp)

The web client is usable at 390 px, but the real mobile story is a separate native app (Expo 58, React Native 0.88) with approvals, diffs, a terminal, push notifications and iOS Live Activities (`apps/mobile/app.config.ts:132-203`) **[code, not run]**. Pairing is a QR code or a `host#token=` URL with the secret in the fragment (`apps/mobile/src/features/connection/pairing.ts:33-47`).

### Engineering tooling

This is where they are most impressive, and most of it is cheap to borrow.

- **Review feedback encoded as lint.** A custom plugin with 36 rules, such as `no-unreasoned-state-sync` (every `useEffect` must say why), `no-real-time-wait-in-tests`, `no-native-title-tooltip` (`oxlint-plugin-t3code/index.ts:3-38`).
- **A free replay provider for development and end-to-end tests.** Recorded protocol transcripts drive the real adapter, orchestration and UI (`apps/server/scripts/dev-replay-agent.ts:3-8`). There are 389 `*.e2e.ts` scenario files in `scripts/scenarios` **[code]**, which their docs say drive the real app (`docs/internals/15_testing.md:50`) **[doc]**. Our hero capture already uses the same idea (real TUIs on a mock backend).
- **`scenarios:prove`** passes only if a scenario fails on the base commit and passes on the head (`docs/internals/15_testing.md:61`) **[doc]**. This is our "mutation-proven RED" rule turned into a command.
- **Sleeps banned in tests by lint, retries set to zero** (`docs/internals/15_testing.md:18-26`) **[doc]**.
- **Wire-payload budgets gated in CI** (`docs/internals/16_performance-regressions.md:5-35`) **[doc]**.
- `AGENTS.md` asks every UI change to hit reverse states ("a one-way door is a bug") and include before and after images (`AGENTS.md:38-48,97,129`).

---

## 4. Hosting and architecture

### Theirs

```mermaid
flowchart LR
  subgraph Clients
    D[Electron desktop]
    W[Web client]
    M[Native mobile app]
  end
  subgraph Machine["One machine = one environment"]
    S["t3 server (Node, Effect)<br/>HTTP + one RPC WebSocket /ws"]
    DB[("SQLite statev2.sqlite<br/>events, projections,<br/>receipts, outbox, auth")]
    MCP["/mcp endpoint<br/>per-thread bearer"]
    PTY[node-pty user shells]
    subgraph Providers["Provider children (headless)"]
      CL["claude binary<br/>via Agent SDK"]
      CX["codex app-server<br/>JSON-RPC stdio"]
      AC["ACP / SDK agents"]
    end
    G[("git hidden refs<br/>checkpoints")]
  end
  R["T3 Connect relay<br/>Cloudflare Worker + Postgres + Clerk<br/>(control plane only)"]
  D -- "spawns as child" --> S
  W --> S
  M --> S
  S --- DB
  S --> CL & CX & AC
  CL & CX & AC -- "tools" --> MCP --> S
  S --- PTY
  S --- G
  S -. "tunnel, pairing, push" .-> R
  M -. "discover" .-> R
```

### Ours

```mermaid
flowchart LR
  B[Browser dashboard<br/>dockview + xterm.js]
  subgraph Box["One machine (launchd service)"]
    H["Hono server on :3100<br/>REST + /ws/agents + terminal sockets"]
    F[("JSON files<br/>agents, schedules,<br/>templates, presets")]
    GW["Gateway<br/>agent://name router"]
    subgraph Agents["Agents = real TUIs in PTYs"]
      CC["claude TUI<br/>+ channel-server MCP"]
      CO["codex TUI --remote<br/>+ app-server daemon"]
      GE["gemini TUI"]
    end
    SCH[Cron scheduler]
  end
  B -- "terminal bytes, status, keystroke acks" --> H
  H --- F
  H -- "node-pty" --> CC & CO & GE
  CC -- "hooks (curl)" --> H
  CC <-- "channel socket" --> GW
  CO <-- "turn/start JSON-RPC" --> GW
  SCH --> GW
  H --- GW
```

### Side by side

| | T3 Code | autonomOS |
|---|---|---|
| Shell | Electron 44 desktop, or standalone `t3` CLI serving a web client; native mobile app (`apps/desktop/package.json:26`) | Server plus browser |
| Server | Node, Effect 4.2 throughout (`pnpm-workspace.yaml:77`) | Hono + node-pty |
| Agent process | Headless child of the server, structured protocol | Real TUI in a PTY |
| Client protocol | One WebSocket, Effect RPC, 274 RPCs of which 34 stream (`packages/contracts/src/rpc.ts`) | REST, a status socket, one socket per terminal |
| Reconnect | Sequence cursor, delta or bounded snapshot (`packages/contracts/src/orchestrationV2.ts:4827-4829`) | Full scrollback replay with mode restoration |
| Persistence | Event-sourced SQLite, atomic events + projections + outbox (`apps/server/src/orchestration-v2/EventSink.ts:336-356`) | One JSON file per entity |
| Supervision | Desktop spawns the server; or launchd / systemd / Task Scheduler (`apps/server/src/cli/service.ts:186`) | launchd via `install.sh` |
| After a restart | Synthetic "Continue where you left off" prompt, max 3 | CLI's own `--resume` |
| Orphan cleanup | Linux only (`apps/server/src/process/providerProcesses.ts:47`) | macOS sidecar records and reaping (ADR-132) |
| Auth | One-time pairing token, 30-day scoped session, DPoP option, 5-minute WS tickets (`apps/server/src/auth/SessionStore.ts:492-493`) | Magic link, session cookie, bearer token |
| CSRF | Cross-port cookie guard (`apps/server/src/auth/EnvironmentAuth.ts:798-817,877`) | `sameOriginGuard` (ADR-122) |
| Remote | LAN, Tailscale serve, SSH forward that installs `t3` remotely, or their hosted relay | Our own remote work server and tunnel |
| TLS | None of its own; relies on Tailscale or cloudflared | Same |
| Telemetry | **On by default**, to `ingest.t3.codes`; opt out by env var (`apps/server/src/telemetry/AnalyticsService.ts:155-163`) | None found |
| Updates | electron-updater; server self-update with DB snapshot rollback; npm launcher that downloads a checksummed executable | In-app update, signed releases |
| Distribution | dmg, AppImage, deb, NSIS, brew, winget, scoop, AUR, nix, npm, App Store, Play | `install.sh`, macOS |
| Stated threat model | "A full-scope session equals a shell as the server's OS user" (`SECURITY.md:16-22`) | Same assumption, stated in ADR-055/138 |

### Should we re-architect?

**No wholesale change.** A move to headless drivers would discard our two real advantages (fidelity, any-CLI coverage) to chase a codebase ten times our size. Three targeted changes are worth considering, in order:

1. **Add a typed "attention" stream beside the PTY.** We already ingest Claude Code hooks (including `PermissionRequest`) and already hold a JSON-RPC connection to each Codex daemon. A small server-side model of "this agent is waiting on X" built from those, pushed over `/ws/agents`, gives structured approval and question surfaces without touching the terminal path. *Trade-off:* it is a second source of truth next to the screen, and it will be weaker for Gemini, which has hooks but no approval protocol we use. *Unknown:* whether a pending Claude Code permission prompt can be answered from outside the TUI. That needs a spike before promising "approve from the sidebar"; a card that jumps to the right pane is safe today.
2. **SQLite for history that should outlive the process.** Our message log is an in-memory ring and our analytics count "since the server started". Their store shows what durable, queryable history enables (search, activity timeline, which is on our "Now" list). *Trade-off:* a migration story we do not have today. Scope it to append-only history, and keep entity records as JSON.
3. **Scoped sessions**, if and when a second person or a phone client is real. Their split of read-only versus operate, with short-lived socket tickets, is a good model. *Trade-off:* not needed for a one-operator tool; park it.

Not worth copying: event sourcing for core state, the Effect framework, a hosted relay, Electron.

### What we do better

- **Fidelity and parity.** The real TUI, every vendor feature on day one.
- **Coverage.** Gemini CLI natively; any future CLI with no protocol.
- **Restart behaviour.** The vendor's own resume, not a synthetic "continue" prompt that warns the agent it may have half-run a command.
- **Fleet model.** Names, hierarchy, peer messaging, an org chart with live message flow and per-agent analytics.
- **Credential hygiene.** We never refresh a vendor token. Their managed Codex mode does.
- **No phone-home, no vendor cloud in the loop.**
- **macOS orphan reaping**, which they only have on Linux.
- **Size.** About 75k lines total against several hundred thousand, which one person can still hold in their head.

---

## 5. What to adopt, ranked

Effort: S is a day or two, M is about a week, L is multi-week. Nothing here is started.

| # | What | Why | Effort | Where it lands |
|---|---|---|---|---|
| 1 | **"Needs you" triage: structured approval and question surfaces** | The biggest UX gap. Today the operator finds a blocked agent by scanning labels. Give blocked agents their own top section, show *what* they are waiting on (command, question, options), and jump to the pane. Answering in place is a second phase pending a spike. Include their typing guard. | M (cards + section), L (answer in place) | Server: hook ingest and Codex status watch feed a new "pending request" field on `AgentActivityState`. Dashboard: `Sidebar.tsx`, `NotificationPanel.tsx`, a new card component. |
| 2 | **Server-mediated report → manager wakes** | Their best orchestration idea. When a report finishes a turn or blocks on input, tell its manager automatically, with a bounded excerpt. We already have `managerId`; today the report must remember to `send`. Make it opt-in per agent or template to avoid noise. | S–M | `packages/server/src/gateway/` plus hook ingest (`Stop`, `Notification`); a template flag; message recorded through `messageLog.ts`. |
| 3 | **Event triggers: PR watch and webhooks that deliver to an agent** | Already on our roadmap. Terry's own workflow runs a PR listener by hand after every PR. A `watch_pull_request`-style tool that wakes the agent on failed checks, reviews and merge would replace it. | M | `scheduler.ts` gains trigger types beside cron; tool schema in `mcp/tools.ts`; SchedulesPanel shows them. |
| 4 | **Per-agent diff pane with "send comment to agent"** | Review is the one activity that a terminal cannot host. Read-only diff of the agent's working tree against a chosen base, with line comments delivered as a structured message. | M–L | New dockview panel in `packages/dashboard/src/layout/`; a server route running `git diff` in the agent's cwd; delivery through the gateway. Check the licence of any diff library before choosing one. |
| 5 | **Sidebar shift guard** | A cheap fix for a real hazard on a list that reorders by recency: ignore a click on a row that moved under the pointer in the last 500 ms unless the user caused the move. | S | `packages/dashboard/src/components/Sidebar.tsx`, with a dom test. |
| 6 | Command palette on mod+K | Grow the agent switcher to include actions (new agent, restart, open schedules, toggle panels). | S–M | `packages/dashboard/src/shortcuts/`, the quick-switcher component. |
| 7 | `when` clauses on shortcut registry entries | Lets one chord differ by focus without ad-hoc checks. | S–M | `packages/dashboard/src/shortcuts/registry.ts`. |
| 8 | A "prove" command for regression guards | Run a test on the merge base and on the head; pass only if it goes red then green. Mechanizes a rule we already follow by hand. | S | `scripts/`, Makefile. |
| 9 | Durable history in SQLite | Message log and analytics that survive restarts; enables the activity timeline on our "Now" list. | M–L | `packages/server/src/gateway/messageLog.ts`, `agents/analytics.ts`. |
| 10 | A few review rules as lint | Pick the three or four mistakes that recur in review and encode them. | S each | Biome config or a small custom check in `make check`. |

**Top five: 1, 2, 3, 4, 5.**

### Deliberately not proposed

- **Going headless** or adding an Agent SDK runner as the main path. (The roadmap's "Agent runner … calls Claude Agent SDK `query()`" item deserves a fresh look in light of this document: t3code shows that path works, and shows what it costs.)
- **A unified permission vocabulary.** We removed ours on purpose (ADR-115).
- **Checkpoints, in-app PR review, multi-forge support.** Large, and outside a control plane's job.
- **Hosted relay, native mobile app, Electron.**
- **Managed provider credentials.**

---

## 6. Caveats

- t3code moves fast. Three releases shipped on the day of this study. Line numbers will drift; the commit hash above is the reference.
- Their orchestration handler (`apps/server/src/mcp/OrchestratorMcpService.ts`, 4,209 lines) was read at the level of tool definitions, schemas, injected instructions and reactors, not traced end to end.
- Several UI findings in section 3 rest on a reader's citations that I did not reopen line by line. The ones the adopt list depends on (shift guard, typing guard, approval cards, diff scopes, keybinding rules) were either seen running or spot-checked.
- Desktop, mobile, updater and relay behaviour were not exercised.
- I did not verify any vendor's terms for driving a subscription login through an SDK or app-server. The moat discussion flags this as a risk and nothing more.
- Whether a Claude Code permission prompt can be answered from outside the TUI is unknown and gates the second phase of candidate 1.

## Appendix: reproducing the isolated run

For anyone repeating this, in a scratch directory and never against a real home directory:

1. Clone, then install only the server, web and scripts workspaces with the pinned pnpm (12.26, installed locally; the repo's Node pin is 26.14 but 25.4 worked with engine warnings).
2. Start with a clean environment: an empty `HOME`, a `PATH` containing only `node`, the local `pnpm` and system directories (so no agent CLI is discoverable; on macOS a fake `HOME` alone does not hide the keychain), `T3CODE_TELEMETRY_ENABLED=false`, and `node scripts/dev-runner.ts dev --home-dir <scratch> --port <free port>`.
3. Open the pairing URL the runner prints. Choose "Start without an agent", then pick a `Replay (dev)` scenario in the model picker.
4. The UI shows the machine's hostname as the environment name, and the embedded terminal shows the shell prompt. Mask both before sharing any capture.
