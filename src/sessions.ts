import * as fs from "node:fs/promises";
import * as path from "node:path";

import type { NanoGptChatMessage } from "./api.js";
import { getSessionsDir, type NanoGptEndpointMode } from "./config.js";
import type { NanoGptWebSearchMode } from "./models.js";

export interface PersistedSession {
  readonly sessionId: string;
  readonly cwd: string;
  readonly title: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly modelId: string;
  readonly endpointMode: NanoGptEndpointMode;
  readonly reasoningEffort?: string;
  readonly webSearch: NanoGptWebSearchMode;
  readonly serviceTier?: string;
  readonly messages: ReadonlyArray<NanoGptChatMessage>;
}

const SAFE_ID = /^[a-zA-Z0-9_-]{1,128}$/;

function sessionPath(sessionId: string, env: NodeJS.ProcessEnv = process.env): string {
  if (!SAFE_ID.test(sessionId)) {
    throw new Error(`Invalid session ID: ${sessionId}`);
  }
  return path.join(getSessionsDir(env), `${sessionId}.json`);
}

export async function saveSession(
  session: PersistedSession,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const dir = getSessionsDir(env);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const filePath = sessionPath(session.sessionId, env);
  const tmpPath = `${filePath}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(session, null, 2), { encoding: "utf8", mode: 0o600 });
  await fs.rename(tmpPath, filePath);
}

export async function loadSession(
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<PersistedSession | undefined> {
  try {
    const raw = await fs.readFile(sessionPath(sessionId, env), "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return undefined;
    return parsed as PersistedSession;
  } catch {
    return undefined;
  }
}

export async function deleteSessionFile(
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  try {
    await fs.unlink(sessionPath(sessionId, env));
    return true;
  } catch {
    return false;
  }
}

export async function listStoredSessions(
  cwdFilter?: string | null,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ReadonlyArray<PersistedSession>> {
  const dir = getSessionsDir(env);
  const files = await fs.readdir(dir).catch(() => []);
  const sessions: Array<PersistedSession> = [];
  const normalizedFilter = cwdFilter ? path.resolve(cwdFilter) : undefined;
  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    try {
      const raw = await fs.readFile(path.join(dir, file), "utf8");
      const parsed = JSON.parse(raw) as PersistedSession;
      if (!parsed?.sessionId || !parsed?.cwd) continue;
      if (normalizedFilter && path.resolve(parsed.cwd) !== normalizedFilter) continue;
      sessions.push(parsed);
    } catch {
      // Skip malformed files.
    }
  }
  sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return sessions;
}
