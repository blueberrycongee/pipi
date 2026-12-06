// Types of `cloud-race.mjs`, the runtime-neutral multi-region relay selector.

import type { EndpointKind } from "./remote-protocol.mjs";

export declare function splitCloudEndpoints(input: unknown): string[];
export declare function normalizeCloudEndpoint(input: unknown): string;
export declare function cloudEndpointCandidates(primary?: string, configured?: Array<string | undefined>): string[];
export declare function resetCloudEndpointCache(): void;

export interface CloudEndpointAttempt {
  url: string;
  ok: boolean;
  latencyMs: number;
  info?: unknown;
  error?: string;
}

export interface CloudEndpointRace {
  url: string;
  healthy: boolean;
  latencyMs: number;
  info?: unknown;
  attempts: CloudEndpointAttempt[];
  error?: string;
  cached?: boolean;
}

export interface CloudEndpointRaceOptions {
  timeoutMs?: number;
  cacheMs?: number;
  refresh?: boolean;
  exclude?: string[];
  signal?: AbortSignal;
  fetcher?: typeof fetch;
}

export declare function raceCloudEndpoints(urls: string[] | string, options?: CloudEndpointRaceOptions): Promise<CloudEndpointRace>;

export interface PrioritizedEndpoint {
  endpoint: string;
  kind: EndpointKind;
  lastGood: boolean;
}

export declare function prioritizeDirectEndpoints(addresses: string[], lastGoodEndpoint?: string): PrioritizedEndpoint[];
