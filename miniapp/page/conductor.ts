/**
 * Runs Holo Web Conductor inside an ordinary page, using its own modules unchanged.
 * It drives HWC's single-worker mode (written for Firefox), which needs no
 * SharedArrayBuffer and so no special headers. That matters inside Telegram.
 */
import { FirefoxDirectExecutor } from "@hwc/extension/background/firefox-direct-executor";
import { getHappContextManager } from "@hwc/extension/lib/happ-context-manager";
import { getPermissionManager } from "@hwc/extension/lib/permissions";
import { EncryptedKeyStorage, createKeyStorage, createLairClient, type LairClient } from "@holo-host/lair";
import { PublishStatus, PublishTracker, extractEd25519PubKey, toUint8Array, type HappContext } from "@hwc/core";
import { decodeHashFromBase64, encodeHashToBase64 } from "@holochain/client";
import { encode } from "@msgpack/msgpack";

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

/** Adds what HWC's own executor is missing: after a reconnect, it retries with the expired session. */
class Executor extends FirefoxDirectExecutor {
  async publishAgain(dna: Uint8Array): Promise<void> {
    if (!this.publishService || !this.wsService?.isAuthenticated()) return;
    if (this.sessionToken) this.publishService.setSessionToken(this.sessionToken);
    await this.publishService.retryFailed(dna as never);
  }

  async unpublished(): Promise<number> {
    const counts = await PublishTracker.getInstance().getStatusCounts();
    return counts[PublishStatus.Pending] + counts[PublishStatus.InFlight] + counts[PublishStatus.Failed];
  }
}

export class Conductor {
  readonly agent: string;
  readonly dna: string;

  private constructor(
    private readonly executor: Executor,
    private readonly context: HappContext,
    private readonly zome: string,
  ) {
    this.agent = encodeHashToBase64(toUint8Array(context.agentPubKey));
    this.dna = encodeHashToBase64(toUint8Array(context.dnas[0]!.hash));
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

    const manager = getHappContextManager();
    // The manager normally opens its own, unencrypted key store
    (manager as unknown as { lairClient: LairClient }).lairClient = keys.lair;
    const domain = domainOf(network);
    await getPermissionManager().grantPermission(domain);
    const context =
      (await manager.getContextForDomain(domain)) ?? (await manager.installHapp(domain, { happBundle: happ }));

    executor.onSignRequest(async ({ agent_pubkey, message }) => {
      const key = extractEd25519PubKey(new Uint8Array(agent_pubkey) as never);
      const signature = await keys.lair.signByPubKey(key as never, new Uint8Array(message));
      return { success: true, signature: Array.from(signature) };
    });
    await executor.preloadSigningKey(extractEd25519PubKey(toUint8Array(context.agentPubKey) as never));
    return new Conductor(executor, context, zome);
  }

  async connect(gateway: string): Promise<void> {
    await this.executor.configureNetwork({ linkerUrl: gateway });
    await this.executor.registerAgent(this.dna, this.agent);
  }

  async connected(): Promise<boolean> {
    const state = await this.executor.getWebSocketState();
    return state.isConnected && state.authenticated && (state.registrations?.length ?? 0) > 0;
  }

  /** Sends anything the gateway hasn't accepted yet. */
  retryPublishing(): Promise<void> {
    return this.executor.publishAgain(decodeHashFromBase64(this.dna));
  }

  /** True once conductors have everything written here. */
  async allDelivered(): Promise<boolean> {
    return (await this.executor.unpublished()) === 0;
  }

  /** Rebuilds this identity's history from the network. Must finish before anything new is written. */
  async recoverHistory(): Promise<void> {
    const agent = Array.from(decodeHashFromBase64(this.agent));
    const result = await this.executor.recoverChain(
      this.context.id,
      [Array.from(decodeHashFromBase64(this.dna))],
      agent,
    );
    if (result.errors.length || result.failedCount || !result.recoveredCount) {
      throw new Error(`Your history couldn't be rebuilt completely. ${result.errors[0] ?? "Nothing was found."}`);
    }
  }

  async call<T>(fn: string, payload: unknown): Promise<T> {
    const agent = decodeHashFromBase64(this.agent);
    const { result } = await this.executor.executeZomeCall(this.context.id, {
      cellId: [decodeHashFromBase64(this.dna), agent],
      zome: this.zome,
      fn,
      payload: encode(payload),
      provenance: agent,
    } as never);
    return result as T;
  }
}
