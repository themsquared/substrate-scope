# Substrate Scope

A live visualizer for [Agent Substrate](https://github.com/agent-substrate/substrate),
the Kubernetes-native runtime that runs AI agents as snapshot-backed actors in
gVisor sandboxes instead of always-on pods, driven through
[kagent](https://kagent.dev/) 1.0.

![Substrate Scope](docs/scope.png)

`kubectl get pods` makes Substrate look boring because the interesting state
is not in pods: 19 agents, 3 worker pods. Substrate Scope shows the runtime the
way it actually works:

- **Worker pools**: one labelled row per WorkerPool. Each bay is one actor
  *slot*: a Substrate 1.0 worker pod hosts as many actors as its capacity
  (pod limits) fits at each actor's runtime limits. Every chat is its own
  Session and actor, so one agent can hold several bays at once: its chip
  sits on one, and each parallel session gets a dashed `#2`, `#3` chip on its
  own bay. "N busy" counts bays the inventory says hold an actor. A pool with
  no worker pods is drawn as **NO WORKERS** and turns the banner red.
- **Restore queue**: requests waiting for a slot. Substrate 1.0 *parks* them in
  atenet-router for its parking budget (`atenetRouter.requestParking.budget`:
  5 s on the rc2 chart, 60 s on the 1.0.0 chart; Scope reads the live value
  from the router ConfigMap and quotes it), then the kagent gateway answers
  "input was not accepted; retry"; Scope shows both layers (parked in router /
  client retry),
  one chip per waiting **chat** (a second chat for a busy agent queues too),
  plus the router's parking gauge and the router / scheduler failure counts.
  Those count from 0 when the page loads, and again from START and from each
  SURGE, never from an old rehearsal (pod lifetime totals are in the tooltip).
  Parking from clients Scope did not send is labelled as such.
- **Object storage shelf**: every suspended agent as a snapshot, with
  per-agent snapshot counts (`1 snapshot`, `N snapshots`).
- **👻 Ghosts**: Substrate 1.0 can leave an actor stuck in Resuming after a
  cancelled restore, holding a worker slot (seen on rc2; the 1.0.0 chart ships
  the same agentgateway router image and the same ateapi code path, so a
  bigger parking budget makes it rarer, not impossible). An actor Resuming on
  a bay for over 20 s gets
  a 👻 badge (and the pool row a ghost count), the feed says
  `👻 <agent> stuck Resuming for Ns — RESET POOL frees it`, its time is not
  counted as work on the Fairness tab, and RESET POOL bounces every pool that
  holds one and logs when it is cleared.
- **Chips that move**: agents fly storage → queue → slot → storage as they
  restore, run, and checkpoint.
- **Telemetry**: what the worker pods reserve vs. the dotted "if these were
  all always-on pods" line, agents active, slot occupancy, fairness, with the
  newest sample as one line of numbers next to the tabs (`reserved 500m vs
  always-on 1800m (3.6×)`). Every assumption is printed under the chart.
- **Click into an agent**: prompts in, replies out with latency, restores onto
  a named pod/slot, checkpoints, errors verbatim, and a box to talk to it.
  Chats started in the kagent UI (or anywhere else) show up too. What was
  replayed from before the page loaded sits under a divider, newest few only.
- **Session view**: VIEW: AGENTS / SESSIONS (or `?group=session`), see below.
- **Controls that are real**: per-pool +/- runs `kubectl scale workerpool`,
  AUTOSCALE scales the real CR on demand, RESET POOL restarts the worker
  Deployment, STOP DEMO halts every billable chat.
- **Fails loudly**: if the controller is unreachable, is an older kagent, or
  returns an empty inventory, a red banner says exactly what is wrong. If the
  browser loses Scope itself (server down, network blip, laptop sleep), the
  badge turns DISCONNECTED or STALE, the board greys out, and it recovers by
  itself when Scope is back.

## Version pins

| Component | Validated live (kind, 2026-11-04) | Ported to (source review, 2026-11-06) |
| --- | --- | --- |
| kagent (controller, UI, CLI, Helm charts `oci://ghcr.io/kagent-dev/kagent/helm/{kagent-crds,kagent}`) | `1.0.0-rc2` (git `4a5c758`) | `1.0.0-rc3` (git `3548b7a`) |
| Agent Substrate (Helm charts `oci://ghcr.io/kagent-dev/substrate/helm/{substrate-crds,substrate-podcert,substrate}`; 1.0.0 adds `substrate-atelet`) | `1.0.0-rc2` (upstream `v1.0.0-rc.2`) | `1.0.0` (kagent-dev fork `563df06`; upstream `v1.0.0` is `b34fbee`) |
| Worker image | `ghcr.io/kagent-dev/substrate/ateworker-gvisor:v1.0.0-rc2` | `ghcr.io/kagent-dev/substrate/ateworker-gvisor:v1.0.0` |
| atenet-router | `cr.agentgateway.dev/agentgateway:v1.7.0` (digest `60216aaf…`) | same image, same digest |
| Kubernetes | kind `v0.33.0`, node image `kindest/node:v1.37.0` | same |
| Model | Anthropic `claude-haiku-4-5` (`ModelConfig default-model-config`) | same |
| node | >= 20.3 (`AbortSignal.any`; tested on 25.2.1); zero npm dependencies | same |

**What "ported" means here.** The rc2 column ran end to end on a cluster. For
kagent 1.0.0-rc3 + Substrate 1.0.0 this build was checked against the release
sources and the published charts, not yet against a live rc3 cluster:

- `lib/schema.json` is regenerated from the rc3 protos. Its diff against rc2
  is one field, `DeleteSessionRequest.force` (bool). No message, enum or
  method was added, renamed or removed in the packages Scope uses.
- Every controller file Scope talks to is byte-identical rc2 → rc3:
  `grpcserver/grpcweb.go` and `system.go` (SystemService inventory),
  `a2agateway/http.go` (`POST /agents/{ns}/{name}`, `-32004` / `-32001`),
  `utils/a2a_version.go` (`A2A-Version: 1.0`). SessionService Create and
  List are unchanged; Delete gained `force`.
- One behavioural change in rc3's `session/interactions.go`: a retried
  message with the same `messageId` inside an existing session now returns
  the saved task instead of opening another. Scope never reuses a messageId
  inside a session (`converse()` numbers each attempt), so nothing changes.
- The kagent chart values are identical rc2 → rc3 outside comments
  (`runtimeDefaults` cpu 1 / memory 1Gi still sizes the bays).
- The Substrate 1.0.0 chart raises the router's parking budget default from
  `5s` to `60s` and adds `requestTimeout: 60s`; `kagent install` sets
  neither. Scope and the preflight read the live value instead of assuming
  one. On a default 1.0.0 install a pool-full chat waits up to 60 s before
  the gateway answers `-32004`, so the client-retry lane fills much later.
- The Prometheus metric names come from the agentgateway image, which the
  1.0.0 chart pins at the same digest as rc2.

Run `deploy/preflight.sh` on an rc3 cluster before trusting any of this on
stage; it prints the kagent version and the parking budget it found.

Scope 0.1 (git history before this port) targets kagent 0.10 + Substrate 0.0.9.
Pointed at a 0.10 controller this build detects it and draws the board
read-only with a warning.

## Quickstart (kind + kagent 1.0.0-rc3, or rc2)

```bash
# 1. a kind cluster prepared for Substrate (local registry, gVisor-ready nodes)
git clone --branch v1.0.0 https://github.com/agent-substrate/substrate.git   # v1.0.0-rc.2 for an rc2 rig
KIND_CLUSTER_NAME=substrate-day substrate/hack/create-kind-cluster.sh

# 2. kagent with Substrate, via the kagent CLI: release asset kagent-<os>-<arch> from
#    github.com/kagent-dev/kagent/releases/tag/v1.0.0-rc3 (pairs with Substrate 1.0.0 and
#    installs atelet as its own substrate-atelet release) — or v1.0.0-rc2 for an rc2 rig
cat > kagent-cli-config.yaml <<'EOF'
install:
  defaultModelProvider: Anthropic
EOF
export ANTHROPIC_API_KEY=...            # read it from a file; never paste it in a shared terminal
kagent --config kagent-cli-config.yaml install

# 3. size the worker pods so the pool can fill (see "Worker sizing")
kubectl --context kind-substrate-day patch workerpool.ate.dev kagent-default -n kagent --type merge \
  -p '{"spec":{"template":{"resources":{"requests":{"cpu":"250m","memory":"512Mi"},"limits":{"cpu":"2","memory":"2304Mi"}}}}}'
kubectl --context kind-substrate-day scale workerpool.ate.dev kagent-default -n kagent --replicas=2

# 4. the demo fleet: 13 agents on the built-in `kagent` Harness
git clone https://github.com/themsquared/substrate-scope.git && cd substrate-scope
kubectl --context kind-substrate-day apply --dry-run=server -f deploy/fleet.yaml
kubectl --context kind-substrate-day apply -f deploy/fleet.yaml
kubectl --context kind-substrate-day wait --for=condition=Ready agents.api.kagent.dev \
  -n kagent -l demo=substrate-scope --timeout=300s

# 5. run it
KUBE_CONTEXT=kind-substrate-day node server.mjs --live     # http://127.0.0.1:8123
KUBE_CONTEXT=kind-substrate-day deploy/preflight.sh        # before you go on stage
```

`node server.mjs` without `--live` is a fully simulated board: no cluster needed.

Scope listens on **127.0.0.1 only**: its POST endpoints send billable chats
and scale pools. `HOST=0.0.0.0` shares the board on a LAN (every POST is
logged with its source address; POSTs from another site's page are refused).

Scope port-forwards `svc/kagent-controller` and `svc/kagent-ui` itself, each to
a free local port (printed at start; the board's header links the kagent UI).
A respawned forward (pod restart, dropped connection) keeps its port; set
`KAGENT_API_PORT` / `KAGENT_UI_PORT` to pin them across Scope restarts too.
The forwards run under a small `sh` guard, so they die with Scope even on
`kill -9`. Set `KAGENT_API=http://127.0.0.1:8083` to use your own forward
instead.

STOP DEMO, AUTOSCALE and the chat counter are kept in
`$TMPDIR/substrate-scope-<PORT>.json`: a Scope restarted within 30 minutes
comes back in the same state (and says so in the console and the feed).
`SCOPE_START_STOPPED=1` always starts with the demo stopped.

## How live mode reads kagent 1.0

kagent 1.0 removed the controller's REST API (`/api/substrate/status` now answers
an **empty 200** from a catch-all). Scope speaks the new surfaces directly:

| What | How |
| --- | --- |
| Pools, workers, actors, templates | gRPC-Web `kagent.api.v1.SystemService/{GetSubstrateSummary, ListSubstrateActors, ListSubstrateWorkers}` (paged at 100), zero-dep client in `lib/grpcweb.mjs` against `lib/schema.json` |
| Worker ↔ actor join | `actor.status.worker_assignment.worker_pod` (workers no longer name their actor) |
| Actor states | `ACTOR_STATE_RESUMING/RUNNING/SUSPENDING/SUSPENDED/CRASHED/…` → Resuming/Running/… |
| Agent names | generated template names `<agent>-<12 hex>` (16 hex on 0.10) are stripped |
| Chat | `POST /agents/{ns}/{name}`, JSON-RPC `SendMessage`, header `A2A-Version: 1.0`, no contextId = new Session |
| Chats from the kagent UI | gRPC-Web `SessionService/ListSessions` + A2A `ListTasks` (per agent, `statusTimestampAfter`) |
| Agent → pool | `agents.api.kagent.dev` `spec.harnessRef` → `harnesses.api.kagent.dev` `spec.substrate.workerPoolRef` (kubectl) |
| Actor size | controller ConfigMap `runtimeDefaults` (limits, default cpu 1 / memory 1Gi) |
| Parking / capacity | Prometheus via the API server pod proxy: `agentgateway_substrate_request_parking_active` (atenet-router :15020), `agentgateway_atenet_router_route_duration_seconds_count{ate_router_outcome}`, `ate_scheduler_assignment_duration_seconds_count{ate_scheduler_outcome="no_capacity"}` (ate-api-server :9090) |
| Parking budget | ConfigMap `atenet-router-agentgateway-config` in `ate-system` (`requestParking.budget`, `requestTimeout`; kubectl), shown in the feed and in `/status` as `router.budget` |
| Worker CPU / memory | kubelet `stats/summary` through the API server (no metrics-server) |

Regenerate the schema for another release with
`python3 tools/gen-schema.py <FileDescriptorSet> > lib/schema.json`
(see the script header for building the descriptor set from kagent's `proto/`).
The checked-in schema is from kagent `v1.0.0-rc3`; rc2's differs only by
`DeleteSessionRequest.force`, so one file serves both.

## Worker sizing

A Substrate 1.0 worker reports its capacity from its pod **limits** (downward
API). Without limits it advertises the whole node (12 CPUs / 31 GiB on the test
VM), i.e. ~12 actor slots per pod, and a demo pool never fills. Actors are
placed at their runtime limits (1 CPU / 1 GiB), so `limits: cpu 2, memory
2304Mi` gives 2 slots per pod (the worker keeps 64 MiB for itself). With 2 pods:
4 slots for 14 agents. `deploy/preflight.sh` warns about pools without limits.
To make it permanent set `substrateWorkerPool.template.resources` in the kagent
Helm values; the `kubectl patch` above is undone by a Helm upgrade.

## Telemetry: what the numbers mean

- **Reserved by worker pods** (solid): the WorkerPool's pod `requests` × running
  pods, from the cluster. A pool with no requests set falls back to
  `slots × unit` and says so.
- **If always-on** (dotted): Ready agents × one always-on pod's requests. kagent
  1.0 has no always-on agents to measure, so the unit is an explicit, labelled
  assumption: kagent v0.10.5's default Agent Deployment requests, **100m CPU /
  384Mi** (`go/core/internal/controller/translator/agent/deployments.go`;
  limits there were 2000m / 1Gi). Set your own on the board or with the
  variables in "The always-on assumption" below.
- **Actual use** (shaded): kubelet working set / CPU of the worker pods.
- **Like for like**: both lines cover the same pools. A pool without pod
  requests has nothing measured to compare, so it is left out of both lines
  and named in the footnote (unless no pool sets requests; then every pool
  uses the labelled `slots × unit` fallback).
- **The crossover is real**: at 250m per worker pod and 100m per always-on
  agent, the reserved line rises above the dotted one once the pods outnumber
  agents ÷ 2.5 (19 agents: 8 pods; the default pool's 14 agents alone: 6).
  A full SURGE with AUTOSCALE ON drives the default pool to 7 pods for about
  30 s. Show the Telemetry tab after the walk-down, and rehearse it.

## Measuring over a period

The Telemetry chart shows the last hour or so. A **measurement window**
records the same comparison for as long as you choose and exports it as CSV
and JSON. Run Scope next to your own kagent install, pointed at that cluster,
and leave it running through a normal working day or week. You need node
20.3 or later and kubectl with a context for that cluster; Scope has no npm
dependencies and installs nothing in the cluster.

Each sample records:

- Substrate: CPU and memory requests and limits of the worker pods (the
  WorkerPool's pod template × the worker pods in the Substrate inventory).
- Control plane: requests and limits of the Running pods in `ate-system`
  (`SUBSTRATE_NAMESPACE`). They are reported separately, and the summary also
  gives a ratio with them added to Substrate. kagent's controller, UI and
  database run in both models, so they are left out.
- Always-on equivalent: one pod per Ready Agent, at the always-on unit
  below.
- Agents active (distinct agents with an actor on a worker), actors on
  workers, actor slots and slot occupancy, and kubelet usage of the worker pods.

Agent-hours of real work are integrated at the board's poll rate (about every
800 ms), not at the sample interval, so a 5 s turn still counts when you sample
every 5 minutes.

### Start, stop and export

From the board: under the Telemetry chart, set **every** (sample interval,
minimum 3s) and **for** (empty means until you press STOP), then press
START WINDOW. The **Win CPU** and **Win Mem** tabs draw it, and
the summary and every assumption print under the chart. CSV and JSON download
the export. The window lives in Scope's memory, so closing the browser does not
stop it. Restarting Scope does.

Over HTTP (use your `PORT` if it is not 8123):

```bash
SCOPE=http://127.0.0.1:8123
curl -s -X POST $SCOPE/window -d '{"action":"start","interval":"30s","duration":"8h","label":"business day"}' | jq '.window'
curl -s $SCOPE/window | jq -r '.lines[]'
curl -s -X POST $SCOPE/window -d '{"action":"stop"}' | jq -r '.lines[]'
curl -s -o window.csv $SCOPE/window.csv
curl -s -o window.json $SCOPE/window.json
```

Headless, without a browser (it writes `<out>.csv` and `<out>.json` after every
sample, exits when the window ends, and Ctrl-C ends it early and still writes
both files):

```bash
KUBE_CONTEXT=<your context> node server.mjs --live --record 8h --interval 30s --out ./window --label "business day"
```

`--record until-stopped` runs until Ctrl-C. Durations take `s`, `m`, `h`, `d`
and combinations such as `1h30m`.

### The always-on assumption

kagent with Substrate has no always-on agents to measure, so the always-on
side is a stated assumption. The default is kagent v0.10.5's default Agent
Deployment: requests 100m CPU / 384Mi, limits 2000m / 1Gi. Use your own
standard sizes in any of these ways:

| How | |
| --- | --- |
| The board's **Always-on** row | requests and limits, APPLY; DEFAULT goes back to the v0.10.5 values |
| `UNIT_CPU_M`, `UNIT_MEM_MI`, `UNIT_CPU_LIMIT_M`, `UNIT_MEM_LIMIT_MI`, `UNIT_SOURCE` | at start; `UNIT_SOURCE` is the sentence printed as the source |
| `UNIT_FROM_DEPLOYMENT=<ns>/<name>`, or the board's "copy a Deployment" box | copies requests and limits from a Deployment you already run always-on (all containers of its pod template summed) |
| `UNIT_FROM_AGENTS=1`, or "from Agent specs" | an Agent whose spec sets resources is priced at its own values; the rest at the unit. Paths read: `spec.declarative.deployment.resources`, `spec.byo.deployment.resources`; set `SCOPE_AGENT_RESOURCES_PATHS` for another schema |
| `POST /assumptions` | `{"cpuRequestM":…,"memRequestMi":…,"cpuLimitM":…,"memLimitMi":…,"source":"…","fromAgentSpecs":true}`, `{"fromDeployment":"ns/name"}`, or `{"reset":true}` |

The always-on columns are priced when you export, from the agent counts that
were recorded. So you can re-price a finished window without recording it
again: change the assumption, or add it to the export URL for that one
download.

```bash
curl -s -o window-500m.csv "$SCOPE/window.csv?cpuRequestM=500&memRequestMi=1024&cpuLimitM=2000&memLimitMi=4096&source=our+standard+agent+pod"
```

### Reading the export

`window.csv` has one row per sample. The lines starting with `#` at the top
are every assumption and the summary. For a tool that does not skip them:

```bash
grep -v '^#' window.csv > window-table.csv
```

| Column | Meaning |
| --- | --- |
| `substrate_*_request_*` / `_limit_*` | what the worker pods reserve |
| `control_plane_*` | Substrate's own pods in `ate-system` |
| `always_on_*` | one pod per Ready agent at the always-on unit |
| `agents_ready`, `agents_active` | agents that exist, and agents with an actor on a worker |
| `actors_on_workers`, `actor_slots`, `slot_occupancy_pct` | how full the pools were |
| `busy_agent_s`, `actor_s` | agent-seconds and actor-seconds of work since the previous sample |
| `used_cpu_m`, `used_mem_mi` | kubelet usage of the worker pods (empty if `nodes/proxy` is not readable) |
| `queued`, `parked` | chats waiting for a slot |

`window.json` has the same rows under `samples`, the assumption lines under
`assumptions.lines`, and `summary`:

- `cpuRequests`, `memRequests`, `cpuLimits`, `memLimits`: average, p95
  (nearest rank) and peak for Substrate, always-on and the control plane;
  `ratioAvg`, `ratioP95`, `ratioPeak` (always-on ÷ Substrate) and
  `ratioAvgWithControlPlane`; core-hours or GiB-hours reserved over the window.
- `work`: active agent-hours and actor-hours against always-on agent-hours
  (Ready agents × duration), and the share of always-on time that had work.
- `busiestAgents`: the agents with the most time on a worker.
- `window.missedSamples`: samples skipped because the inventory was older
  than 15 s (controller or ate-api down). `work.integratedSeconds` below
  `window.durationS` means the same for the work count.

Scope needs read access to Agents, Harnesses and WorkerPools, the pods in
`ate-system`, the `kagent-controller` ConfigMap, and a port-forward to
`svc/kagent-controller`. Kubelet usage also needs `get` on `nodes/proxy`;
without it the usage columns are empty and the comparison is unaffected. For
kagent 2026.x, `KAGENT_AUTOAUTH_URL` turns on the bearer token Scope sends to
the controller (see `lib/kagent.mjs`).

[docs/sample-window.csv](docs/sample-window.csv) and
[docs/sample-window.json](docs/sample-window.json) are a 10-minute window
sampled every 15 s on a local kind cluster (kagent 1.0.0-rc3, Substrate 1.0.0,
18 agents, 2 pools, 2026-12-10) at the default always-on unit. Other clients were
sending chats at the same time, and the `kagent-default` pool went from 1 to 3
worker pods during the window, so Substrate's CPU requests run from 500m to
1000m against a flat 1800m always-on line. It shows the format only: 10
minutes on a laptop says nothing about a real fleet.

## Load generation

`stimulate.mjs` sends real chats to random agents in the default pool. **Always
set a budget on a paid model.**

```bash
node stimulate.mjs --budget 20
node stimulate.mjs --budget 30 --concurrency 8 --load 1
node stimulate.mjs --pool all --budget 10      # include every pool
```

Flags: `--budget N` (stop this generator after N chats; the demo keeps
running), `--halt-demo` (also flip STOP DEMO when the budget is reached),
`--concurrency N` (else pool slots + `--oversub`, default 3), `--load 0..1`
(fraction of long-form prompts, default 0.5), `--interval S`, `--hog <agent>`
and `--hog-share 0..1` (one agent gets that share of chats, all long-form:
a noisy neighbor for the Fairness tab). It reads the controller address and
agent list from a running Scope (`/agents`), or from `KAGENT_API` and kubectl.

- STOP DEMO reaches it within ~0.5 s. While a TALK TO IT chat from the drawer
  is in flight (and 8 s after), it dispatches nothing new.
- Size the budget for the talk: at ~6 in flight and 3-8 s turns, 20 chats
  last well under a minute. On stage use `--oversub 0` so it never keeps
  chats parked in the router ahead of TALK TO IT (parking has no priority).
- If Scope's controller port-forward moves (Scope or controller restart), it
  picks up the new address from Scope. A turn whose connection died mid-send
  is looked up by messageId (A2A ListTasks) and reported with its real
  outcome; Scope does the same for its own chats.
- Every chat is exactly one new Session (idle TTL 7 days), however often it
  is retried: the Session is created up front (`SessionService/CreateSession`,
  `request_id` = the chat id, named `Scope · stimulator` / `Scope · SURGE` /
  `Scope · TALK TO IT`) and a pool-full send (-32004,
  `KAGENT_SEND_NOT_ACCEPTED`) is retried with that contextId. Before, each
  retry was a fresh SendMessage and made a new Session and actor. `SESSIONS`
  in the header is the cluster's session count; delete rehearsal sessions
  before the show.
- With AUTOSCALE on, pass `--concurrency` (on stage `--concurrency 1 --oversub 0
  --budget 12`): without it the generator follows the pool's slot count, so
  the pool it fills never walks down.

## Session view

Contributed by [@nmnellis](https://github.com/nmnellis) (PR #2) and evolved on
the enterprise board. By default each chip is an agent and its sessions
collapse into a snapshot count. **VIEW: SESSIONS** (the button toggles
`?group=session`, which also works as a deep link) gives each conversation its
own chip, labelled `agent·<session id suffix>`: on kagent 1.0 a Session is one
Substrate actor (`session-<id>`) and the A2A `contextId` *is* the Session id.

- Each session chip's drawer shows only that conversation. Turns Scope did
  not see live (an earlier run, the kagent UI, Telegram) are read back from
  kagent (`GET /session-history`, A2A ListTasks by contextId).
- TALK TO IT from a session chip continues that session (SendMessage with
  its contextId); from an agent chip it starts a new one.
- A waiting chat queues on its own session's chip; a temporary chip for a
  session the inventory does not list yet leaves when its turn is admitted.
- Telegram conversations (`📱` prompts, `📱 sent` replies) are marked `📱`
  on their chip.
- A cluster keeps every session, so each agent shows its 2 newest sessions
  (`?sessions=N`, up to 10), plus any on a worker, any with activity in the
  last 10 minutes (a Telegram conversation: 6 hours), and the open one. The
  header still counts agents.

## Autoscaling

Off at start; toggle AUTOSCALE in the UI. It acts on `SCOPE_AUTOSCALE_POOLS`
(default `kagent-default`) and counts in replicas, because a pod is several
slots:

```
demand      = actors on the pool's workers
            + max(Scope/stimulate chats waiting for this pool,
                  atenet-router parked requests while this pool is full)
target      = ceil(demand / slots per pod), clamped to [SCOPE_AUTOSCALE_MIN, 8]
floor       a pool below SCOPE_AUTOSCALE_MIN (default 1) replicas is scaled back to it
scale UP    straight to target when anything waits, cooldown 8s
scale DOWN  to ceil(peak demand over 30s / slots per pod) after ~18s of surplus,
            cooldown 20s
```

`kubectl scale` takes field ownership of `WorkerPool.spec.replicas`; a later
Helm upgrade that manages the pool needs `--force-conflicts`.

## Configuration

| Env | Default | |
| --- | --- | --- |
| `KUBE_CONTEXT` | current context | every kubectl call and port-forward is pinned to it |
| `PORT` | `8123` | |
| `HOST` | `127.0.0.1` | `0.0.0.0` to serve the board on the network |
| `KAGENT_API_PORT` / `KAGENT_UI_PORT` | free port | fixed local ports for Scope's port-forwards |
| `SCOPE_START_STOPPED` | unset | `1` = start with STOP DEMO on |
| `SCOPE_STATE_FILE` | `$TMPDIR/substrate-scope-<PORT>.json` | where STOP DEMO / AUTOSCALE survive a restart |
| `KAGENT_API` | own port-forward | controller base URL |
| `SCOPE_POOL` | `kagent-default` | pool for RESET POOL (plus any pool holding a 👻 ghost), header +/-, SURGE |
| `SCOPE_SURGE_POOLS` / `SCOPE_AUTOSCALE_POOLS` | `SCOPE_POOL` | comma-separated |
| `SCOPE_AUTOSCALE_MIN` | `1` | autoscaler floor, in pods (a Substrate 1.0 worker sized at kagent's booking already holds 2 actors) |
| `SCOPE_MAX_SLOTS` | `8` | bays drawn per worker pod |
| `SCOPE_CHAT_BUDGET` | `0` (none) | cap on chats Scope itself sends |
| `UNIT_CPU_M` / `UNIT_MEM_MI` / `UNIT_SOURCE` | `100` / `384` / kagent 0.10.5 | always-on baseline, requests |
| `UNIT_CPU_LIMIT_M` / `UNIT_MEM_LIMIT_MI` | `2000` / `1024` | always-on baseline, limits |
| `UNIT_FROM_DEPLOYMENT` | unset | `<ns>/<name>`: copy the baseline from that Deployment's pod template |
| `UNIT_FROM_AGENTS` | unset | `1` = Agents whose spec sets resources are priced at their own values |
| `SCOPE_AGENT_RESOURCES_PATHS` | `spec.declarative.deployment.resources,spec.byo.deployment.resources` | where an Agent spec carries its resources |
| `SUBSTRATE_NAMESPACE` | `ate-system` | the Substrate control plane counted in a window |
| `SCOPE_WINDOW_MAX_SAMPLES` | `200000` | a window stops when it has this many samples (about 69 days at 30s) |

## Endpoints

`GET /events` (SSE), `GET /status` (snapshot, health, router stats, queue),
`GET /agents?pool=` (Ready agents + slots), `GET /metrics.json`,
`POST /scale {pool, replicas}`, `POST /reset {pool}`, `POST /surge`,
`POST /chat {ns, agent, text, wait, contextId}` (contextId continues that session),
`GET /session-history?agent=&ctx=` (one session's turns), `POST /autoscale {on}`,
`POST /demo {run}` (master kill switch; `GET /demo` also says whether a
presenter chat is in flight), `POST /activity`, `POST /queue` (load-generator
reporting, one entry per chat), `GET /window`, `POST /window {action, interval,
duration, label}`, `GET /window.csv`, `GET /window.json` (re-price with
`?cpuRequestM=&memRequestMi=&cpuLimitM=&memLimitMi=&fromAgentSpecs=1`),
`GET /assumptions`, `POST /assumptions`.

## Origin

Built while standing up Agent Substrate with kagent on kind; the write-up is at
[webofmike.com/kagent-agent-substrate](https://webofmike.com/kagent-agent-substrate/).

## License

Apache-2.0
