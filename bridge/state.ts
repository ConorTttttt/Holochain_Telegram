import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

/** Remembers which notes were handled, so a restart neither repeats nor misses any. */
export class SeenNotes {
  private readonly seen: Set<string>;
  /** Notes older than the bridge's first run are never announced. */
  readonly sinceMicros: number;

  constructor(private readonly file: string) {
    const saved = existsSync(file)
      ? (JSON.parse(readFileSync(file, "utf8")) as { sinceMicros: number; seen: string[] })
      : { sinceMicros: Date.now() * 1000, seen: [] };
    this.sinceMicros = saved.sinceMicros;
    this.seen = new Set(saved.seen);
    this.save();
  }

  has(hash: string): boolean {
    return this.seen.has(hash);
  }

  add(hash: string): void {
    this.seen.add(hash);
    this.save();
  }

  private save(): void {
    const temporary = `${this.file}.tmp`;
    writeFileSync(temporary, JSON.stringify({ sinceMicros: this.sinceMicros, seen: [...this.seen] }));
    renameSync(temporary, this.file);
  }
}
