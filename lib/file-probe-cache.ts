import { signal, type Signal } from "nsh";

export interface FileProbe {
  exists: boolean;
  size?: number;
  width?: number;
  height?: number;
}

interface FileProbeCell {
  probe?: FileProbe;
  tick: Signal<number>;
}

export interface FileProbeCache {
  read(path: string): FileProbe | undefined;
  peek(path: string): FileProbe | undefined;
  complete(path: string, probe: FileProbe): void;
  merge(path: string, patch: Partial<FileProbe>): void;
  size(): number;
}

export function createFileProbeCache(limit: number, isPinned: (path: string) => boolean = () => false): FileProbeCache {
  const cells = new Map<string, FileProbeCell>();

  const evict = (keep?: string) => {
    while (cells.size > limit) {
      let oldest: string | undefined;
      for (const key of cells.keys()) {
        if (key !== keep && !isPinned(key)) {
          oldest = key;
          break;
        }
      }
      if (oldest === undefined) return;
      cells.delete(oldest);
    }
  };

  const touch = (path: string): FileProbeCell | undefined => {
    const cell = cells.get(path);
    if (!cell) return undefined;
    cells.delete(path);
    cells.set(path, cell);
    evict(path);
    return cell;
  };

  const ensure = (path: string): FileProbeCell => {
    const existing = touch(path);
    if (existing) return existing;
    const cell = { tick: signal(0) };
    cells.set(path, cell);
    evict(path);
    return cell;
  };

  return {
    read(path) {
      const cell = ensure(path);
      cell.tick();
      return cell.probe;
    },
    peek(path) {
      return touch(path)?.probe;
    },
    complete(path, probe) {
      const cell = ensure(path);
      cell.probe = probe;
      cell.tick.update((n) => n + 1);
    },
    merge(path, patch) {
      const cell = ensure(path);
      cell.probe = { exists: false, ...cell.probe, ...patch };
      cell.tick.update((n) => n + 1);
    },
    size() {
      return cells.size;
    },
  };
}
