/** Every game is a Holochain network of its own. This has both conductors join the ones being played. */
import {
  AdminWebsocket,
  AppWebsocket,
  encodeHashToBase64,
  type AppClient,
  type CellId,
  type ClonedCell,
  type DnaHash,
} from "@holochain/client";
import { setTimeout as sleep } from "node:timers/promises";

const ROLE = "game";
/** Older games are switched off, so they stop using memory. */
const KEEP_RUNNING = 8;
const READY_TIMEOUT_MS = 180_000;
const ENTRY_PREFIX = [0x84, 0x21, 0x24];
const FULL = 2 ** 32 - 1;

type Conductor = { admin: AdminWebsocket; app: AppClient };

export class Games {
  private readonly preparing = new Map<string, Promise<string>>();
  private conductors: Promise<Conductor[]> | undefined;

  constructor(
    private readonly appId: string,
    private readonly adminPorts: number[],
  ) {}

  async exists(seed: string): Promise<boolean> {
    const [first] = await this.connect();
    return (await clones(first!.app)).some((c) => c.dna_modifiers.network_seed === seed);
  }

  /**
   * Resolves once both conductors store the whole game. Gives the address of something they
   * hold, which a page can look for to know that it's getting through to them.
   */
  prepare(seed: string): Promise<string> {
    let ready = this.preparing.get(seed);
    if (!ready) {
      ready = this.start(seed);
      this.preparing.set(seed, ready);
      ready.catch(() => {
        this.preparing.delete(seed);
        this.conductors = undefined; // A lost connection is one reason for ending up here
      });
    }
    return ready;
  }

  private async start(seed: string): Promise<string> {
    const conductors = await this.connect();
    let cellId: CellId | undefined;
    for (const { app } of conductors) {
      const existing = (await clones(app)).find((c) => c.dna_modifiers.network_seed === seed);
      if (!existing) {
        cellId = (await app.createCloneCell({ role_name: ROLE, modifiers: { network_seed: seed }, name: "game" }))
          .cell_id;
      } else {
        cellId = existing.cell_id;
        if (!existing.enabled) {
          await app.enableCloneCell({ clone_cell_id: { type: "clone_id", value: existing.clone_id } });
        }
      }
    }
    for (const end = Date.now() + READY_TIMEOUT_MS; ; await sleep(500)) {
      if (await storesEverything(conductors[0]!.admin, cellId![0])) break;
      if (Date.now() > end) throw new Error("The game's storage didn't get ready in time");
    }
    for (const { app } of conductors) await this.switchOffOldGames(app, seed);
    // A conductor's own key is on the network from the start, at an address made from the key itself
    return encodeHashToBase64(Uint8Array.from([...ENTRY_PREFIX, ...cellId![1].slice(3)]));
  }

  private async switchOffOldGames(app: AppClient, current: string): Promise<void> {
    const running = (await clones(app)).filter((c) => c.enabled && c.dna_modifiers.network_seed !== current);
    const age = (c: ClonedCell) => Number(c.clone_id.split(".").pop());
    running.sort((a, b) => age(b) - age(a));
    for (const old of running.slice(KEEP_RUNNING - 1)) {
      this.preparing.delete(old.dna_modifiers.network_seed);
      await app.disableCloneCell({ clone_cell_id: { type: "clone_id", value: old.clone_id } });
    }
  }

  private connect(): Promise<Conductor[]> {
    return (this.conductors ??= Promise.all(this.adminPorts.map((port) => this.connectTo(port))));
  }

  private async connectTo(adminPort: number): Promise<Conductor> {
    const wsClientOptions = { origin: "imposter" };
    const admin = await AdminWebsocket.connect({ url: new URL(`ws://127.0.0.1:${adminPort}`), wsClientOptions });
    const { port } = await admin.attachAppInterface({ allowed_origins: "imposter" });
    const { token } = await admin.issueAppAuthenticationToken({ installed_app_id: this.appId });
    const app = await AppWebsocket.connect({ url: new URL(`ws://127.0.0.1:${port}`), token, wsClientOptions });
    return { admin, app };
  }
}

async function clones(app: AppClient): Promise<ClonedCell[]> {
  const info = await app.appInfo();
  return (info?.cell_info[ROLE] ?? []).flatMap((cell) => (cell.type === "cloned" ? [cell.value] : []));
}

/** The gateway only passes data to conductors that have declared they store the whole network. */
async function storesEverything(admin: AdminWebsocket, dna: DnaHash): Promise<boolean> {
  const infos = await admin.agentInfo({ dna_hashes: [dna] });
  const full = infos.filter((info) => {
    const { storageArc } = JSON.parse(JSON.parse(info).agentInfo) as { storageArc: [number, number] | null };
    return storageArc?.[0] === 0 && storageArc[1] === FULL;
  });
  if (process.env.VERBOSE) console.log(`${encodeHashToBase64(dna).slice(-6)}: ${full.length} of 2 ready`);
  return full.length >= 2;
}
