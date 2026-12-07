import fs from 'node:fs';
import path from 'node:path';
import {
  defaultStateDir,
  fileAprobacion,
  markClaude,
  readEstado,
  readTitulo,
  writeTitulo,
} from '@agentcrew/core';
import { handleEvent } from './handleEvent.js';

/**
 * Adaptador Claude Code → eventos internos (mismo contrato que Cursor).
 * Un solo comando para todos los hooks: el evento viene en `hook_event_name`.
 * Nunca decide permisos: stdout vacío siempre.
 */

type Payload = Record<string, unknown>;

type Paso = { evento: string; raw: Payload };

const TITULO_MAX = 60;

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function parse(raw: string): Payload {
  try {
    const obj = JSON.parse(raw) as unknown;
    return obj && typeof obj === 'object' ? (obj as Payload) : {};
  } catch {
    return {};
  }
}

/** Nombre de tool Claude → nombre que espera handleEvent (paridad Cursor). */
export function cursorToolName(tool: string): string {
  if (tool === 'Bash') return 'Shell';
  if (tool === 'AskUserQuestion') return 'AskQuestion';
  if (tool === 'ExitPlanMode') return 'SwitchMode';
  if (tool === 'WebFetch') return 'WebSearch';
  if (tool === 'Agent') return 'Task';
  return tool;
}

/** Último texto del asistente en el transcript JSONL (Stop sin last_assistant_message). */
export function lastAssistantText(transcriptPath: string): string {
  if (!transcriptPath) return '';
  let data: string;
  try {
    const st = fs.statSync(transcriptPath);
    const fd = fs.openSync(transcriptPath, 'r');
    try {
      const len = Math.min(st.size, 256 * 1024);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, st.size - len);
      data = buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
  const lines = data.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (!line.includes('"assistant"')) continue;
    try {
      const obj = JSON.parse(line) as {
        type?: string;
        message?: { role?: string; content?: unknown };
      };
      if (obj.type !== 'assistant' && obj.message?.role !== 'assistant') continue;
      const content = obj.message?.content;
      if (typeof content === 'string' && content.trim()) return content;
      if (Array.isArray(content)) {
        const text = content
          .filter((b): b is { type: string; text: string } =>
            Boolean(b && typeof b === 'object' && (b as { type?: unknown }).type === 'text'),
          )
          .map((b) => b.text)
          .join('\n')
          .trim();
        if (text) return text;
      }
    } catch {
      /* línea cortada al inicio del buffer */
    }
  }
  return '';
}

function isPermissionPrompt(p: Payload): boolean {
  const tipo = str(p.notification_type);
  if (tipo) return tipo === 'permission_prompt';
  return /permission/i.test(str(p.message));
}

/**
 * Traduce un payload Claude a pasos de handleEvent.
 * `stateDir` solo se lee (aprobación pendiente / estado actual).
 */
export function claudeSteps(p: Payload, stateDir: string): Paso[] {
  const id = str(p.session_id);
  if (!id) return [];
  const evt = str(p.hook_event_name);
  const toolRaw = str(p.tool_name);
  const tool = cursorToolName(toolRaw);
  const base: Payload = {
    conversation_id: id,
    tool_name: tool,
    tool_use_id: str(p.tool_use_id),
  };
  const pasos: Paso[] = [];
  const aprobPendiente = fs.existsSync(fileAprobacion(stateDir, id));
  // Herramienta de un subagente: el chat padre ya está en «subagentes».
  const deSubagente = Boolean(str(p.agent_id));

  /** Permiso resuelto sin PostToolUse (rechazo) → soltar «esperando». */
  const soltarAprobacion = (): void => {
    if (aprobPendiente) pasos.push({ evento: 'espera-fin', raw: { ...base, tool_name: '' } });
  };

  switch (evt) {
    case 'SessionStart':
      pasos.push({ evento: 'sessionStart', raw: base });
      break;

    case 'UserPromptSubmit': {
      const modo = str(p.permission_mode) === 'plan' ? 'plan' : 'agent';
      pasos.push({
        evento: 'prompt',
        raw: { ...base, prompt: str(p.prompt), composer_mode: modo },
      });
      break;
    }

    case 'PreToolUse': {
      if (deSubagente) break;
      soltarAprobacion();
      if (tool === 'Shell') {
        // Solo marca shell; el permiso lo avisa Notification (sin heurística UIA).
        pasos.push({ evento: 'aprobacion', raw: base });
      } else if (tool === 'AskQuestion' || tool === 'SwitchMode') {
        pasos.push({ evento: 'espera', raw: base });
      } else if (tool === 'WebSearch') {
        pasos.push({ evento: 'busqueda', raw: base });
      } else if (tool === 'Task') {
        pasos.push({ evento: 'subagentes', raw: base });
      } else if (['Read', 'Grep', 'Glob', 'LS'].includes(tool)) {
        pasos.push({ evento: 'leyendo', raw: base });
      }
      break;
    }

    case 'PostToolUse': {
      if (deSubagente) break;
      if (tool === 'Shell') {
        pasos.push({ evento: 'shell-despues', raw: base });
      } else if (tool === 'Task') {
        soltarAprobacion();
        pasos.push({ evento: 'subagentes-fin', raw: base });
      } else if (['AskQuestion', 'SwitchMode', 'WebSearch'].includes(tool) || aprobPendiente) {
        pasos.push({ evento: 'espera-fin', raw: base });
      } else {
        pasos.push({ evento: 'herramienta-fin', raw: base });
      }
      break;
    }

    case 'PostToolUseFailure': {
      if (deSubagente) break;
      if (tool === 'Shell') pasos.push({ evento: 'tool-fail', raw: base });
      else if (tool === 'Task') pasos.push({ evento: 'subagentes-fin', raw: base });
      else pasos.push({ evento: 'espera-fin', raw: base });
      break;
    }

    case 'Notification': {
      if (!isPermissionPrompt(p)) break;
      // AskUserQuestion / ExitPlanMode ya avisaron «pregunta»: no doble voz.
      if (!aprobPendiente && readEstado(stateDir, id)?.state === 'esperando') break;
      // Ruta smart: marca aprobación + said → el panel no sondea UIA.
      pasos.push({
        evento: 'aprobacion',
        raw: { ...base, request_smart_mode_approval: true },
      });
      break;
    }

    case 'Stop': {
      const texto = str(p.last_assistant_message) || lastAssistantText(str(p.transcript_path));
      pasos.push({ evento: 'respuesta', raw: { ...base, text: texto } });
      pasos.push({ evento: 'stop', raw: { ...base, status: 'completed' } });
      break;
    }

    case 'StopFailure':
      pasos.push({ evento: 'stop', raw: { ...base, status: 'error' } });
      break;

    case 'SessionEnd':
      pasos.push({ evento: 'sessionEnd', raw: base });
      break;

    default:
      break;
  }
  return pasos;
}

/** Proceso claude de la sesión: Claude Code exporta CLAUDE_PID a hooks y shells. */
function claudePid(): number {
  const n = Number.parseInt(process.env.CLAUDE_PID ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function tituloDePrompt(prompt: string): string {
  const t = prompt.replace(/\s+/g, ' ').trim();
  if (t.length <= TITULO_MAX) return t;
  return `${t.slice(0, TITULO_MAX).trimEnd()}...`;
}

/** Entrada hook Claude Code. Devuelve stdout (siempre vacío: no decide permisos). */
export function handleClaudeEvent(raw: string, stateDir = defaultStateDir()): string {
  const p = parse(raw);
  const id = str(p.session_id);
  if (!id) return '';
  try {
    if (str(p.hook_event_name) !== 'SessionEnd') markClaude(stateDir, id, claudePid());
    for (const paso of claudeSteps(p, stateDir)) {
      handleEvent(paso.evento, JSON.stringify(paso.raw), stateDir);
    }
    // Título fijo = primer prompt (Cursor lo aprende del tab; Claude no tiene tab).
    if (str(p.hook_event_name) === 'UserPromptSubmit' && !readTitulo(stateDir, id)) {
      writeTitulo(stateDir, id, tituloDePrompt(str(p.prompt)));
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    try {
      fs.appendFileSync(
        path.join(stateDir, 'debug.log'),
        `${new Date().toISOString()} claude hook error ${msg}\n`,
      );
    } catch {
      /* ignore */
    }
  }
  return '';
}
