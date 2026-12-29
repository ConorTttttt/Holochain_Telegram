/**
 * Runs Holo Web Conductor inside an ordinary page, using its own modules unchanged.
 * It drives HWC's single-worker mode (written for Firefox), which needs no
 * SharedArrayBuffer and so no special headers. That matters inside Telegram.
 */
import { FirefoxDirectExecutor } from "@hwc/extension/background/firefox-direct-executor";
import { getHappContextManager } from "@hwc/extension/lib/happ-context-manager";
import { getHappContextStorage } from "@hwc/extension/lib/happ-context-storage";
import { getPermissionManager } from "@hwc/extension/lib/permissions";
import { EncryptedKeyStorage, createKeyStorage, createLairClient, type LairClient } from "@holo-host/lair";
import { PublishStatus, PublishTracker, extractEd25519PubKey, toUint8Array, type HappContext } from "@hwc/core";
import { decodeHashFromBase64, encodeHashToBase64 } from "@holochain/client";
import { decode, encode } from "@msgpack/msgpack";
import { gzip, ungzip } from "pako";

/** The 32-byte signing key inside a Holochain agent key. */
export const rawKey = (agent: string) => extractEd25519PubKey(decodeHashFromBase64(agent) as never) as Uint8Array;

/** This device's identity, before any app is installed. */
export class Keys {
  private constructor(
    readonly lair: LairClient,
    private readonly tag: string,
  ) {}

  static async open(keyLock: Uint8Array, network: string): Promise<Keys> {
    const storage = new EncryptedKeyStorage(await createKeyStorage());
    await storage.init();
    storage.setMasterKey(keyLock);
    return new Keys(await createLairClient(storage), `${domainOf(network)}:agent`);
  }

  async exists(): Promise<boolean> {
    return (await this.lair.getEntry(this.tag)) !== null;
  }

  async create(): Promise<void> {
    await this.lair.newSeed(this.tag, true);
  }

  phrase(): Promise<string> {
    return this.lair.exportSeedAsMnemonic(this.tag);
  }

  async restore(phrase: string): Promise<void> {
    await this.lair.importSeedFromMnemonic(phrase, this.tag, true);
  }

  async forget(): Promise<void> {
    await this.lair.deleteEntry(this.tag);
  }
}

/** Each network gets its own identity, so a new network never reuses an old history. */
const domainOf = (network: string) => `${location.origin}#${network}`;

type OutgoingSignals = { dnaHash: number[]; signals: { target_agent: number[]; zome_call_params: number[] }[] };

/** Adds what HWC's own executor is missing: after a reconnect, it retries with the expired session. */
class Executor extends FirefoxDirectExecutor {
  onLocalSignal: (dna: string, signal: unknown) => void = () => {};
  onRemoteSignal: (dna: string, to: string, signal: unknown) => void = () => {};

  constructor() {
    super();
    // HWC would hand these to the gateway, which drops them if the other person is in a page too
    const outgoing = this as unknown as { handleSendRemoteSignals(data: OutgoingSignals): void };
    outgoing.handleSendRemoteSignals = ({ dnaHash, signals }) => {
      const dna = encodeHashToBase64(new Uint8Array(dnaHash));
      for (const { target_agent, zome_call_params } of signals) {
        const { payload } = decode(new Uint8Array(zome_call_params)) as { payload: Uint8Array };
        this.onRemoteSignal(dna, encodeHashToBase64(new Uint8Array(target_agent)), decode(payload));
      }
    };
  }

  async publishAgain(dna: Uint8Array): Promise<void> {
    if (!this.publishService || !this.wsService?.isAuthenticated()) return;
    if (this.sessionToken) this.publishService.setSessionToken(this.sessionToken);
    await this.publishService.retryFailed(dna as never);
  }

  async canFind(dna: string, address: string): Promise<boolean> {
    try {
      const response = await fetch(`${this.linkerUrl}/dht/${dna}/record/${address}`, {
        headers: this.sessionToken ? { authorization: `Bearer ${this.sessionToken}` } : {},
        signal: AbortSignal.timeout(2500),
      });
      return response.ok && (await response.json()) !== null;
    } catch {
      return false;
    }
  }

  async unpublished(): Promise<number> {
    const counts = await PublishTracker.getInstance().getStatusCounts();
    return counts[PublishStatus.Pending] + counts[PublishStatus.InFlight] + counts[PublishStatus.Failed];
  }
}

/** One network this identity takes part in. */
export class Cell {
  readonly agent: string;
  readonly dna: string;

  constructor(
    private readonly executor: Executor,
    private readonly context: HappContext,
    private readonly zome: string,
  ) {
    this.agent = encodeHashToBase64(toUint8Array(context.agentPubKey));
    this.dna = encodeHashToBase64(toUint8Array(context.dnas[0]!.hash));
  }

  register(): Promise<void> {
    return this.executor.registerAgent(this.dna, this.agent);
  }

  /** `from` is whoever the zome should see as the caller. Only pass someone else's key if they've proved it's theirs. */
  async call<T>(fn: string, payload: unknown, from = this.agent): Promise<T> {
    const { result, signals } = await this.executor.executeZomeCall(this.context.id, {
      cellId: [decodeHashFromBase64(this.dna), decodeHashFromBase64(this.agent)],
      zome: this.zome,
      fn,
      payload: encode(payload),
      provenance: decodeHashFromBase64(from),
    } as never);
    for (const { signal } of (signals ?? []) as { signal: ArrayLike<number> }[]) {
      this.executor.onLocalSignal(this.dna, decode(Uint8Array.from(signal)));
    }
    return result as T;
  }

  /** Rebuilds this identity's history from the network. Returns false if there wasn't any. */
  async recover(): Promise<boolean> {
    const result = await this.executor.recoverChain(
      this.context.id,
      [Array.from(decodeHashFromBase64(this.dna))],
      Array.from(decodeHashFromBase64(this.agent)),
    );
    if (result.errors.length || result.failedCount) {
      throw new Error(`Your history couldn't be rebuilt completely. ${result.errors[0] ?? ""}`);
    }
    return result.recoveredCount > 0;
  }

  /**
   * Waits until the gateway can find `address`, which must be on this network. Just after joining,
   * the gateway doesn't know anyone there yet, and its first question often goes unanswered. The
   * app's own requests would freeze everything else for half a minute then, so this goes first.
   */
  async reach(address: string): Promise<void> {
    for (const end = Date.now() + 90_000; Date.now() < end; await new Promise((done) => setTimeout(done, 400))) {
      if (await this.executor.canFind(this.dna, address)) return;
    }
    throw new Error("Connection problem: the network didn't answer");
  }

  /** Frees the space the app takes up here. The history stays, so it can be opened again. */
  async forget(): Promise<void> {
    const storage = getHappContextStorage();
    await storage.deleteContext(this.context.id);
    await storage.deleteDnaWasm(toUint8Array(this.context.dnas[0]!.hash));
  }
}

export class Conductor extends Cell {
  private constructor(
    private readonly shared: { executor: Executor; happ: Uint8Array; zome: string; domain: string; keyTag: string },
    context: HappContext,
  ) {
    super(shared.executor, context, shared.zome);
  }

  static async start(
    happ: Uint8Array,
    zome: string,
    network: string,
    keyLock: Uint8Array,
    keys: Keys,
  ): Promise<Conductor> {
    let persistent = false;
    const executor = new Executor();
    // The patched worker announces which kind of storage it got (see build.mjs)
    addEventListener("hwc-storage", (event) => (persistent = (event as CustomEvent<boolean>).detail), { once: true });
    await executor.initialize();
    if (!persistent) {
      // Without lasting storage, the next visit would start a second history under the same
      // key, which Holochain treats as misconduct. An open second copy also causes this.
      throw new Error(
        "Can't use this device's storage. If the app is open somewhere else, close it there and try again.",
      );
    }
    await executor.sendMasterKeyToWorker(keyLock);

    // The manager normally opens its own, unencrypted key store
    (getHappContextManager() as unknown as { lairClient: LairClient }).lairClient = keys.lair;
    const domain = domainOf(network);
    const { context } = await install(domain, { happBundle: happ });

    executor.onSignRequest(async ({ agent_pubkey, message }) => {
      const key = extractEd25519PubKey(new Uint8Array(agent_pubkey) as never);
      const signature = await keys.lair.signByPubKey(key as never, new Uint8Array(message));
      return { success: true, signature: Array.from(signature) };
    });
    await executor.preloadSigningKey(extractEd25519PubKey(toUint8Array(context.agentPubKey) as never));
    return new Conductor({ executor, happ, zome, domain, keyTag: `${domain}:agent` }, context);
  }

  /** Joins another network running the same app, under the same identity. */
  async join(seed: string): Promise<{ cell: Cell; isNew: boolean }> {
    const { executor, zome, domain, keyTag } = this.shared;
    const bundle = decode(ungzip(this.shared.happ)) as {
      manifest: { roles: { dna: { modifiers?: Record<string, unknown> | null } }[] };
    };
    const { dna } = bundle.manifest.roles[0]!;
    dna.modifiers = { ...dna.modifiers, network_seed: seed };
    const { context, isNew } = await install(`${domain}#${seed}`, {
      happBundle: gzip(encode(bundle)),
      agentKeyTag: keyTag,
    });
    const cell = new Cell(executor, context, zome);
    await cell.register();
    return { cell, isNew };
  }

  /** Called with what the app's own code reports to its screen. */
  onLocalSignal(handler: (dna: string, signal: unknown) => void): void {
    this.shared.executor.onLocalSignal = handler;
  }

  /** Called when the app's own code wants to message someone else's. The gateway can't deliver these to a page. */
  onRemoteSignal(handler: (dna: string, to: string, signal: unknown) => void): void {
    this.shared.executor.onRemoteSignal = handler;
  }

  async connect(gateway: string): Promise<void> {
    await this.shared.executor.configureNetwork({ linkerUrl: gateway });
    await this.register();
  }

  async connected(): Promise<boolean> {
    const state = await this.shared.executor.getWebSocketState();
    return state.isConnected && state.authenticated && (state.registrations?.length ?? 0) > 0;
  }

  /** Sends anything the gateway hasn't accepted yet. */
  retryPublishing(dna = this.dna): Promise<void> {
    return this.shared.executor.publishAgain(decodeHashFromBase64(dna));
  }

  /** True once conductors have everything written here. */
  async allDelivered(): Promise<boolean> {
    return (await this.shared.executor.unpublished()) === 0;
  }

  /** Must finish before anything new is written. */
  async recoverHistory(): Promise<void> {
    if (!(await this.recover())) throw new Error("Your history couldn't be rebuilt. Nothing was found.");
  }
}

async function install(
  domain: string,
  request: { happBundle: Uint8Array; agentKeyTag?: string },
): Promise<{ context: HappContext; isNew: boolean }> {
  const manager = getHappContextManager();
  await getPermissionManager().grantPermission(domain);
  const existing = await manager.getContextForDomain(domain);
  return { context: existing ?? (await manager.installHapp(domain, request)), isNew: !existing };
}
