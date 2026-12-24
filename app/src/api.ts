// The Super Matrix server's admin API (server/api). Every call but login and
// health carries the session token the root password was traded for.

export class ApiError extends Error {
  /** the error body, when the server sent JSON (a schema 400 lists {path, msg} problems in it) */
  constructor(public status: number, message: string, public body: any = null) {
    super(message);
  }
}

/** How long an API call may take before it's given up on. */
const REQUEST_TIMEOUT_MS = 15_000;

/**
 * Calls the API. body goes as JSON, or as is with a contentType (a schema
 * document). Answers parse as JSON, or come back as text with asText.
 */
export async function request<T>(
  server: string,
  method: string,
  path: string,
  token: string | null,
  body?: unknown,
  opts: {contentType?: string; headers?: Record<string, string>; asText?: boolean} = {},
): Promise<T> {
  // A request that never answers (a dead connection, an unreachable server)
  // fails after a while instead of holding everything waiting on it forever.
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), REQUEST_TIMEOUT_MS);
  let res: Response;
  let text: string;
  try {
    res = await fetch(server + path, {
      method,
      headers: {
        ...(token ? {Authorization: `Bearer ${token}`} : {}),
        ...(body !== undefined ? {'Content-Type': opts.contentType ?? 'application/json'} : {}),
        ...opts.headers,
      },
      body: body === undefined ? undefined : opts.contentType ? String(body) : JSON.stringify(body),
      signal: abort.signal,
    });
    text = await res.text();
  } catch (e) {
    if (abort.signal.aborted) throw new ApiError(0, `${server.replace(/^https?:\/\//, '')} didn't answer`);
    throw new ApiError(0, `Can't reach ${server.replace(/^https?:\/\//, '')}`);
  } finally {
    clearTimeout(timer);
  }
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // not JSON
  }
  if (!res.ok) {
    throw new ApiError(res.status, json?.error ?? `HTTP ${res.status}`, json);
  }
  if (opts.asText) return text as T;
  return json as T;
}

// ---- types (server/api/*.go DTOs) ----

export type AuthMode = 'none' | 'login' | 'otp' | 'basic' | 'token';
export type CertStatus = 'pending' | 'ok' | 'error' | 'off';
/** What the target speaks: http(s) is proxied, ssh is reached with the supermatrix CLI or the browser shell. */
export type Protocol = 'http' | 'https' | 'ssh';

export interface ServerInfo {
  adminHost: string;
  tls: boolean;
  version: string;
  serverUrl: string;
  /** where relays reach QUIC; null when the server has it off */
  quic: {addr: string; serverName: string; pin?: string} | null;
  /** whether email-code deployments can send codes (SMTP configured) */
  smtp: boolean;
  /** ports public bridges may use, e.g. "20000-20100,3478"; "" when public bridges are off */
  publicPorts: string;
  /** what the server supports beyond the base API, e.g. "email-groups"; missing from older servers */
  features?: string[];
  /** schema document versions the server reads; missing before schemas */
  schemaVersions?: {min: number; current: number};
}

export type Transport = 'quic' | 'websocket';

export interface Relay {
  id: string;
  name: string;
  /** friendly ID config files name it by; missing from servers before slugs */
  slug?: string;
  createdAt: string;
  lastSeenAt: string | null;
  lastIp: string;
  version: string;
  hostname: string;
  online: boolean;
  deployments: number;
  /** how it last connected, and (on the WebSocket) why not QUIC */
  transport: Transport | '';
  fallback: string;
  /** whether the relay can manage its own deployments (CLI on its machine) */
  manageDeployments: boolean;
  /** what it said it supports when it last connected, e.g. "bridge-tcp" */
  features: string[];
  /** bridges that listen on it or lead to it */
  bridges: number;
  /** Nix services: may be applied here, whether it can run them (and why not), how many are, how many fail. Missing from older servers. */
  allowNixServices?: boolean;
  nix?: NixReady;
  nixServices?: number;
  nixFailing?: number;
  /** whether the relay can define Nix services and run them on itself with its token */
  manageNixServices?: boolean;
}

/** A name deployments live on: "*.example.com" (each gets a subdomain) or an exact host like "status.foo.org". */
export interface Domain {
  id: string;
  /** without the "*." */
  name: string;
  wildcard: boolean;
  /** "*.example.com" or "status.foo.org" */
  label: string;
  deployments: number;
  /** public bridges named on it */
  bridges: number;
  createdAt: string;
  managed?: Managed | null;
}

/** Whether a domain resolves to this server (compared with the admin host). */
export interface DomainDns {
  ok: boolean;
  /** the name that was looked up (a random one under a wildcard) */
  probe: string;
  addresses: string[];
  expected: string[];
  detail: string;
}

export interface DeploymentToken {
  id: string;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
  /** null never expires */
  expiresAt: string | null;
}

export interface PathRule {
  id: string;
  /** "/secret" matches "/secret" and "/secret/x", not "/secretly" */
  pathPrefix: string;
  ipAllowlist: string[];
  createdAt: string;
  updatedAt: string;
  managed?: Managed | null;
}

/** A create or update; missing fields stay as they are on update. */
export interface PathRuleInput {
  pathPrefix?: string;
  ipAllowlist?: string[];
}

export interface Deployment {
  id: string;
  relayId: string;
  domainId: string;
  subdomain: string;
  host: string;
  url: string;
  protocol: Protocol;
  targetHost: string;
  targetPort: number;
  tlsSkipVerify: boolean;
  sni: string;
  preserveHost: boolean;
  enabled: boolean;
  authMode: AuthMode;
  hasLoginPassword: boolean;
  allowRootLogin: boolean;
  sessionTtlS: number;
  basicUser: string;
  hasBasicPassword: boolean;
  /** who can get an email code (otp mode) */
  otpEmails: string[];
  /** IDs of the email groups the sign-in list includes; missing from servers before email groups */
  emailGroups?: string[];
  ipAllowlist: string[];
  /** IDs of the IP groups the allow list includes */
  ipGroups: string[];
  /** ssh only: the CLI proxy and the browser shell, the username the shell suggests */
  sshCli: boolean;
  sshShell: boolean;
  sshUser: string;
  /** the target's host key (SHA256:…), saved the first time the shell connects; "" until then */
  sshHostKey: string;
  /** caps requests from a single client address */
  rateLimitEnabled: boolean;
  rateLimitRequests: number;
  /** the window's length in seconds: 60 = per minute, 1 = per second */
  rateLimitPeriodS: number;
  /** extra requests allowed in a short 1s burst on top of the sustained rate; 0 = none */
  rateLimitBurst: number;
  certStatus: CertStatus;
  certExpiresAt: string | null;
  certError: string;
  tokens: DeploymentToken[];
  pathRules: PathRule[];
  createdAt: string;
  updatedAt: string;
  managed?: Managed | null;
}

/** A create or update. Passwords are only sent when set ("" clears one). */
export interface DeploymentInput {
  relayId?: string;
  domainId?: string;
  subdomain?: string;
  protocol?: Protocol;
  targetHost?: string;
  targetPort?: number;
  tlsSkipVerify?: boolean;
  sni?: string;
  preserveHost?: boolean;
  enabled?: boolean;
  authMode?: AuthMode;
  loginPassword?: string;
  allowRootLogin?: boolean;
  sessionTtlS?: number;
  basicUser?: string;
  basicPassword?: string;
  otpEmails?: string[];
  /** replaces the email groups the sign-in list includes, by ID */
  emailGroups?: string[];
  ipAllowlist?: string[];
  /** replaces the IP groups the allow list includes, by ID */
  ipGroups?: string[];
  sshCli?: boolean;
  sshShell?: boolean;
  sshUser?: string;
  /** only "": forget the saved host key so the next one is trusted */
  sshHostKey?: '';
  rateLimitEnabled?: boolean;
  rateLimitRequests?: number;
  rateLimitPeriodS?: number;
  rateLimitBurst?: number;
}

/** A connected relay's live state (/v1/status, and the WebSocket). */
export interface RelayState {
  online: boolean;
  connectedAt: string;
  remote: string;
  version: string;
  hostname: string;
  /** deployment id → "ok" or why the relay can't reach its target */
  health: Record<string, string>;
  transport: Transport;
  /** why it isn't on QUIC, when it's on the WebSocket */
  fallback?: string;
  /** smoothed round-trip time; 0 until measured */
  rttMs: number;
  bytesSent: number;
  bytesReceived: number;
  /** QUIC only */
  packetsLost: number;
  /** upstream connections open through it now (pooled ones included) */
  streams: number;
  /** what it supports beyond deployments, e.g. "bridge-tcp" */
  features?: string[];
}

export type BridgeProtocol = 'tcp' | 'udp';

/**
 * A TCP or UDP port that leads to targetHost:targetPort on toRelay's network.
 * It listens on fromRelay's machine, or (public) on the server itself.
 */
export interface Bridge {
  id: string;
  name: string;
  /** friendly ID config files name it by; missing from servers before slugs */
  slug?: string;
  protocol: BridgeProtocol;
  enabled: boolean;
  public: boolean;
  /** host:port people reach a public bridge on; "" otherwise */
  publicAddress: string;
  /** "" for a public bridge */
  fromRelayId: string;
  listenHost: string;
  listenPort: number;
  toRelayId: string;
  targetHost: string;
  targetPort: number;
  /** how long a quiet UDP sender keeps its flow */
  udpIdleS: number;
  /** public bridges only */
  ipAllowlist: string[];
  /** public bridges only: IDs of the IP groups the allow list includes */
  ipGroups: string[];
  /** public bridges: the domain and label of its DNS name, and the name itself ("" for none) */
  domainId: string;
  subdomain: string;
  host: string;
  /** public TCP bridges with a DNS name: the server terminates TLS for host; missing from older servers */
  tls?: boolean;
  /** public bridges: how many ports, from listenPort and targetPort up; missing from older servers (one) */
  portCount?: number;
  /** why a public bridge's port couldn't be bound; "" when it's fine */
  listenError: string;
  createdAt: string;
  updatedAt: string;
  managed?: Managed | null;
}

export interface BridgeInput {
  name?: string;
  /** left out to keep the current one (or, on create, have one made from the name) */
  slug?: string;
  protocol?: BridgeProtocol;
  enabled?: boolean;
  public?: boolean;
  fromRelayId?: string;
  listenHost?: string;
  listenPort?: number;
  toRelayId?: string;
  targetHost?: string;
  targetPort?: number;
  udpIdleS?: number;
  ipAllowlist?: string[];
  ipGroups?: string[];
  /** public bridges: "" for no DNS name */
  domainId?: string;
  subdomain?: string;
  /** public TCP bridges with a DNS name: terminate TLS on the server */
  tls?: boolean;
  /** public bridges: carry this many ports */
  portCount?: number;
}

/** A named set of addresses and CIDR ranges that allow lists include by reference. */
export interface IPGroup {
  id: string;
  name: string;
  /** normalized CIDRs (a bare address comes back as /32 or /128) */
  entries: string[];
  /** how many deployments and public bridges include it */
  deployments: number;
  bridges: number;
  createdAt: string;
  updatedAt: string;
  managed?: Managed | null;
}

export interface IPGroupInput {
  name?: string;
  entries?: string[];
}

/** A named list of email addresses (and *@domain wildcards) that email-code sign-in lists include by reference. */
export interface EmailGroup {
  id: string;
  name: string;
  /** normalized, lowercased addresses */
  entries: string[];
  /** how many deployments include it */
  deployments: number;
  createdAt: string;
  updatedAt: string;
  managed?: Managed | null;
}

export interface EmailGroupInput {
  name?: string;
  entries?: string[];
}

/**
 * What a schema manages of a resource (null or missing: nothing). Field
 * names are the schema document's (target_host, ip_allowlist …).
 */
export interface Managed {
  revision: number;
  /** values only the schema sets; "path_rules" is the whole list of path rules */
  fields: string[];
  /** per list the app may add to: the schema's own entries, which can't be removed */
  entries: Record<string, string[]>;
}

/** A long-lived token (sma_…) for automation, like CI applying a schema. */
export interface ApiToken {
  id: string;
  name: string;
  scope: string;
  createdAt: string;
  lastUsedAt: string | null;
}

/** Override mode: schema-managed values can be edited by hand until `until`. */
export interface OverrideState {
  on: boolean;
  until: string | null;
  /** seconds until override ends, by the server (older servers leave it out) */
  secondsLeft?: number;
  /** set by the app as the status arrives: when it ends by this device's clock, in ms */
  endsAt?: number;
}

export interface SchemaStatus {
  /** 0: no schema has been applied */
  revision: number;
  appliedAt: string | null;
  /** "admin" or "token:<name>" */
  appliedBy: string;
  docHash: string;
  /** collections the schema lists in full: nothing can be added to them here */
  strict: string[];
  override: OverrideState;
  versions: {min: number; current: number};
}

export interface SchemaChange {
  field: string;
  from: unknown;
  to: unknown;
}

export interface SchemaOp {
  /** adopt: an existing resource the schema takes charge of */
  action: 'create' | 'update' | 'delete' | 'adopt';
  kind: 'domain' | 'ip_group' | 'email_group' | 'deployment' | 'path_rule' | 'bridge' | 'nix_service' | 'applied_nix_service';
  key: string;
  changes?: SchemaChange[];
  /** changed outside the schema (override mode) since this document was applied */
  drift?: boolean;
}

export interface SchemaPlan {
  ops: SchemaOp[];
  /** applying would do something (ops, or a document that manages things differently) */
  changed: boolean;
  creates: number;
  updates: number;
  deletes: number;
  planHash: string;
  baseRevision: number;
  docVersion: number;
  /** what applying goes ahead with that won't work yet (a relay that can't run Nix services now); missing from older servers */
  warnings?: SchemaProblem[];
}

/** One problem with a schema document. */
export interface SchemaProblem {
  path: string;
  msg: string;
}

/** /v1/status: each online relay's live state, and each public bridge's listen status on the server. */
export interface LiveStatus {
  relays: Record<string, RelayState>;
  public?: Record<string, string>;
}

// ---- endpoints ----

export const api = {
  health: async (server: string): Promise<boolean> => {
    try {
      const res = await fetch(server + '/health');
      const j = await res.json();
      return res.ok && j?.app === 'supermatrix';
    } catch {
      return false;
    }
  },
  login: (server: string, password: string) => request<{token: string; expiresAt: string}>(server, 'POST', '/v1/login', null, {password}),
  logout: (server: string, token: string) => request<void>(server, 'POST', '/v1/logout', token),
  info: (server: string, token: string) => request<ServerInfo>(server, 'GET', '/v1/info', token),
  status: (server: string, token: string) => request<LiveStatus>(server, 'GET', '/v1/status', token),

  relays: (server: string, token: string) => request<Relay[]>(server, 'GET', '/v1/relays', token),
  createRelay: (server: string, token: string, name: string) =>
    request<{relay: Relay; token: string}>(server, 'POST', '/v1/relays', token, {name}),
  renameRelay: (server: string, token: string, id: string, name: string) =>
    request<Relay>(server, 'PATCH', `/v1/relays/${id}`, token, {name}),
  setRelaySlug: (server: string, token: string, id: string, slug: string) =>
    request<Relay>(server, 'PATCH', `/v1/relays/${id}`, token, {slug}),
  setRelayManage: (server: string, token: string, id: string, manageDeployments: boolean) =>
    request<Relay>(server, 'PATCH', `/v1/relays/${id}`, token, {manageDeployments}),
  deleteRelay: (server: string, token: string, id: string) => request<void>(server, 'DELETE', `/v1/relays/${id}`, token),
  rotateRelay: (server: string, token: string, id: string) => request<{token: string}>(server, 'POST', `/v1/relays/${id}/rotate`, token),

  domains: (server: string, token: string) => request<Domain[]>(server, 'GET', '/v1/domains', token),
  createDomain: (server: string, token: string, name: string) => request<Domain>(server, 'POST', '/v1/domains', token, {name}),
  deleteDomain: (server: string, token: string, id: string) => request<void>(server, 'DELETE', `/v1/domains/${id}`, token),
  domainDns: (server: string, token: string, id: string) => request<DomainDns>(server, 'GET', `/v1/domains/${id}/dns`, token),

  deployments: (server: string, token: string) => request<Deployment[]>(server, 'GET', '/v1/deployments', token),
  createDeployment: (server: string, token: string, d: DeploymentInput) => request<Deployment>(server, 'POST', '/v1/deployments', token, d),
  updateDeployment: (server: string, token: string, id: string, d: DeploymentInput) =>
    request<Deployment>(server, 'PATCH', `/v1/deployments/${id}`, token, d),
  deleteDeployment: (server: string, token: string, id: string) => request<void>(server, 'DELETE', `/v1/deployments/${id}`, token),
  createToken: (server: string, token: string, id: string, name: string, expiresInS: number) =>
    request<{id: string; name: string; token: string; expiresAt: string | null}>(server, 'POST', `/v1/deployments/${id}/tokens`, token, {
      name,
      expiresInS,
    }),
  deleteToken: (server: string, token: string, id: string, tid: string) =>
    request<void>(server, 'DELETE', `/v1/deployments/${id}/tokens/${tid}`, token),
  createPathRule: (server: string, token: string, id: string, r: PathRuleInput) =>
    request<PathRule>(server, 'POST', `/v1/deployments/${id}/path-rules`, token, r),
  updatePathRule: (server: string, token: string, id: string, rid: string, r: PathRuleInput) =>
    request<PathRule>(server, 'PATCH', `/v1/deployments/${id}/path-rules/${rid}`, token, r),
  deletePathRule: (server: string, token: string, id: string, rid: string) =>
    request<void>(server, 'DELETE', `/v1/deployments/${id}/path-rules/${rid}`, token),

  ipGroups: (server: string, token: string) => request<IPGroup[]>(server, 'GET', '/v1/ip-groups', token),
  createIPGroup: (server: string, token: string, g: IPGroupInput) => request<IPGroup>(server, 'POST', '/v1/ip-groups', token, g),
  updateIPGroup: (server: string, token: string, id: string, g: IPGroupInput) =>
    request<IPGroup>(server, 'PATCH', `/v1/ip-groups/${id}`, token, g),
  deleteIPGroup: (server: string, token: string, id: string) => request<void>(server, 'DELETE', `/v1/ip-groups/${id}`, token),
  emailGroups: (server: string, token: string) => request<EmailGroup[]>(server, 'GET', '/v1/email-groups', token),
  createEmailGroup: (server: string, token: string, g: EmailGroupInput) =>
    request<EmailGroup>(server, 'POST', '/v1/email-groups', token, g),
  updateEmailGroup: (server: string, token: string, id: string, g: EmailGroupInput) =>
    request<EmailGroup>(server, 'PATCH', `/v1/email-groups/${id}`, token, g),
  deleteEmailGroup: (server: string, token: string, id: string) =>
    request<void>(server, 'DELETE', `/v1/email-groups/${id}`, token),

  bridges: (server: string, token: string) => request<Bridge[]>(server, 'GET', '/v1/bridges', token),
  createBridge: (server: string, token: string, b: BridgeInput) => request<Bridge>(server, 'POST', '/v1/bridges', token, b),
  updateBridge: (server: string, token: string, id: string, b: BridgeInput) =>
    request<Bridge>(server, 'PATCH', `/v1/bridges/${id}`, token, b),
  deleteBridge: (server: string, token: string, id: string) => request<void>(server, 'DELETE', `/v1/bridges/${id}`, token),
  bridgeDns: (server: string, token: string, id: string) => request<DomainDns>(server, 'GET', `/v1/bridges/${id}/dns`, token),

  apiTokens: (server: string, token: string) => request<ApiToken[]>(server, 'GET', '/v1/api-tokens', token),
  createApiToken: (server: string, token: string, name: string) =>
    request<{apiToken: ApiToken; token: string}>(server, 'POST', '/v1/api-tokens', token, {name, scope: 'schema'}),
  deleteApiToken: (server: string, token: string, id: string) => request<void>(server, 'DELETE', `/v1/api-tokens/${id}`, token),
  setOverride: (server: string, token: string, on: boolean, minutes?: number) =>
    request<OverrideState>(server, 'PUT', '/v1/settings/schema-override', token, {on, minutes}),

  schemaStatus: (server: string, token: string) => request<SchemaStatus>(server, 'GET', '/v1/schema', token),
  schemaPlan: (server: string, token: string, doc: string) =>
    request<SchemaPlan>(server, 'POST', '/v1/schema/plan', token, doc, {contentType: 'application/yaml'}),
  schemaApply: (server: string, token: string, doc: string, planHash: string) =>
    request<{applied: boolean; revision: number; plan: SchemaPlan}>(server, 'POST', '/v1/schema/apply', token, doc, {
      contentType: 'application/yaml',
      headers: {'X-Plan-Hash': planHash},
    }),
  /** applied: the last applied document as sent; else the server's state in full */
  schemaExport: (server: string, token: string, applied: boolean) =>
    request<string>(server, 'GET', `/v1/schema/export${applied ? '?source=applied' : ''}`, token, undefined, {asText: true}),
};

// ---- Nix services ----

/** The Nix agent's check of a relay's machine. */
export interface NixHost {
  ok: boolean;
  version: string;
  flakes: boolean;
  daemon: boolean;
  systemd: boolean;
  /** e.g. x86_64-linux */
  system: string;
  error?: string;
  checkedAt: string;
}

/**
 * Whether a relay can run Nix services. step is the first check it fails
 * (update: its relay is too old; agent: no Nix agent on its machine; host:
 * the machine can't run them; allow: not turned on here), reason what to do.
 */
export interface NixReady {
  supported: boolean;
  agent: boolean;
  host: NixHost | null;
  allowed: boolean;
  ready: boolean;
  step: '' | 'update' | 'agent' | 'host' | 'allow';
  reason: string;
}

export type NixRun = 'package' | 'app' | 'devshell';
export type NixRestart = 'always' | 'on-failure' | 'no';
export type NixPhase =
  | 'pending'
  | 'preparing'
  | 'building'
  | 'starting'
  | 'running'
  | 'stopping'
  | 'stopped'
  | 'missing-env'
  | 'build-failed'
  | 'start-failed'
  | 'crashed'
  | 'crash-loop'
  | 'tearing-down'
  | 'removed'
  | 'removed-with-errors';

export interface NixProgress {
  step: 'evaluating' | 'fetching' | 'downloading' | 'building' | 'copying' | string;
  built: number;
  toBuild: number;
  downloaded: number;
  toDownload: number;
  current?: string;
  elapsedS: number;
}

/** A Nix service on one relay. */
export interface AppliedNixService {
  id: string;
  /** "" once the service itself is deleted (while this one is torn down) */
  nixServiceId: string;
  relayId: string;
  relaySlug: string;
  relayName: string;
  slug: string;
  desired: 'running' | 'stopped';
  /** merged over the service's env on this relay */
  env: Record<string, string>;
  removing: boolean;
  phase: NixPhase;
  phaseSince: string;
  failing: boolean;
  /** the store path running now ("" for none), and the one before it */
  serving: string;
  previous: string;
  lastError: string;
  missingEnv: string[];
  restarts: number;
  /** while building */
  progress: NixProgress | null;
  /** what's serving was built from the current definition */
  upToDate: boolean;
  online: boolean;
  managed?: Managed | null;
}

/** A flake, with its files inline, and how to run it. */
export interface NixService {
  id: string;
  slug: string;
  name: string;
  run: NixRun;
  attr: string;
  command: string[];
  env: Record<string, string>;
  relayEnv: string[];
  restart: NixRestart;
  removeState: boolean;
  /** flake.nix and the others, by path (not flake.lock) */
  files: Record<string, string>;
  /** "" until a relay makes one */
  flakeLock: string;
  /** given, rather than made by a relay */
  lockPinned: boolean;
  /** a flake.lock a relay (pendingLockFrom, its name) made, waiting for you; "" for none */
  pendingLock?: string;
  pendingLockFrom?: string;
  createdAt: string;
  updatedAt: string;
  applied: AppliedNixService[];
  managed?: Managed | null;
}

export interface NixServiceInput {
  name?: string;
  slug?: string;
  run?: NixRun;
  attr?: string;
  command?: string[];
  env?: Record<string, string>;
  relayEnv?: string[];
  restart?: NixRestart;
  removeState?: boolean;
  files?: Record<string, string>;
  /** pins the lock; "" unpins it (the next build makes a fresh one) */
  flakeLock?: string;
}

export interface AppliedInput {
  relayId?: string;
  desired?: 'running' | 'stopped';
  env?: Record<string, string>;
}

export interface NixEvent {
  id: number;
  at: string;
  kind: string;
  message: string;
  /** the tail of a failure's log */
  log: string;
}

export const nixApi = {
  services: (server: string, token: string) => request<NixService[]>(server, 'GET', '/v1/nix-services', token),
  create: (server: string, token: string, s: NixServiceInput) => request<NixService>(server, 'POST', '/v1/nix-services', token, s),
  update: (server: string, token: string, id: string, s: NixServiceInput) =>
    request<NixService>(server, 'PATCH', `/v1/nix-services/${id}`, token, s),
  remove: (server: string, token: string, id: string) => request<void>(server, 'DELETE', `/v1/nix-services/${id}`, token),
  relock: (server: string, token: string, id: string) => request<NixService>(server, 'POST', `/v1/nix-services/${id}/relock`, token),
  apply: (server: string, token: string, id: string, a: AppliedInput) =>
    request<AppliedNixService>(server, 'POST', `/v1/nix-services/${id}/applied`, token, a),
  applied: (server: string, token: string) => request<AppliedNixService[]>(server, 'GET', '/v1/applied-nix-services', token),
  updateApplied: (server: string, token: string, aid: string, a: AppliedInput) =>
    request<AppliedNixService>(server, 'PATCH', `/v1/applied-nix-services/${aid}`, token, a),
  removeApplied: (server: string, token: string, aid: string) =>
    request<void>(server, 'DELETE', `/v1/applied-nix-services/${aid}`, token),
  action: (server: string, token: string, aid: string, action: 'restart' | 'rebuild' | 'rollback') =>
    request<void>(server, 'POST', `/v1/applied-nix-services/${aid}/${action}`, token),
  events: (server: string, token: string, aid: string) =>
    request<NixEvent[]>(server, 'GET', `/v1/applied-nix-services/${aid}/events`, token),
  /** the journal's last lines, or (build) the last build's whole log */
  logs: (server: string, token: string, aid: string, build: boolean) =>
    request<string>(server, 'GET', `/v1/applied-nix-services/${aid}/logs?${build ? 'build=1' : 'lines=300'}`, token, undefined, {asText: true}),
  /** accept (or turn down) a relay's pending flake.lock */
  decideLock: (server: string, token: string, id: string, accept: boolean) =>
    request<NixService>(server, 'POST', `/v1/nix-services/${id}/lock`, token, {accept}),
  setRelayManageNix: (server: string, token: string, id: string, manageNixServices: boolean) =>
    request<Relay>(server, 'PATCH', `/v1/relays/${id}`, token, {manageNixServices}),
  setRelayNix: (server: string, token: string, id: string, allowNixServices: boolean) =>
    request<Relay>(server, 'PATCH', `/v1/relays/${id}`, token, {allowNixServices}),
};
