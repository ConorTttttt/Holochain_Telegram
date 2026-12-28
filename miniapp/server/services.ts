/** Starts and watches the programs the Mini App depends on. */
import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

/** Fails with a clear message if something, such as an earlier run, is already using one of these ports. */
export async function requireFreePorts(ports: number[]): Promise<void> {
  for (const port of ports) {
    await new Promise<void>((done, fail) => {
      const probe = createServer();
      probe.once("error", () =>
        fail(new Error(`Port ${port} is already in use. The app may still be running in another window.`)),
      );
      probe.listen(port, "127.0.0.1", () => probe.close(() => done()));
    });
  }
}

type Program = { name: string; command: string; args: string[]; env?: NodeJS.ProcessEnv; stdin?: string };

export class Services {
  private readonly children = new Set<ReturnType<typeof spawn>>();
  private stopping = false;

  constructor(private readonly folder: string) {
    // SIGHUP is what a closed terminal window sends
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => this.stop());
  }

  keepRunning(program: Program): void {
    this.start(program).then(
      (code) => this.stop(`${program.name} stopped (code ${code}). See ${this.log(program.name)}`),
      (err: Error) => this.stop(err.message),
    );
  }

  async runOnce(program: Program): Promise<void> {
    const code = await this.start(program);
    if (code !== 0) throw new Error(`${program.name} failed. See ${this.log(program.name)}`);
  }

  async until(what: string, check: () => Promise<unknown>, seconds = 60): Promise<void> {
    const deadline = Date.now() + seconds * 1000;
    let last: unknown;
    while (Date.now() < deadline) {
      try {
        await check();
        return;
      } catch (err) {
        last = err;
        await sleep(500);
      }
    }
    throw new Error(`${what} didn't start in time: ${last instanceof Error ? last.message : last}`);
  }

  stop(problem?: string): void {
    if (this.stopping) return;
    this.stopping = true;
    if (problem) console.error(problem);
    for (const child of this.children) if (child.pid) process.kill(-child.pid, "SIGTERM");
    setTimeout(() => process.exit(problem ? 1 : 0), 1500);
  }

  private log(name: string): string {
    return join(this.folder, `${name}.log`);
  }

  private start({ name, command, args, env = {}, stdin = "" }: Program): Promise<number | null> {
    const child = spawn(command, args, { cwd: this.folder, env: { ...process.env, ...env }, detached: true });
    this.children.add(child);
    const log = createWriteStream(this.log(name));
    child.stdout.pipe(log);
    child.stderr.pipe(log);
    child.stdin.on("error", () => {});
    child.stdin.end(stdin);
    return new Promise((done, fail) => {
      child.once("error", (err) => fail(new Error(`Could not start ${command}: ${err.message}`)));
      child.once("exit", (code) => {
        this.children.delete(child);
        done(code);
      });
    });
  }
}
