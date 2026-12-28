import {
  AdminWebsocket,
  AppWebsocket,
  CellType,
  HolochainError,
  SignalType,
  getSigningCredentials,
  type ActionHash,
  type AgentPubKey,
  type CellId,
} from "@holochain/client";

const ORIGIN = "telegram-bridge";

/** Timestamps are microseconds since the Unix epoch. */
export type NoteRef = { action_hash: ActionHash; timestamp: number };
export type NoteView = { text: string; author: AgentPubKey; timestamp: number };

/** Errors that mean the connection is gone, rather than that a call was refused. */
const CONNECTION_ERRORS = new Set([
  "ConnectionError",
  "InvalidTokenError",
  "WebsocketClosedError",
  "ClientClosedWithPendingRequests",
]);

/** Calls one zome of an installed app, reconnecting when the conductor restarts. */
export class ZomeClient<Fn extends string> {
  private connection: Promise<AppWebsocket> | undefined;

  constructor(
    private readonly adminPort: number,
    private readonly appId: string,
    private readonly role: string,
    private readonly zome: string,
    private readonly functions: readonly Fn[],
    private readonly onSignal: (type: string | undefined) => void = () => {},
  ) {}

  async call<T>(fn_name: Fn, payload: unknown): Promise<T> {
    const app = await this.connected();
    try {
      return (await app.callZome({ role_name: this.role, zome_name: this.zome, fn_name, payload })) as T;
    } catch (err) {
      // Not retried here: a create whose reply was lost may still have been committed.
      if (err instanceof HolochainError && CONNECTION_ERRORS.has(err.name)) this.connection = undefined;
      throw err;
    }
  }

  private connected(): Promise<AppWebsocket> {
    this.connection ??= this.connect().catch((err) => {
      this.connection = undefined;
      throw err;
    });
    return this.connection;
  }

  private async connect(): Promise<AppWebsocket> {
    // The conductor rejects connections that don't send an Origin header, and Node sends none by default.
    const wsClientOptions = { origin: ORIGIN };
    const admin = await AdminWebsocket.connect({
      url: new URL(`ws://127.0.0.1:${this.adminPort}`),
      wsClientOptions,
    });
    try {
      const { token } = await admin.issueAppAuthenticationToken({ installed_app_id: this.appId });
      const app = await AppWebsocket.connect({
        url: new URL(`ws://127.0.0.1:${await this.appPort(admin)}`),
        wsClientOptions,
        token,
      });

      const cell = (await app.appInfo())?.cell_info[this.role]?.find((c) => c.type === CellType.Provisioned);
      if (cell?.type !== CellType.Provisioned) throw new Error(`App "${this.appId}" has no "${this.role}" cell`);
      await this.authorize(admin, cell.value.cell_id);

      app.on("signal", (signal) => {
        if (signal.type !== SignalType.App) return;
        this.onSignal((signal.value.payload as { type?: string } | null)?.type);
      });
      return app;
    } finally {
      await admin.client.close();
    }
  }

  /** Reuses a suitable app port, because every attached port persists in the conductor. */
  private async appPort(admin: AdminWebsocket): Promise<number> {
    const existing = (await admin.listAppInterfaces()).find(
      (i) =>
        (!i.installed_app_id || i.installed_app_id === this.appId) &&
        (i.allowed_origins === "*" || i.allowed_origins.split(",").includes(ORIGIN)),
    );
    if (existing) return existing.port;
    const { port } = await admin.attachAppInterface({ allowed_origins: ORIGIN, installed_app_id: this.appId });
    return port;
  }

  /** Each authorisation writes to the source chain, so do it once per run, for these functions only. */
  private async authorize(admin: AdminWebsocket, cellId: CellId): Promise<void> {
    if (getSigningCredentials(cellId)) return;
    await admin.authorizeSigningCredentials(cellId, {
      type: "listed",
      value: this.functions.map((fn): [string, string] => [this.zome, fn]),
    });
  }
}

/** Talks to the notes hApp. */
export class Notes {
  private readonly client;

  constructor(adminPort: number, appId: string, onNoteCreated: () => void) {
    this.client = new ZomeClient(
      adminPort,
      appId,
      "notes",
      "notes",
      ["create_note", "list_notes", "get_note"],
      (type) => type === "NoteCreated" && onNoteCreated(),
    );
  }

  create(text: string): Promise<ActionHash> {
    return this.client.call("create_note", text);
  }

  list(): Promise<NoteRef[]> {
    return this.client.call("list_notes", null);
  }

  /** `null` when the note hasn't reached this node yet. */
  get(hash: ActionHash): Promise<NoteView | null> {
    return this.client.call("get_note", hash);
  }
}
