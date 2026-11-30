import { normalizeMcpToolName } from "./media";
import type { ProtocolMediaBlock } from "../pi/protocol";
import type { ToolRow } from "../pi/transcript";

export interface CreatedPersonaCard {
  eventId: string;
  sessionId: string;
  personaId: string;
  name: string;
  description?: string;
  coat?: string;
  avatar?: string;
  agentId: string;
  agentName: string;
  model?: { provider: string; id: string };
  thinkingLevel?: string;
  modelConfigs?: Record<string, string | boolean>;
  createdAt: number;
}

const stringOf = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);

function personaCardFromPayload(raw: unknown): CreatedPersonaCard | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const rec = raw as Record<string, unknown>;
  if (rec.pipiPersona !== true && rec.type !== "created_persona") return undefined;
  const eventId = stringOf(rec.eventId);
  const sessionId = stringOf(rec.sessionId);
  const personaId = stringOf(rec.personaId);
  const name = stringOf(rec.name);
  const agentId = stringOf(rec.agentId);
  const agentName = stringOf(rec.agentName);
  if (!eventId || !sessionId || !personaId || !name || !agentId || !agentName) return undefined;
  const modelRaw = rec.model;
  const model =
    modelRaw && typeof modelRaw === "object" && typeof (modelRaw as { id?: unknown }).id === "string" && (modelRaw as { id: string }).id.trim()
      ? {
          provider: typeof (modelRaw as { provider?: unknown }).provider === "string" ? ((modelRaw as { provider: string }).provider || "") : "",
          id: (modelRaw as { id: string }).id,
        }
      : undefined;
  const modelConfigsRaw = rec.modelConfigs;
  const modelConfigs =
    modelConfigsRaw && typeof modelConfigsRaw === "object" && !Array.isArray(modelConfigsRaw)
      ? Object.fromEntries(Object.entries(modelConfigsRaw).filter(([, value]) => typeof value === "string" || typeof value === "boolean")) as Record<string, string | boolean>
      : undefined;
  return {
    eventId,
    sessionId,
    personaId,
    name,
    ...(stringOf(rec.description) ? { description: stringOf(rec.description)! } : {}),
    ...(stringOf(rec.coat) ? { coat: stringOf(rec.coat)! } : {}),
    ...(stringOf(rec.avatar) ? { avatar: stringOf(rec.avatar)! } : {}),
    agentId,
    agentName,
    ...(model ? { model } : {}),
    ...(stringOf(rec.thinkingLevel) ? { thinkingLevel: stringOf(rec.thinkingLevel)! } : {}),
    ...(modelConfigs && Object.keys(modelConfigs).length ? { modelConfigs } : {}),
    createdAt: typeof rec.createdAt === "number" && Number.isFinite(rec.createdAt) ? rec.createdAt : Date.now(),
  };
}

export function isPersonaCreateTool(rawName: string): boolean {
  if (normalizeMcpToolName(rawName) === "persona_create") return true;
  const bare = rawName
    .trim()
    .replace(/^(?:running|run|calling|call|using|use|invoking|invoke|executing|execute|tool)\s*:?\s+/i, "")
    .trim()
    .replace(/\?+$/, "")
    .trim()
    .toLowerCase();
  if (!bare) return false;
  if (bare.replace(/[\s-]+/g, "_") === "persona_create") return true;
  return /^(?:mcp_[a-z0-9-]+_|[a-z0-9._-]+(?:__|:))persona[-_\s]create$/.test(bare);
}

export function extractCreatedPersona(row: Pick<ToolRow, "name" | "output" | "details">): CreatedPersonaCard | undefined {
  const byName = isPersonaCreateTool(row.name);
  const direct = personaCardFromPayload(row.details);
  if (direct && (byName || row.details && typeof row.details === "object" && (row.details as { pipiPersona?: unknown }).pipiPersona === true)) return direct;
  const output = row.output?.trim();
  if (output && (byName || output.includes('"pipiPersona"'))) {
    try {
      const parsed = personaCardFromPayload(JSON.parse(output));
      if (parsed) return parsed;
    } catch {}
  }
  return undefined;
}

export function personaCardFromProtocolBlock(block: ProtocolMediaBlock): CreatedPersonaCard | undefined {
  if (block.type !== "created_persona") return undefined;
  return personaCardFromPayload(block);
}
