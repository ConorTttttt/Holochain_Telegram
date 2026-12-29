/** A new network seed for a game `hostKeyB64` owns: `g1.<host key>.<random id>`,
 *  the id 128 random bits as 32 hex digits. The game's validation reads it
 *  back (`parse_game_seed` in the integrity zome) and refuses a lobby opened by
 *  anyone but that host. */
export function newGameSeed(hostKeyB64: string): string {
  const id = crypto.getRandomValues(new Uint8Array(16));
  return `g1.${hostKeyB64}.${Array.from(id, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}
