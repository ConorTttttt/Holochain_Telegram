/**
 * What one player's page will do for another's. In the desktop version Holochain
 * decides this; here every conductor lives inside a page, so the page does.
 */

/** Anything not listed is refused. The game's own code then checks who's asking. */
const ALLOWED = new Set([
  "ping",
  "provide_role",
  "provide_tasks",
  "host_cut_lights",
  "host_cut_comms",
  "host_close_doors",
  "host_start_crisis",
  "recv_remote_signal",
]);
export const mayAsk = (fn: string) => ALLOWED.has(fn);

/** Sabotage is written by the host, so that nothing public says who asked for it. */
export const ASK_HOST: Record<string, string> = {
  cut_lights: "host_cut_lights",
  cut_comms: "host_cut_comms",
  close_doors: "host_close_doors",
  start_crisis: "host_start_crisis",
};

/** A game's network seed names its host. */
export const hostOf = (seed: string) => seed.split(".")[1] ?? "";
