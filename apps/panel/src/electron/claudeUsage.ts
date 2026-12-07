/**
 * Uso Claude (ventana 5 h + semanal) → uso-claude.txt
 * («5h 23%|Sem 41%|<resets_at 5h ISO>|<resets_at semanal ISO>»).
 * Token OAuth de Claude Code (~/.claude/.credentials.json). Caducado → se
 * renueva como hace el CLI y se reescribe el archivo (mismo formato), para que
 * el CLI siga logueado con el refresh token nuevo.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeAtomic } from '@agentcrew/core';

const MIN_INTERVAL_MS = 90_000;
const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';

/** `reset*` = ISO de renovación de cada ventana ('' si no consta). */
export type ClaudeUsoLabels = {
  cinco: string;
  semana: string;
  resetCinco: string;
  resetSemana: string;
};

const EMPTY: ClaudeUsoLabels = { cinco: '5h -', semana: 'Sem -', resetCinco: '', resetSemana: '' };

let busy = false;
let lastFetch = 0;

function credentialsPath(): string {
  const base = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  return path.join(base, '.credentials.json');
}

/** Igual que Claude Code (TOKEN_URL / CLIENT_ID de su build). */
const TOKEN_URL = 'https://platform.claude.com/v1/oauth/token';
const CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
/** Tras invalid_grant u otro fallo de refresh: no reintentar en un rato. */
const REFRESH_BACKOFF_MS = 30 * 60_000;
let refreshBlockedUntil = 0;

type OauthBlock = {
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: number;
  scopes?: string[];
  [k: string]: unknown;
};
type Credentials = { claudeAiOauth?: OauthBlock; [k: string]: unknown };

function readCredentials(): Credentials | null {
  try {
    return JSON.parse(fs.readFileSync(credentialsPath(), 'utf8')) as Credentials;
  } catch {
    return null;
  }
}

function isFresh(o: OauthBlock | undefined, now: number): boolean {
  return Boolean(
    o?.accessToken && !(typeof o.expiresAt === 'number' && o.expiresAt < now + 60_000),
  );
}

/** Token vigente o '' (sin login CLI / caducado). */
export function readClaudeToken(now = Date.now()): string {
  const o = readCredentials()?.claudeAiOauth;
  return isFresh(o, now) ? (o!.accessToken as string) : '';
}

/** Respuesta de /v1/oauth/token → bloque claudeAiOauth actualizado (resto intacto). */
export function applyRefresh(o: OauthBlock, data: unknown, now = Date.now()): OauthBlock | null {
  const d = (data ?? {}) as {
    access_token?: unknown;
    refresh_token?: unknown;
    expires_in?: unknown;
    scope?: unknown;
  };
  if (typeof d.access_token !== 'string' || !d.access_token) return null;
  if (typeof d.expires_in !== 'number' || !(d.expires_in > 0)) return null;
  return {
    ...o,
    accessToken: d.access_token,
    refreshToken: typeof d.refresh_token === 'string' && d.refresh_token ? d.refresh_token : o.refreshToken,
    expiresAt: now + d.expires_in * 1000,
    ...(typeof d.scope === 'string' && d.scope ? { scopes: d.scope.split(' ') } : {}),
  };
}

/** Token vigente; si caducó, lo renueva y reescribe credenciales. '' si no se puede. */
async function getClaudeToken(stateDir: string): Promise<string> {
  const now = Date.now();
  const cred = readCredentials();
  const o = cred?.claudeAiOauth;
  if (!cred || !o) return '';
  if (isFresh(o, now)) return o.accessToken as string;
  if (!o.refreshToken || now < refreshBlockedUntil) return '';

  const scopes = Array.isArray(o.scopes) && o.scopes.length ? o.scopes : ['user:inference', 'user:profile'];
  let data: unknown;
  try {
    const res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        grant_type: 'refresh_token',
        refresh_token: o.refreshToken,
        client_id: CLIENT_ID,
        scope: scopes.join(' '),
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      refreshBlockedUntil = now + REFRESH_BACKOFF_MS;
      logUsoError(stateDir, `refresh HTTP ${res.status}`);
      return '';
    }
    data = await res.json();
  } catch (e) {
    refreshBlockedUntil = now + REFRESH_BACKOFF_MS;
    logUsoError(stateDir, `refresh ${e instanceof Error ? e.message : 'fallo'}`);
    return '';
  }
  const nuevo = applyRefresh(o, data);
  if (!nuevo) {
    refreshBlockedUntil = now + REFRESH_BACKOFF_MS;
    logUsoError(stateDir, 'refresh respuesta sin token');
    return '';
  }
  // Releer justo antes de escribir: si el CLI renovó mientras tanto, no pisarlo.
  const actual = readCredentials();
  if (!actual?.claudeAiOauth) return nuevo.accessToken as string;
  if (isFresh(actual.claudeAiOauth, Date.now())) return actual.claudeAiOauth.accessToken as string;
  try {
    writeAtomic(
      credentialsPath(),
      JSON.stringify({ ...actual, claudeAiOauth: nuevo }),
      'utf8',
    );
  } catch (e) {
    logUsoError(stateDir, `refresh no pudo guardar ${e instanceof Error ? e.message : ''}`);
  }
  return nuevo.accessToken as string;
}

function pct(win: unknown): number | null {
  const u = (win as { utilization?: unknown } | null)?.utilization;
  return typeof u === 'number' && Number.isFinite(u) ? u : null;
}

function resetIso(win: unknown): string {
  const r = (win as { resets_at?: unknown } | null)?.resets_at;
  if (typeof r !== 'string' || !r) return '';
  const t = Date.parse(r);
  return Number.isFinite(t) ? new Date(t).toISOString() : '';
}

/** Respuesta /api/oauth/usage → etiquetas footer. */
export function claudeUsoFromResponse(data: unknown): ClaudeUsoLabels {
  const d = (data ?? {}) as { five_hour?: unknown; seven_day?: unknown };
  const c = pct(d.five_hour);
  const s = pct(d.seven_day);
  return {
    cinco: c == null ? EMPTY.cinco : `5h ${Math.round(c)}%`,
    semana: s == null ? EMPTY.semana : `Sem ${Math.round(s)}%`,
    resetCinco: resetIso(d.five_hour),
    resetSemana: resetIso(d.seven_day),
  };
}

function filePath(stateDir: string): string {
  return path.join(stateDir, 'uso-claude.txt');
}

export function readClaudeUsoLabels(stateDir: string): ClaudeUsoLabels {
  try {
    const [cinco, semana, r5 = '', rSem = ''] = fs
      .readFileSync(filePath(stateDir), 'utf8')
      .trim()
      .split('|');
    if (cinco && semana) {
      return {
        cinco: cinco.trim(),
        semana: semana.trim(),
        resetCinco: r5.trim(),
        resetSemana: rSem.trim(),
      };
    }
  } catch {
    /* ignore */
  }
  return EMPTY;
}

function logUsoError(stateDir: string, msg: string): void {
  try {
    const line = `${new Date().toISOString()} uso-claude ${msg.slice(0, 160)}\n`;
    fs.appendFileSync(path.join(stateDir, 'panel-error.log'), line, 'utf8');
  } catch {
    /* ignore */
  }
}

export async function refreshClaudeUsage(stateDir: string): Promise<boolean> {
  if (busy) return false;
  if (Date.now() - lastFetch < MIN_INTERVAL_MS) return false;
  busy = true;
  lastFetch = Date.now();
  try {
    const token = await getClaudeToken(stateDir);
    if (!token) {
      logUsoError(stateDir, 'sin token (inicia sesión con `claude` en terminal)');
      return false;
    }
    const res = await fetch(USAGE_URL, {
      headers: {
        Authorization: `Bearer ${token}`,
        'anthropic-beta': 'oauth-2025-04-20',
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      logUsoError(stateDir, `HTTP ${res.status}`);
      return false;
    }
    const labels = claudeUsoFromResponse(await res.json());
    fs.mkdirSync(stateDir, { recursive: true });
    writeAtomic(
      filePath(stateDir),
      [labels.cinco, labels.semana, labels.resetCinco, labels.resetSemana].join('|'),
      'utf8',
    );
    return true;
  } catch (e) {
    logUsoError(stateDir, e instanceof Error ? e.message : 'fallo');
    return false;
  } finally {
    busy = false;
  }
}
