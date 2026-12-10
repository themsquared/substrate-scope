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

**kagent Enterprise 2026.11.1** (chart
`oci://us-docker.pkg.dev/solo-public/kagent-enterprise-helm/charts/kagent-enterprise`
`2026.11.1`, Substrate enterprise `1.0.0-ff3be686`) was run live on kind on
2026-12-10 with an OIDC issuer: board, chat and a measurement window. The
protos Scope encodes against are byte-identical to rc3's, and so are the
`/api` gRPC-Web prefix and the `/agents/` A2A route. Agents and Harnesses are
still `agents.api.kagent.dev` and `harnesses.api.kagent.dev`. The difference
is sign-in: see [Signing in to kagent Enterprise](#signing-in-to-kagent-enterprise).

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

## Signing in to kagent Enterprise

A kagent Enterprise controller with an OIDC issuer (`enterprise.oidc.issuer`)
answers its API (gRPC-Web under `/api`, A2A under `/agents`) only for a
caller with `Authorization: Bearer <access token>`. OSS kagent takes no token
and reads `X-User-Id`, which Scope keeps sending when no token source is set.
The controller checks three things in the token:

- `iss` is the controller's issuer. JWTs are verified against the issuer's
  keys. A token that is not a JWT goes to the issuer's introspection endpoint.
- `aud` includes one of `enterprise.oidc.allowedAudiences` (chart default
  `kagent-enterprise-api`).
- The groups claim (`enterprise.rbac.groupsClaim`, default `Groups`) and the
  user claim (`enterprise.rbac.userClaim`, default `sub`) match an
  `EnterpriseKagentRBACPolicy` that grants what Scope reads (below).

Read a cluster's settings before configuring Scope:

```bash
kubectl -n kagent get configmap kagent-enterprise-config -o jsonpath='{.data.OIDC_ISSUER}{"\n"}{.data.OIDC_CLI_CLIENT_ID}{"\n"}{.data.OIDC_ALLOWED_AUDIENCES}{"\n"}'
kubectl -n kagent get configmap kagent-enterprise-controller-env -o jsonpath='{.data.MANAGEMENT_RBAC_GROUPS_CLAIM}{" "}{.data.MANAGEMENT_RBAC_USER_CLAIM}{"\n"}'
```

The first prints the issuer, the public client that `kagent auth login` uses
(empty if none is set), and the allowed audiences. The second prints the
groups and user claims.

### Token sources

Scope picks one source from the environment, in this order. Set one.

| Source | Env | Renewal | Use it when |
| --- | --- | --- | --- |
| Token file | `KAGENT_TOKEN_FILE=<path>` | re-read whenever the file changes, and after any 401 | something else (a sidecar, a cron job, your own CLI) keeps a fresh access token in a file |
| Static token | `KAGENT_TOKEN=<access token>` | none | a quick check; it stops working when the token expires |
| Device sign-in | `KAGENT_OIDC_ISSUER`, `KAGENT_OIDC_CLIENT_ID` (a public client) | refresh token, stored in a 0600 file | a person signs in once in a browser and Scope renews for hours or days. Recommended for long windows |
| Client credentials | the two above plus `KAGENT_OIDC_CLIENT_SECRET` or `KAGENT_OIDC_CLIENT_SECRET_FILE` | a new token before each one expires | a service client that the IdP puts in the Scope group |
| Bundled development IdP | `KAGENT_AUTOAUTH_URL=<url>` | every 4 minutes | an Enterprise install with no issuer (its built-in development sign-in) |

Device sign-in and client credentials read `<issuer>/.well-known/openid-configuration`
for the token and device authorization endpoints. Other settings:

| Env | Default | |
| --- | --- | --- |
| `KAGENT_OIDC_SCOPES` | `openid offline_access` (device), none (client credentials) | scopes requested |
| `KAGENT_OIDC_TOKEN_CACHE` | `~/.config/substrate-scope/oidc-<hash>.json` | where device sign-in keeps its refresh token (mode 0600); `off` keeps it in memory only |
| `KAGENT_OIDC_AUDIENCE` | unset | sent as an `audience` parameter, for IdPs that pick the token audience that way |
| `KAGENT_OIDC_TOKEN_URL` / `KAGENT_OIDC_DEVICE_AUTHORIZATION_URL` | from discovery | override the discovered endpoints |
| `KAGENT_OIDC_EXPECT_AUD` | `kagent-enterprise-api` | Scope warns when a JWT lacks this audience; empty turns the warning off |
| `KAGENT_OIDC_GROUPS_CLAIM` | `Groups` | the claim Scope shows as groups (display only) |

When the controller refuses a token (gRPC status Unauthenticated, HTTP 401),
Scope drops it and retries the call once with a fresh one, at most once every
30 seconds, so a token the controller will never accept does not turn into a
stream of new ones. While a token source has no token (a sign-in is pending,
or the IdP is down), Scope sends the controller nothing and the banner says
why. A refused sign-in (denied, or a misconfigured client) waits a minute
before Scope asks the IdP for a new code. The board shows
the caller under the title (`auth device: scope [scope-readers]`, as the
controller reports it through `SystemService/GetCurrentUser`), and `/status`
has an `auth` object with the source, state, claims and expiry. Scope never
logs or serves the token itself. An IdP with a private CA needs
`NODE_EXTRA_CA_CERTS=<ca.pem>` for Node to trust it.

### What the IdP needs

- The controller and the machine running Scope must reach the issuer at the
  same URL, because the controller compares the token's `iss` with its own
  `enterprise.oidc.issuer`.
- The access token (the ID token is not enough) needs `aud` with
  `kagent-enterprise-api` or another value from
  `enterprise.oidc.allowedAudiences`, the groups claim (`Groups` by default)
  with the group your RBAC policy names, and `sub` for the user.
- Device sign-in needs a public client with the device authorization grant
  turned on. The client in `enterprise.oidc.cli.clientId` (the one
  `kagent auth login` uses) works if the IdP issues it refresh tokens. A window
  longer than the IdP's session lifetime also needs offline refresh tokens
  (`offline_access`) allowed for the user and client. Without them, set
  `KAGENT_OIDC_SCOPES=openid`; a refresh then lasts only as long as the IdP
  session, and Scope asks for a new sign-in when it ends.
- Client credentials need a confidential client whose service identity
  carries the Scope group in the groups claim. If the IdP cannot add groups to
  a service identity, grant the policy to its `sub` instead (`attribute: user`).
- A token file or static token can be any access token with the same claims.

### The RBAC policy Scope needs

Scope reads the Substrate inventory, the WorkerPools, the Agents and the
Session list. This policy grants those reads, and nothing else, to the IdP group
`scope-readers`:

```bash
kubectl apply -f - <<'EOF'
apiVersion: kagent-enterprise.solo.io/v1alpha1
kind: EnterpriseKagentRBACPolicy
metadata:
  name: scope-readers
  namespace: kagent
spec:
  principals:
  - all:
    - attribute: groups
      values: [scope-readers]
  grants:
  - {name: system-summary, resource: "kagent:system-summary", accessLevel: view}
  - {name: substrate-actors, resource: "kagent:substrate-actors", accessLevel: view}
  - {name: substrate-actor-templates, resource: "kagent:substrate-actor-templates", accessLevel: view}
  - {name: substrate-workers, resource: "kagent:substrate-workers", accessLevel: view}
  - {name: worker-pools, resource: "kagent:worker-pools", accessLevel: view}
  - {name: agents, resource: "kagent:agents", accessLevel: view}
  - {name: sessions, resource: "kagent:sessions", accessLevel: view}
  - {name: sessions-all-creators, resource: "kagent:sessions-all-creators", accessLevel: view}
EOF
kubectl -n kagent get enterprisekagentrbacpolicies scope-readers -o jsonpath='{.status.conditions[0].reason}{"\n"}'
```

The last command prints `Accepted` once the controller has compiled the
policy.

- The first five grants are what a measurement window needs. Enterprise
  returns only the actors, workers and pools a caller is granted, and Scope
  cannot tell a narrow grant from a small fleet. Keep these grants unscoped,
  or scoped to every pool you measure. The window export records who measured
  (`kagent API read as ...`).
- `agents` and the two `sessions` grants feed the agent drawers and the
  sessions view. Without them the board still draws pools and actors.
- The board's chat box, SURGE and `stimulate.mjs` send chats. Those also need
  `{name: sessions-manage, resource: "kagent:sessions", accessLevel: manage}`.
  A measurement does not.
- While any `EnterpriseKagentRBACPolicy` exists, policies govern every caller,
  admins included. On a cluster with no policy yet, this one closes access for
  everyone it does not name, so add grants for your other users first.
- Without the inventory grants the board's banner says
  `SCOPE IS NOT ALLOWED TO READ THE INVENTORY` with the controller's message
  (for example `Worker inventory access denied`).

### kubectl permissions (OpenShift too)

Scope also uses kubectl, through `KUBE_CONTEXT`. These are standard Kubernetes
RBAC objects, so the same YAML applies on OpenShift (`oc apply -f`). Bind them
to the user or ServiceAccount whose context Scope runs with. This example
binds a ServiceAccount:

```bash
kubectl apply -f - <<'EOF'
apiVersion: v1
kind: ServiceAccount
metadata:
  name: scope-reader
  namespace: kagent
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: substrate-scope-reader
rules:
- apiGroups: [api.kagent.dev]
  resources: [agents, harnesses]
  verbs: [get, list]
- apiGroups: [ate.dev]
  resources: [workerpools]
  verbs: [get, list]
# optional: kubelet CPU / memory of the worker pods (the "actual use" columns)
- apiGroups: [""]
  resources: [nodes, nodes/proxy]
  verbs: [get, list]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata:
  name: substrate-scope-reader
roleRef: {apiGroup: rbac.authorization.k8s.io, kind: ClusterRole, name: substrate-scope-reader}
subjects:
- {kind: ServiceAccount, name: scope-reader, namespace: kagent}
---
# kagent namespace: the controller ConfigMap and the port-forward to the controller (and UI)
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: substrate-scope-reader
  namespace: kagent
rules:
- apiGroups: [""]
  resources: [configmaps, services, pods]
  verbs: [get, list]
- apiGroups: [""]
  resources: [pods/portforward]
  verbs: [create]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: substrate-scope-reader
  namespace: kagent
roleRef: {apiGroup: rbac.authorization.k8s.io, kind: Role, name: substrate-scope-reader}
subjects:
- {kind: ServiceAccount, name: scope-reader, namespace: kagent}
---
# Substrate control plane: its pods (counted in a window), router config, and router / scheduler metrics
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: substrate-scope-reader
  namespace: ate-system
rules:
- apiGroups: [""]
  resources: [pods, configmaps]
  verbs: [get, list]
- apiGroups: [""]
  resources: [pods/proxy]
  verbs: [get]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: substrate-scope-reader
  namespace: ate-system
roleRef: {apiGroup: rbac.authorization.k8s.io, kind: Role, name: substrate-scope-reader}
subjects:
- {kind: ServiceAccount, name: scope-reader, namespace: kagent}
EOF
```

- `pods/portforward` is how Scope reaches the controller (`svc/kagent-controller`)
  and the kagent UI. If you run Scope with `KAGENT_API=<url>` pointing at a
  route or ingress to the controller instead, it skips its port-forward.
- `nodes/proxy` is optional and often restricted on OpenShift. Without it the
  usage columns are empty and the comparison is unchanged.
- Nothing here writes. The board's +/-, AUTOSCALE and RESET POOL also need
  write access to `workerpools/scale` and to the worker Deployments in the
  pool namespace; a measurement does not.
- `UNIT_FROM_DEPLOYMENT=<ns>/<name>` also needs `get` on that Deployment.
- The namespaces are the defaults. For a controller in another namespace,
  change the `kagent` Role and set `KAGENT_NAMESPACE`. `SUBSTRATE_NAMESPACE`
  moves the control-plane count in a window; the router config and metrics
  are always read from `ate-system`.

### Running a window with a signed-in Scope

Run from this directory. These are the commands from the test below; replace
the issuer and client IDs with your own.

Sign in once with the device grant. Scope prints a URL and a code; open the
URL in any browser, sign in, and approve. `--login` exits when the IdP has
issued the tokens and saves the refresh token:

```bash
export KAGENT_OIDC_ISSUER=http://idp.localhost:8180/realms/scope-test
export KAGENT_OIDC_CLIENT_ID=kagent-cli
node server.mjs --login
```

```text
[scope] kagent API auth: device (http://idp.localhost:8180/realms/scope-test client kagent-cli)
[scope] sign in to kagent: open http://idp.localhost:8180/realms/scope-test/device?user_code=RUBT-ONHX (code RUBT-ONHX, expires in 10m)
[scope] signed in to kagent as scope groups [scope-readers]
[scope] token OK: user scope sub aa09f9df-…, groups [scope-readers], aud [kagent-enterprise-api], expires …; refresh token saved to …/oidc-….json
```

Then record. Scope renews the access token from the saved refresh token with
no browser step:

```bash
KUBE_CONTEXT=kind-scope-oidc node server.mjs --live --record 10m --interval 15s --out ./oidc-window --label "OIDC device sign-in, 4 agents"
```

Without a saved refresh token, `--live` and `--record` start the same device
sign-in themselves: the URL and code are in the log and in the board's
banner (`SIGN IN TO KAGENT`), and a `--record` window waits for the sign-in
before its first sample.

With a service client instead:

```bash
KUBE_CONTEXT=kind-scope-oidc KAGENT_OIDC_ISSUER=http://idp.localhost:8180/realms/scope-test KAGENT_OIDC_CLIENT_ID=scope-reader KAGENT_OIDC_CLIENT_SECRET_FILE=./scope-reader.secret node server.mjs --live --record 2m --interval 15s --out ./cc-window
```

With a token that something else keeps fresh:

```bash
KUBE_CONTEXT=kind-scope-oidc KAGENT_TOKEN_FILE=./token.txt node server.mjs --live
```

### Tested

Tested on a kind cluster running kagent Enterprise 2026.11.1 and Substrate
1.0.0-ff3be686, with four agents on one WorkerPool and an OIDC IdP inside
the cluster. The controller's `enterprise.oidc.issuer` pointed at that IdP. A
CoreDNS rewrite plus a `kubectl port-forward` gave the controller and the Mac
running Scope the same issuer URL, `http://idp.localhost:8180/realms/scope-test`.
The IdP added `Groups` and `aud: kagent-enterprise-api` to access tokens
through a client scope with a group-membership mapper and an audience mapper.
It had three clients: the controller's confidential client, a public client
with the device grant (`kagent-cli`, also set as `enterprise.oidc.cli.clientId`),
and a confidential `scope-reader` client whose service account is in
`scope-readers`. The policy above was the only `EnterpriseKagentRBACPolicy`,
plus `sessions-manage` for the chat tests.

What worked:

- `--login` with the device grant. The access token carried
  `Groups [scope-readers]` and `aud [kagent-enterprise-api]`, and the refresh
  token was saved with mode 0600. Until the test user was allowed offline
  access, the IdP answered `Offline tokens not allowed`, and Scope's error
  names both fixes.
- A 10-minute `--record` at 15 s that started from the saved refresh token.
  Six chats ran during the window. The IdP issued 5-minute access tokens, and
  Scope renewed them twice with no browser step. The export had 41 rows, peak
  1 active agent, and the `kagent API read as device, scope [scope-readers]`
  line.
- A 7-minute `--record` with no saved token. The banner showed
  `SIGN IN TO KAGENT` with the URL and code, and the window began its first
  sample after the browser sign-in (29 rows).
- A 2-minute `--record` with client credentials and a kubeconfig for the
  `scope-reader` ServiceAccount above (9 rows, control plane included). With
  that kubeconfig, reading secrets, listing kube-system pods and scaling a
  WorkerPool were all denied.
- A token file. A token without the group showed
  `SCOPE IS NOT ALLOWED TO READ THE INVENTORY` (`Worker inventory access denied`),
  a string that is not a JWT showed the Unauthenticated banner, and writing a
  good token into the file brought the board back without a restart.
- Chats from the board (`/chat`: A2A `SendMessage` and `SessionService/CreateSession`).
- A policy that names the service client by `attribute: user` reached `Accepted`.
- Scope's gRPC-Web calls (SystemService version, Substrate inventory and
  `GetCurrentUser`, SessionService) and A2A needed no schema changes for
  2026.11.1. Only the bearer token was new.

Not tested: OpenShift itself (the RBAC above is plain Kubernetes RBAC), a
production IdP or one behind a private CA, opaque access tokens that the
controller checks by introspection, a controller reached through
`KAGENT_API` instead of a port-forward, and refresh across more than about
20 minutes. How long a device sign-in lasts depends on the IdP's offline
session lifetime.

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
without it the usage columns are empty and the comparison is unaffected. A
kagent Enterprise controller with an OIDC issuer also needs a token and an RBAC
policy: see [Signing in to kagent Enterprise](#signing-in-to-kagent-enterprise).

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
| `KAGENT_NAMESPACE` | `kagent` | where the controller, its ConfigMap and the UI run |
| `KAGENT_USER` | `admin@kagent.dev` | `X-User-Id` Scope sends when it has no token (OSS kagent) |
| `KAGENT_TOKEN_FILE` / `KAGENT_TOKEN` | unset | an access token for kagent Enterprise, from a file (re-read when it changes) or inline |
| `KAGENT_OIDC_ISSUER` / `KAGENT_OIDC_CLIENT_ID` | unset | OIDC sign-in: device authorization with a public client, or client credentials with `KAGENT_OIDC_CLIENT_SECRET` / `KAGENT_OIDC_CLIENT_SECRET_FILE`; more settings under [Token sources](#token-sources) |
| `KAGENT_AUTOAUTH_URL` | unset | token from an Enterprise install's bundled development IdP (no issuer) |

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
