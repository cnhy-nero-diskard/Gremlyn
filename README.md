# Gremlyn

Gremlyn runs locally and turns GitHub review feedback into a commit on the
existing PR branch. To request a fix, reply to an inline review thread with
`!RESOLVE` at the start of a line from an account listed in `allowed_authors`.

Gremlyn polls for authorized replies, prepares a separate workspace by default,
and runs the repository's configured agent (Cline or OpenCode). It checks the
changes, runs any configured validation commands, and pushes only if the checks
pass. It reports the outcome in the same thread.

I built Gremlyn for the part of development that comes after review. I use
5.6 SOL HIGH in chat mode to review my PRs and keep planning, implementation,
and follow-up fixes on separate schedules.

[Install](#install) · [Configure](#configure-with-the-setup-cli) ·
[Start](#start-and-verify-connectivity) · [Troubleshoot](#troubleshooting)

## Screenshots

The dashboard shows polling health, available capacity, and the jobs running,
queued, or recently completed. Both screenshots use sample data.

![Gremlyn dashboard with one running job, one queued job, and one failed job](assets/screenshots/dashboard.png)

Open a job to compare agent activity with the execution log. Here, `npm test`
failed, so Gremlyn blocked publication. The **Retry** button starts another attempt.

![Job detail for PR 12 showing agent edits, failed validation, and the Retry button](assets/screenshots/job.png)

## Requirements

- Windows 10/11 with PowerShell (WSL is not required), or [macOS setup](docs/macos.md)
- Node.js 22 or newer and npm 10 or newer
- Git 2.x
- Cline CLI 3.0.74, [OpenCode](#opencode) 2.2.7, or both. Install and authenticate
  each agent declared in your configuration with its model provider.
  See [Keeping the agent CLI pins current](#keeping-the-agent-cli-pins-current).
- A dedicated GitHub account and token for Gremlyn

The GitHub token should have only the repository permissions needed to read pull
requests and review comments and post review replies. Git pushes use the host's
existing Git credential configuration. Do not use your personal API token if a
dedicated bot identity is available.

## Install

```powershell
git clone https://github.com/cnhy-nero-diskard/Gremlyn.git
Set-Location Gremlyn
npm ci
npm run build
npm test
```

## Configure with the setup CLI

The guided CLI is the recommended first-run path. It keeps token values in the
process environment, creates `gremlyn.yaml` from `config.example.yaml` only
when the file is absent, reports host prerequisites, and can register the first
checkout after the prerequisites pass:

```powershell
$env:GREMLYN_GITHUB_TOKEN = 'your-dedicated-bot-token'
$env:GREMLYN_CONSOLE_TOKEN = 'generate-a-long-random-local-token'

npm run setup -- --repo C:/code/your-repo --yes `
  --provider your-provider `
  --model your-provider/lune-5.6 `
  --allowed-model your-provider/lune-5.6 `
  --no-validation
```

Replace the provider and model placeholders with values supported by your agent.
The examples use `--no-validation` to skip repository validation commands.
Omit that flag to use the proposed checks or specify each check with
`--validation-command`.

Omit `--yes` in an interactive PowerShell session to review each proposal. In a
non-interactive shell, pass `--yes` to accept inferred owner/name, workspace,
agent, effort, and validation-command proposals, or provide the corresponding
explicit flags. `--probe` additionally runs the optional seeded Cline probe
before registration.

After the first repository is registered, add another checkout with the same
rules:

```powershell
npm run add-repo -- C:/code/another-repo --yes `
  --provider your-provider `
  --model your-provider/lune-5.6 `
  --allowed-model your-provider/lune-5.6 `
  --no-validation
```

`add-repo` derives owner/name only from a GitHub `origin`, proposes a safe
workspace sibling, and offers recognized `package.json` scripts as literal
validation argv. It verifies the checkout, origin, workspace boundaries,
duplicates, agent, and model before writing. The write preserves comments and
unrelated entries and is rejected atomically if the generated YAML does not
load through the normal configuration loader.

Run the shared checks against every configured entry without changing files:

```powershell
npm run verify:config -- --config .\gremlyn.yaml
```

`verify` is on demand and does not become an `npm start` preflight. Startup
behavior remains unchanged: `npm start -- .\gremlyn.yaml` performs the existing
configuration, identity, agent CLI, data-directory, and console checks only.

The three commands are aliases for the `setup`, `add-repo`, and `verify`
subcommands in `src/setup/cli.ts`. Common flags are `--config`, `--yes`, and
`--help`; registration flags are `--owner`, `--name`, `--workspace-root`,
`--agent`, `--provider`, `--model`, `--effort`, repeated `--allowed-model`,
repeated `--validation-command`, `--no-validation`, `--agent-instructions`,
`--enabled`, and `--disabled`. `setup` also accepts `--repo`, `--probe`, and
`--example`. Use `--enabled` and `--disabled` exclusively; use either
`--no-validation` or `--validation-command`, not both.

Every setup and verification message is passed through secret redaction. Token
values are never written to `gremlyn.yaml` or another file. If the console token
is absent, setup generates a value and prints a PowerShell export line for the
current process; copy it into the environment and rerun setup.

### Manual YAML alternative

The CLI is additive, not required. To configure by hand, copy the complete
example and set the environment variables yourself:

```powershell
Copy-Item .\config.example.yaml .\gremlyn.yaml
$env:GREMLYN_GITHUB_TOKEN = 'your-dedicated-bot-token'
$env:GREMLYN_CONSOLE_TOKEN = 'your-long-random-local-token'
```

Then edit `gremlyn.yaml`: set `github.orchestrator_login`,
`git.author_name`/`git.author_email`, `allowed_authors`, each repository's exact
`owner`, `name`, `source_path`, and separate `workspace_root`, the Cline
`credential_source`, provider-qualified `model`, `allowed_models`, and explicit
`validation_commands`. Keep the token values out of the file; `token_env` names
only the environment variables that hold them. Manual edits can be checked with
`npm run verify:config -- --config .\gremlyn.yaml`.

The configured GitHub token should have only the repository permissions needed to
read pull requests and review comments and post review replies. Git pushes use
the host's existing Git credential configuration. Do not use a personal API token
if a dedicated bot identity is available. Fork PRs are deliberately unsupported.

### Agent authentication and credential isolation

Cline stores provider credentials under its data directory (`secrets.json`).
Gremlyn isolates per-attempt agent state behind a fresh `--data-dir` so
concurrent attempts cannot corrupt each other's session state (`locks.db`,
`sessions/`). To keep isolation without losing authentication, Gremlyn seeds
each attempt's `--data-dir` from the configured `credential_source` before
launching the agent, copying only `secrets.json` with owner-only permissions
(`0o600`). The seeded copy lives no longer than the attempt: it is removed
with the attempt directory on success, failure, timeout, and cancellation, and
stale directories left by a killed process are removed on the next startup.
No credential value is passed on the argument vector or through the environment,
and the source directory is never modified.

Authenticate the agent once on the host:

```powershell
cline auth login
# or: cline auth --provider cline-pass etc, depending on provider
```

Verify the credential source exists and contains `secrets.json`:

```powershell
Get-ChildItem C:/Users/<you>/.cline/data\secrets.json
```

Re-verify the credential seed set when the pinned Cline version changes
(`EXPECTED_CLINE_VERSION` in `src/agent/cline.ts`):

```powershell
# Unseeded should be Unauthorized, seeded should be completed
npm run probe:agent -- --provider cline-pass --model z-ai/glm-5.3-flash --effort xhigh --seed-source C:/Users/<you>/.cline/data
# Expected: first run Unauthorized (~300 ms, exit 1), second run completed (exit 0, READY)
```

If the seed set ever becomes incomplete (e.g. a new Cline version moves
credentials), the seeded probe will return `Unauthorized` again; widen the
declared list in `src/agent/credentials.ts:CREDENTIAL_SEED_FILES` and re-run the
probe until the seeded run reaches `finishReason: "completed"`.

A clean setup can be brought to a first successful agent invocation by
following Install → Configure → Authenticate → `npm run probe:agent -- --seed-source ...`
above; `npm start -- .\gremlyn.yaml` will then refuse startup only on a bad
credential source and otherwise run jobs with per-attempt isolation.

The bot identity polls and replies through GitHub's API. Git transport remains
separate: the host's Git credentials authenticate the push, while the configured
author name and verified email determine which human profile receives commit
attribution.

### OpenCode

Gremlyn can also run [OpenCode](https://opencode.ai) (pinned to **2.2.7**),
registered alongside or instead of Cline. Each configured agent declares an
executor `kind` (`cline` or `opencode`), defaulting to the agent's own key —
`agents.opencode` resolves to the OpenCode executor with no extra field
needed. A repository selects its agent with the existing `agent:` setting; two
agents can run concurrently, each job using its own repository's agent.

Differences from the Cline path, all handled without any repository-level
change beyond `agent: opencode`:

- **Credential**: OpenCode 2 stores provider connections in its data database.
  Set `credential_source` to that installation's data root — `opencode debug
paths` reports it (typically `C:/Users/<you>/.local/share/opencode`).
- **Service**: OpenCode 2.2.7's `--standalone` mode returned an empty model
  catalog on the configured profile, while the default service exposed the
  selected models. Gremlyn uses the configured service and the attempt's
  working directory. OpenCode conversation and session data remain in that
  service's database rather than Gremlyn's per-attempt directory.
- **Provider**: OpenCode has no separate provider argument — it is folded into
  the model id as `<namespace>/<model>` (`opencode models` lists every id the
  installation can reach). A repository naming an OpenCode agent does not need
  a `provider` field at all. The console's repository settings offer three
  entries in the Provider picker, one per namespace `opencode auth login` can
  authenticate: **OpenCode Zen** (`opencode/<model>`, pay-as-you-go),
  **OpenCode Go** (`opencode-go/<model>`, the Go subscription), and **OpenAI**
  (`openai/<model>`, your own OpenAI account). They are genuinely separate
  providers, not billing modes of one: OpenCode keeps a distinct credential
  for each, and their model rosters only partly overlap — Go alone serves
  `longcat-2.5`, `glm-5.4`, `minimax-m4`, `step-5` and `qwen4-max`, while Zen
  alone serves the Anthropic Claude Opus, Sonnet and Fable tiers and most GPT tiers. OpenAI is the one namespace
  OpenCode does not host: OpenCode logs into OpenAI directly — its login menu
  offers "OpenAI (ChatGPT Plus/Pro or API key)" — and those models bill to
  whichever of the two you authenticated, which is also why the picker shows
  them without a subscription badge. Note this is _not_ the same route as
  Cline's **OpenAI Codex** provider, which is Cline's own
  ChatGPT-subscription OAuth driven by the Cline binary; neither executor can
  use the other's credential, so each is offered only to repositories running
  its own agent. All three use the configured OpenCode credential store, so
  selecting a Go or OpenAI model needs no configuration beyond having run
  `opencode auth login` for that plan. Picking "Custom provider"
  instead (shared with Cline) still works for any other `provider/model`
  OpenCode understands — an installation-specific one you authenticated
  yourself, say — and whatever is typed there is accepted and ignored by the
  executor either way. OpenCode 2 adds reasoning effort as a `#variant` suffix
  to the model id; Gremlyn appends the repository's configured effort when it
  invokes the CLI. The bundled picker roster is a separate snapshot last
  refreshed for OpenCode 2.2.7. Without a Zen login, `opencode models` lists
  only Zen's free models, so the Zen roster comes from OpenCode's model catalog
  (models.dev) filtered to the ids Zen's model endpoint serves; the Go and
  OpenAI rosters are pasted from `opencode models`. Custom provider entries
  remain available for model ids you know are enabled.
- **Provider/executor pairing**: A Cline repository configured with the
  `opencode` provider is refused per attempt, before its workspace is prepared.
  Cline's OpenCode provider runs tools inside a long-lived server whose working
  directory was fixed when the server started, so merely warning at startup
  would leave the attempt's workspace unprotected.
- **Retries**: OpenCode's CLI has no retry flag, so `agent_defaults.retries`
  is enforced by Gremlyn itself, re-running the whole invocation up to that
  many times on failure — see the comment in `config.example.yaml`. This
  counts whole invocations, not the consecutive-mistake allowance Cline's own
  `--retries` counts; the same number means a different thing for each agent.
- **Billing failures**: a provider that accepts the credential but refuses the
  request for lack of credit or a payment method is recorded as
  `agent-billing-failed`, distinct from `agent-auth-failed` — re-authenticating
  will not fix it; the account needs attention instead.

Verify an OpenCode installation the same way as Cline:

```powershell
npm run probe:agent -- --kind opencode --provider <id> --model opencode/<model> --seed-source C:/Users/<you>/.local/share/opencode
```

Use the model id you actually intend to run, including a Go one — the Zen and
Go namespaces authenticate independently, so a green Zen probe says nothing
about Go:

```powershell
npm run probe:agent -- --kind opencode --provider "" --model opencode-go/kimi-k3 --seed-source C:/Users/<you>/.local/share/opencode
```

#### Managed agent teams for OpenCode repositories

Gremlyn can also manage the agent team an OpenCode repository runs with, from
the browser console. A **profile** is one optional, per-repository document: a
single **primary agent** and an ordered list of named **subagents**. Each
definition has an agent id, a required purpose, optional private instructions,
an optional positive step limit, and explicit tool permissions; each subagent
also carries an enabled flag and an optional model override.

- **No profile is the default.** An OpenCode repository without a saved profile
  keeps its existing invocation — OpenCode's normal project and global
  configuration — and no agent team is synthesized. Saving a profile only changes
  later-created jobs, never work already queued or running.
- **The primary runs the repository's selected model.** The profile never names
  the primary's model, so changing the repository model picker changes the
  primary session model. A subagent with no **Model override** inherits that
  same model; an explicit override must be a validated `provider/model[#variant]`
  value (for example `opencode-go/kimi-k3#high`).
- **Children default to read-only.** The supported permissions are **edit
  workspace**, **run shell**, **browse web**, and **load skills**; an empty list
  grants no tools. External-directory access and nested child delegation are
  always denied for managed agents — they are not part of the supported
  vocabulary, a profile that names one is rejected, and the generated
  definitions carry explicit denies. Only enabled subagents are callable by the
  primary; disabled or unlisted agents are never invocable.
- **Agent ids** must be unique case-insensitively within a profile and are
  restricted to a safe single path segment: letters, digits, `.`, `_`, or `-`,
  starting and ending with a letter or digit (a leading dash could otherwise be
  misread as a CLI flag, and reserved Windows names are refused).
- **Step limits** are optional positive integers; a description (the purpose
  field) is required for the primary and every subagent.

##### Configuring agents in the dashboard

Each OpenCode repository card shows an **Agent workflow** summary without
requiring configuration details to be expanded. It names the source for new
jobs, whether the saved team is **Inactive**, **Active for new jobs**, or
unavailable, and the actual primary from the most recent recorded launch with
a link to that job. **No recorded launch** and **Not observed** are distinct;
OpenCode default is a resolution policy, not a prediction that `build` will run.
Configure/edit opens the repository-local editor over the authenticated profile
route (`/repos/<id>/opencode-profile`). A repository using another executor
(for example Cline) shows no OpenCode controls at all, even when a dormant
profile is stored.

In the editor you can change the primary; add, edit, enable, disable, or remove
subagents; and enter purposes, instructions, model overrides, step limits, and
permission checkboxes. Review shows the whole changed team — names, models,
and permissions — and the chosen operation before confirmation:

- **Save team** saves the definition without changing the selected source.
  Under default or native source, the saved team remains inactive. Updating an
  already-active team affects newly created managed jobs only.
- **Save and activate** saves the reviewed candidate and selects managed source
  atomically, checking both reviewed profile and selection revisions.
- **Activate this team** selects the reviewed saved revision without editing
  its definition. It does not submit or discard an existing unsaved draft; use
  Save and activate in the editor to activate that draft instead.

**Cancel** discards only the draft; **Keep editing** returns to the form. A new
starter template is not saved or active until an explicit operation succeeds.
Invalid names, missing purposes,
malformed model ids, non-positive step limits, and unsupported permissions are
reported beside the relevant control, and the save is refused as a whole,
leaving the previous profile and source unchanged. A successful save is atomic
(compare-and-set against the profile revision), records exactly one **Audit**
entry naming the primary, the subagent ids, and the new revision — never the
private instruction text — and updates the persisted dashboard summary.

If another session changes a reviewed baseline, the operation reports a scoped
conflict, keeps your draft and operation intent, and never overwrites newer
settings. Combined activation checks both baselines. Reload and deliberately
review again before retrying; live dashboard updates must not silently rebind
your draft. A runtime refresh failure after activation is a refresh problem,
not a rollback: reconcile the committed state rather than blindly resubmitting.

Enabled children read **Enabled in saved team** when inactive and **Available
to orchestrator** when active; disabled children read **Disabled**. Activation
makes definitions available, not proof that a child ran. The primary decides
when to delegate. A native primary can delegate through its own configuration
even while the Gremlyn-managed team is inactive.

Source changes and active-profile updates govern only jobs created afterward:
each job captures its source and, for managed source, its profile and exact
revision in the transaction that creates it. Queued/running jobs and retries
keep that capture across changes and restarts. Job detail distinguishes captured
workflow from the current attempt's actual primary near the title: **Not
started** before launch and **Not observed** when launched identity is unknown.
Earlier invocation identities remain in history. Default/native captures do
not snapshot external instruction files. Observed delegation is separate from
team availability; partial or unavailable observation is not evidence of zero
children. Expand the existing attempt/session trees for attributed child
execution and configuration or quiescence failures.

##### How a managed team runs and is cleaned up

For a job with a captured managed profile, Gremlyn writes pinned OpenCode V2 Markdown agent
definitions (`mode: primary` and `mode: subagent`) beneath an attempt-owned
directory inside the disposable PR worktree (`.opencode/agents/<namespace>/…`)
— never in your source checkout — and selects the generated primary with
`--agent <namespace>/<primary>`, still passing the repository's model through
`-m`. Before `run`, a preflight reads the effective agent inventory
(`opencode debug agents`) under the attempt's exact cwd and environment and
fails the attempt with a distinct configuration reason rather than ever falling
back to OpenCode's default `build` agent.

After agent work finishes — on success, failure, and cancellation alike — Gremlyn
first settles every foreground and background child session (waiting for them to
finish and interrupting them on timeout or cancel), then removes only the
generated files its attempt manifest owns, preserving any agent-edited bytes in
private evidence outside the worktree. Tracked OpenCode files must be
byte-identical to their pre-run state. Cleanup runs before validation and
publication, so generated configuration never reaches a published diff or a
later run. A child that cannot be proven stopped fails the attempt without
validation or publication and keeps specific diagnostic evidence in the job
detail.

On restart, Gremlyn removes stale generated files only for attempts whose owner
is known inactive and whose child tree is provably quiescent; anything uncertain
is quarantined — its manifest, files, and evidence are preserved and the
workspace is barred from reuse and publication until resolved.

#### Observing live delegation

The dashboard's delegation summary and job detail's expandable execution tree
report **observed** sessions, separately from configured/callable agents. Each
attempt and parent invocation has its own tree; two sessions running the same
agent remain distinct. Managed, native, and default OpenCode invocations use the
same strict parentage and workspace checks. Cline and unavailable telemetry show
limited observability, not an assertion that no delegation happened.

- **Running** requires fresh active-session evidence. A readable inactive session
  without a terminal outcome is **idle**, not finished. Conflicting, missing, or
  stale evidence becomes **unknown**, retaining its last-known evidence.
- **Invoked** means the session record was verified but no usable activity
  evidence has been observed; it does not assert that the agent is running.
- A cancellation request does not prove that a child was interrupted. Job failure,
  cancellation, or daemon restart never supplies a child's missing outcome.
- **Last observed** is a telemetry read time, not an agent heartbeat. Source times
  are shown only where supported; otherwise duration is labeled observed. No
  percentage-complete estimate is inferred.
- **No delegations observed yet** means no attributable child has been retained
  with available coverage. It does not prove that no child ever ran. Polling can
  miss short activity, and partial trees/history and telemetry gaps are disclosed.

Collection retains whitelisted identity, parentage, supported timestamps,
state/outcome, and coverage metadata in additive observation tables. It excludes
private prompts, instructions, arbitrary runtime metadata, session titles, and
tool input/output. New delegation activity blocks hide prompt-bearing arguments;
old activity snapshots remain readable. Observation history is separate from
the independent session-settlement evidence that gates validation and publication.

The verified pinned-runtime transport is polling-only; there is no supported
bounded event subscription through the installed CLI. Polls are coalesced, with
a one-second delay between rounds, five-second read timeouts and at most four
observation reads in flight process-wide. Nonterminal evidence becomes unknown
after two seconds without a usable observation. Polling may miss rapid changes;
source loss and reconciliation do not reconstruct unseen intermediate states.
Background-tool activity coverage is unverified, so absence from the active map
must not be read as proof that a background session stopped.

Observation is bounded to 256 nodes and eight child levels per invocation, with
at most 50 listing pages per parent edge. Retained state transitions are capped
at 128 per node and 2,048 per invocation; oldest transitions are trimmed with a
partial-history marker. Gap history is capped at 128 records per invocation,
retaining open gaps before older reconciled gaps. These display/history limits
do not replace the stricter fail-closed safety tree checks. Additive evidence remains in SQLite when output
artifacts are removed; it is not a complete transcript or continuous event history.

The normal tests use fixtures and skip the real-model acceptance harness. An
operator can explicitly opt in with `GREMLYN_LIVE_OPENCODE_MODEL` and run
`node --import tsx --test tests/opencode-managed-live.test.ts`. That harness uses
a long-lived delegated child, fixture GitHub, and a local bare Git remote; a
provider call may still cost money. See
[the pinned telemetry contract](docs/delegation-telemetry-contract.md) for verified
transport coverage and unsupported-field limitations.

For observation-only rollback, set `GREMLYN_DELEGATION_OBSERVATION=off` before
starting the daemon. This disables collection helpers without deleting additive
history or changing delegation permissions, cancellation, ownership recovery,
child-settlement, workspace reuse, validation, or publication gates. Retained
nonterminal evidence ages to unknown; missing telemetry does not mean stopped
sessions. Re-enable collection by removing the override and restarting.

## Start and verify connectivity

```powershell
npm start -- .\gremlyn.yaml
```

Startup validates the configuration, the GitHub bot identity, every configured agent's CLI version, data-directory exclusivity, and console bind. A successful start logs `orchestrator started` and begins polling.

Open `http://127.0.0.1:4780/auth`, enter `GREMLYN_CONSOLE_TOKEN`, and sign in. The dashboard shows a health strip with the latest poll, freshness/staleness, queue depth, and active-versus-configured concurrency, followed by repository cards (agent, model, effort, timeout, validation commands, and an enable/disable control; an OpenCode repository also carries a visible **Agent workflow** summary with team configuration, activation, and source-switch actions) and running, queued, and recent job lanes. Leave timeout blank for no limit, or enter seconds for that repository; the setting is live and persisted in SQLite. Each job has a structured detail page with captured workflow and actual primary identity near the title, a timeline, attempt diagnostics, validation output, status-specific actions, pull-request/comment links, observed delegation details, and a separately confirmed danger zone for workspace reset. The **Commands** view explains every observed command, including authorization refusals and their reasons; the **Audit** view lists manual actions and their effects. Console wall-clock values use the host timezone by default; set `console.timezone` to an IANA timezone such as `Asia/Taipei` when the operator is remote. Stored instants remain UTC and are retained on each time element.

Then add `!RESOLVE` as a reply in an inline PR review thread authored by an allowlisted login. The console should show the job progressing through queued, preparing, running, validating, publishing, reporting, and a terminal state without requiring a page reload; live updates replace only the affected dashboard or job regions, preserving expanded sections and typed confirmation text. Use the retry/cancel controls when their current-state rules allow them, and use the repository toggle when ingestion should be paused.

Stop with `Ctrl+C`. Gremlyn marks jobs left in transient states as interrupted on the next startup; it does not silently rerun them. Retrying that interrupted job may resume its retained PR workspace when the recorded head and deterministic path still match; unrelated dirty workspaces remain blocked.

If a previous run was interrupted by a reboot or power loss, Gremlyn reclaims its abandoned data-directory claim at startup, even when the old process ID has been reused. A claim from a running instance still prevents a second instance from starting. If a claim cannot be reclaimed automatically, run `npm run setup -- unlock .gremlyn` from the Gremlyn directory after checking the reported owner.

### When the PR branch changes during a run

If another commit lands before Gremlyn can push, Gremlyn merges the updated
branch into its local work and can ask the agent to resolve conflicts. It
reruns validation on the combined changes before pushing. Publication has a
limit of three rounds, including the initial attempt. Gremlyn stops if the
branch history was rewritten and only pushes fast-forward updates.

### Terminal operation and browser-independent logs

The browser is optional for observation: in supported interactive CMD,
PowerShell and Windows Terminal hosts, `npm start` automatically uses a compact
stderr dashboard. It shows startup readiness, **observed** connection health,
enabled/configured repositories, latest successful poll age, and active/queued
counts. Current work appears in small labeled `Active`/`Queued` sections with a
bounded set of rows identifying repository, PR, stage and elapsed seconds; a
live backlog is summarized by a `... N more active/queued` line instead of being
dumped. History lives in the read-only detail logs: the dashboard lists at most
one `Latest:` completion (the most recently finished job, ordered by finish
time), so a fresh success naturally replaces an older failure rather than
re-highlighting stale rows. Repository labels use the repository name and fall
back to `owner/name` only when two displayed repositories share a name; internal
job ids and stage-identical outcome repeats are omitted. Repository labels use
an ASCII fallback, and colors never replace textual states.

Active work includes the attempt number and its recorded stage. A stage
counter appears when the attempt's saved milestones follow the normal
sequence. Session rows separately show observed activity, telemetry age,
elapsed time, and runtime-reported identity when available. A quiet session
can keep working after its last observed update. Stale and unavailable
telemetry leave its current activity unknown.

Press **Tab** to select the next session, **Enter** to open or close its
output peek, and **Space** to pause or resume follow. Press **?** or **h** for
help. The peek shows recent tool labels and activity notices and marks
truncation and gaps. Narration appears as a generic activity notice. The peek
header shows the latest displayed event number. It holds that number while
paused until new output evicts the paused position, when the peek reports
the gap and shows the remaining tail. OpenCode child peeks currently show
recorded lifecycle events with **Output unavailable**, because the runtime
supplies child status only. The dashboard stays visible when stdin cannot
provide interactive shortcuts.

Keep the existing config-path launch, adding options after npm's `--` separator:

```powershell
npm start -- .\gremlyn.yaml --presentation auto
npm start -- .\gremlyn.yaml --presentation plain
npm start -- .\gremlyn.yaml --presentation json --no-interaction
npm start -- .\gremlyn.yaml --presentation terminal --no-color
```

`--presentation` accepts `auto`, `terminal`, `plain` or `json`; command-line
flags override the optional `terminal:` configuration block. With no positional
path, `GREMLYN_CONFIG` is used, then `gremlyn.yaml`. Unknown options fail with
safe usage diagnostics. Auto uses JSON when stderr is redirected, CI is detected,
interaction is disabled or cursor handling is unsupported. Explicit terminal
mode cannot override those safety conditions: it explains once and uses plain
output without cursor/color codes. `NO_COLOR` (a non-empty value) and `--no-color`
disable styling independently of interactivity. `--no-interaction` also disables
the sound-control key. These options do **not** bypass npm's pinned `prestart`
checks or daemon authentication, ownership and version preflight.

Routine structured records do not compete with the dashboard. Redacted detail
logs still persist to SQLite at `log_level`; JSON mode retains the legacy
machine-readable stderr record format. Plain mode emits meaningful lifecycle
and diagnostic lines while suppressing unchanged poll/sweep noise. Inspect
details in a second terminal, without a browser:

```powershell
npm run logs -- --data-dir .gremlyn --tail 100
npm run logs -- --data-dir .gremlyn --tail 100 --follow --format plain
npm run logs -- --data-dir .gremlyn --tail 100 --format json
```

The inspector defaults to `.gremlyn`, 100 records and plain format. **Supply
`--data-dir` explicitly when your daemon uses a custom directory.** It opens an
existing `gremlyn.db` read-only: no migration, creation, daemon ownership claim
or GitHub authentication. Missing/busy stores report a safe error. Stop a
follow session with Ctrl+C. Machine consumers can run the entrypoint directly
(`node --import tsx src/log/tail.ts ...`) to avoid npm's script headers on stdout.

#### Windows monitor smoke check

1. In both CMD and PowerShell, run
   `npm start -- .\gremlyn.yaml --presentation auto` from a TTY with a working
   config. During two concurrent authorized jobs, verify that repository, PR
   and attempt identify each job. With an OpenCode delegation, verify that
   child sessions appear under their parent and that the child peek labels
   output unavailable while showing observed status.
2. Use **Tab**, **Enter**, and **Space** while output arrives. Narrow and
   shorten the window, then widen it. Check that the selected session remains
   selected, text stays within the available columns, and additional work is
   summarized. Open **?** for help, use **m** to check the sound state, and use
   **Ctrl+C** to stop and confirm normal shell input is restored.
3. Repeat the interactive launch with `--no-color`. Confirm that the controls
   and text labels still work and that the dashboard uses no color styling.
4. In each shell, launch with `--presentation auto 2> monitor.stderr.log`.
   Stop with **Ctrl+C** and inspect the captured stderr for JSON records and
   absence of escape characters. In a separate interactive shell, set
   `CI=true` with `set CI=true` in CMD or `$env:CI = 'true'` in PowerShell.
   Auto mode should also emit JSON records without dashboard controls.

### Optional outcome sound

Sound is **disabled by default**, independently of presentation mode. Opt in:

```powershell
npm start -- .\gremlyn.yaml --sound
npm start -- .\gremlyn.yaml --sound --mute
```

On supported interactive stdin, press **m** to enable sound, then toggle mute.
The display confirms disabled/enabled/muted textually. Raw input mode is restored
on shutdown; Ctrl+C retains the existing stop and repeated-stop escalation.
Non-interactive/JSON/plain launches have no interactive key, but an explicit
`--sound` or `terminal.sound: true` still opts into playback. `--mute` or
`terminal.mute: true` suppresses pending and future cues without affecting jobs.

Windows uses a fixed, no-profile PowerShell `System.Media.SoundPlayer` helper
with two packaged WAV cues: ascending success and descending failure, each less
than one second. Other platforms use a silent no-op. Only newly observed,
**committed job** `succeeded`/`failed` status events request cues. An agent exit
or successful agent followed by failed validation is not success: only the job
failure cues. Internal invocation retries, cancellation and interruption are
silent; an explicit operator retry can produce its own new terminal-transition
cue. Recovery/history at startup is baselined, and muted/disabled observations
are consumed without replay after enable/unmute or restart.

Delivery is **best-effort, at-most-once playback requests**, not guaranteed
audibility or an exactly-once audio outbox. One helper may run at once, with at
most 16 pending cues, ten-second pending expiry and a three-second timeout.
Unavailable helpers, overload or playback failure yield safe rate-limited
warnings; stale cues are dropped rather than retried. Hardware/device mute and
audio routing can prevent hearing a cue even when the helper exits successfully.
Gremlyn never changes device mute, plays a startup probe or falls back to BEL.

For presentation rollback, select `--presentation json` and leave sound disabled
(`terminal.sound: false`, with no `--sound`). No data conversion is needed;
rendering, logs and audio never change validation, job results or publication
authorization. Manual acceptance steps and their verification limits are recorded
in the change's `verification.md`.

### Keeping the agent CLI pins current

Both agent CLIs are pinned to one release (`EXPECTED_CLINE_VERSION`,
`EXPECTED_OPENCODE_VERSION`) and startup refuses anything else, because each
executor builds argv against a surface that was probed by hand. OpenCode ships
patch releases several times a week and updates itself, so that gate would
otherwise stop a working installation over a release that changed nothing
Gremlyn passes.

`npm start` therefore runs the pin sync first (`prestart`). It compares each
installed CLI against its pin and, when they differ, re-probes the surface the
executor actually depends on before doing anything:

- **in sync** — silent; startup proceeds.
- **newer, surface intact** — the pin and its documented mentions are rewritten,
  and startup proceeds. The rewrite is a real source change: commit it.
- **surface moved** — nothing is written and the pin stays put. Startup then
  refuses with the usual `unsupported ... version`, which is the correct
  outcome: a flag the executor passes has been renamed or dropped.

The surface checks are the same commands the pin's own bump note names —
`opencode run --help`, `opencode debug paths`,
`opencode session export --help`, and `cline --help` — asserting each flag the
executor passes (`-m` with the `provider/model#variant` format,
`--format json`, `--auto`, `--thinking`, the `session` positional, and Cline's
`--data-dir`/`--auto-approve`/`--retries`/`-t`). It also
reports when `opencode models` returns ids that differ from the bundled picker
roster. An empty model response skips comparison; roster drift never blocks a run.

```powershell
npm run pin:sync    # sync now, writing any verified bump
npm run pin:check   # report only; exits non-zero when a pin is behind (CI)
npm run pin:sync -- --kind opencode
```

A bump made this way is verified against the CLI's help surface, not against a
real invocation. Before trusting one for a long run, re-probe with a live
credential: `npm run probe:agent -- --kind opencode --provider <id> --model <id>`.
`start:built` runs compiled output and has no `prestart`; there, run
`npm run pin:sync; npm run build` first.

## Workspaces and retention

If another checkout already holds the PR branch, Gremlyn clones the repository
under the configured workspace root by default. Set `adopt_worktree: true`
for a repository to let Gremlyn edit a clean, verified checkout in place.
Gremlyn falls back to a clone for dirty or claimed checkouts. The console
marks attempts that use an adopted checkout.

Automatic workspace reclamation is opt-in. It only considers deterministic `pr-N` directories beneath configured workspace roots, and retains active, recent, dirty, or indeterminate workspaces. Review the decisions without deleting anything before enabling it:

```powershell
npm run setup -- reclaim --preview --config .\gremlyn.yaml
```

Set `workspace_reclamation.enabled: true` and adjust `minimum_age_seconds` only after reviewing the preview. Every reclamation and refusal is recorded in the operator audit.

Artifact retention is separately opt-in. Set `artifact_retention.enabled: true`
to trim terminal-job output, validation files, and per-attempt state after
`maximum_age_seconds` or when the combined `maximum_total_bytes` ceiling is
exceeded. Trimming is oldest-first and never removes artifacts for a live job;
the job view labels files that are no longer retained.

## Development

```powershell
npm ci
npm run build
npm run lint
npm run format:check
npm test
```

Tests use fixture GitHub clients, a fake agent, and temporary real git repositories. They do not need network access or paid agent invocations. `npm start -- .\gremlyn.yaml` is the production connectivity check and does use GitHub and Cline.

## Troubleshooting

- `Setup is incomplete`: inspect every `FAIL` prerequisite, export the named token variables, authenticate the configured agent, or correct the configuration values, then rerun `npm run setup`.
- `owner and name cannot be derived`: the checkout has no usable GitHub `origin`; supply `--owner` and `--name`, then correct the remote before retrying.
- `workspace root is the source path or lies inside the source repository`: choose a separate `--workspace-root` outside the checkout and every other configured source path.
- `registration aborted`: setup leaves the configuration unchanged; apply the remedy printed for each failed check and rerun the command.
- `missing validation-commands` or `pass --yes to accept the proposal`: use `--yes` for inferred values in automation, or provide explicit flags such as `--validation-command` and `--workspace-root`.
- `github token missing` or `console token missing`: define the named environment variable in the same PowerShell process before starting.
- `token authenticates as ..., expected ...`: correct `github.orchestrator_login` or use the dedicated account's token.
- `unsupported Cline version` or `unsupported OpenCode version`: run `npm run pin:sync` — when the newer CLI still exposes the probed surface it bumps the pin for you, and `npm start` does this automatically. Seeing this error after a sync means the surface really moved: reinstall the pinned release (Cline 3.0.74, OpenCode 2.2.7) with `npm install -g @opencode/cli@2.2.7`, then re-probe before pinning forward. Startup refuses a drifting CLI surface rather than failing during a job.
- `no production executor is registered for agent "..." (kind "...")`: the agent's `kind` (or its id, when `kind` is omitted) does not match a registered executor — use `cline` or `opencode`.
- `credential source for agent "cline" not found` or `is not readable`: set `agents.cline.credential_source` to the authenticated `~/.cline/data` directory (e.g. `C:/Users/<you>/.cline/data`) and confirm `secrets.json` exists; startup checks this before accepting jobs. For an OpenCode agent, the equivalent is `auth.json` under its data root (`opencode debug paths`).
- `agent-auth-failed` (or `Unauthorized` in job detail/GitHub reply): the agent could not authenticate with its provider — verify `cline auth` (or `opencode auth`) and that the credential source still contains its declared files, then retry; this is distinct from `agent-nonzero-exit`.
- `provider-executor-mismatch`: the provider cannot be driven by the configured agent, so tool execution would leave the attempt's workspace; Gremlyn refuses the attempt before preparing that workspace. Change the provider/agent pairing — re-authenticating will not help. This is distinct from both `agent-auth-failed` and `agent-billing-failed`.
- `agent-billing-failed`: the credential was accepted but the provider refused the request for lack of credit or a payment method — add a payment method or credit to the account; re-authenticating will not help. Distinct from `agent-auth-failed`.
- `managed-profile-corrupt`, `managed-materialize-failed`, or `managed-preflight-failed`: the captured OpenCode agent team could not be loaded, written into the attempt worktree, or proven effective before agent work — check the profile in the repository's **OpenCode agents** editor (dashboard **Configure agents**) and re-queue after fixing an invalid name, model, limit, or permission; a preflight failure means the generated primary or an enabled child did not become effective in the attempt's worktree. These are configuration failures, distinct from `agent-auth-failed`/`agent-billing-failed`: retrying the same invalid profile will not fix it.
- `managed-session-discovery-failed`, `managed-child-unsettled`, or `managed-cleanup-failed`: a delegated child session could not be proven stopped, or generated agent files could not be removed — the attempt failed without validating or publishing, and the job detail shows the specific child session ids, outcomes, or failure detail; resolve the workspace via the console before reuse. A child Gremlyn could not confirm stopped is never treated as quiet.
- `another Gremlyn instance is already using data directory`: stop the other process before starting a second instance against the same `data_dir`.
- `workspace-dirty`, `workspace-conflicted`, or `workspace-corrupted` — inspect the per-PR workspace before confirming a reset in the console. If managed recovery recorded a quarantine in `recovery.json`, resolve or reset the workspace before reuse.
- `validation-failed` — check the command output in the job detail. When the PR head still matches, a retry can resume the job's own edits and tell the agent which command failed. The same workspace can also be resumed after interruption, cancellation, timeout, or a nonzero agent exit.
- `head-changed` — compare the current branch with the job's recorded head. If the head moved after a publication block or failed validation, Gremlyn can preserve eligible stale work separately and start fresh on the current head. Inspect any unresolved conflicts first.
- `push-rejected` or `pull-request-closed` — confirm the PR is open and check the branch and Git push permissions before retrying.
- Console returns `401`: sign in again at `/auth`; every job-data and action route requires the console token.
- No command is detected: `!RESOLVE` must be at the start of a line (text after it on that line is ignored) in an inline review-comment thread, not a top-level PR conversation comment or quoted code.

Captured agent and validation output is stored beneath `data_dir`; SQLite stores references and structured lifecycle records. Configured secrets are redacted from logs and console views.
