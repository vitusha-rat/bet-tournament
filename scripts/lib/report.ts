import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus, totalmem } from 'node:os';
import { dirname } from 'node:path';

export interface HostInfo {
  cpu: string;
  cores: number;
  memoryGiB: number;
  node: string;
}

export function hostInfo(): HostInfo {
  let cpu = cpus()[0]?.model ?? 'unknown';
  try {
    cpu = execFileSync('sysctl', ['-n', 'machdep.cpu.brand_string'], { encoding: 'utf8' }).trim() || cpu;
  } catch {
    /* not macOS: keep os.cpus() model */
  }
  return { cpu, cores: cpus().length, memoryGiB: Math.round(totalmem() / 2 ** 30), node: process.version };
}

const marks = (id: string) => ({ start: `<!-- section:${id}:start -->`, end: `<!-- section:${id}:end -->` });

/** Replaces the block between the section markers, or appends it, so separate scripts can fill one report. */
export function upsertSection(file: string, id: string, body: string): void {
  const { start, end } = marks(id);
  const block = `${start}\n${body.trim()}\n${end}`;
  mkdirSync(dirname(file), { recursive: true });
  const current = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const from = current.indexOf(start);
  const to = current.indexOf(end);
  const next =
    from !== -1 && to > from ? current.slice(0, from) + block + current.slice(to + end.length) : `${current.trimEnd()}\n\n${block}\n`.trimStart();
  writeFileSync(file, next);
}

export const ms = (value: number): string => (value >= 100 ? value.toFixed(0) : value >= 10 ? value.toFixed(1) : value.toFixed(2));
