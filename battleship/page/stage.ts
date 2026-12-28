/** Switches between the shared joining and settings screens and the game, which style the page differently. */
export function setStage(stage: "shell" | "game"): void {
  for (const sheet of document.querySelectorAll<HTMLLinkElement>("link[data-stage]")) {
    sheet.disabled = sheet.dataset.stage !== stage;
  }
  document.querySelector<HTMLElement>("#app")!.hidden = stage !== "shell";
  document.querySelector<HTMLElement>("#game")!.hidden = stage !== "game";
}
