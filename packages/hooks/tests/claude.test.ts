import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { handleClaudeEvent } from '../src/claude.js';

describe('handleClaudeEvent (Claude Code)', () => {
  let dir: string;
  const sid = 'cl1';

  const send = (o: Record<string, unknown>): string =>
    handleClaudeEvent(JSON.stringify({ session_id: sid, ...o }), dir);
  const estado = (): string =>
    fs.readFileSync(path.join(dir, `estado-${sid}.txt`), 'utf8').split('|')[0]!;
  const sonar = (): string | null => {
    const p = path.join(dir, `sonar-${sid}.txt`);
    return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
  };
  const prompt = (text = 'arregla el login'): string =>
    send({ hook_event_name: 'UserPromptSubmit', prompt: text, permission_mode: 'default' });

  const prevPid = process.env.CLAUDE_PID;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentcrew-claude-'));
    process.env.CLAUDE_PID = '4242';
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    if (prevPid === undefined) delete process.env.CLAUDE_PID;
    else process.env.CLAUDE_PID = prevPid;
  });

  it('prompt → trabajando, origen claude, título = primer prompt, stdout vacío', () => {
    expect(prompt()).toBe('');
    expect(estado()).toBe('trabajando');
    expect(fs.readFileSync(path.join(dir, `origen-${sid}.txt`), 'utf8')).toBe('claude|4242');
    expect(fs.readFileSync(path.join(dir, `titulo-${sid}.txt`), 'utf8')).toBe('arregla el login');
    prompt('otra cosa');
    expect(fs.readFileSync(path.join(dir, `titulo-${sid}.txt`), 'utf8')).toBe('arregla el login');
  });

  it('permission_mode plan → planificando', () => {
    send({ hook_event_name: 'UserPromptSubmit', prompt: 'x', permission_mode: 'plan' });
    expect(estado()).toBe('planificando');
  });

  it('Bash auto-run → sin aprobación ni sonar', () => {
    prompt();
    send({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' } });
    expect(estado()).toBe('trabajando');
    send({ hook_event_name: 'PostToolUse', tool_name: 'Bash' });
    expect(estado()).toBe('trabajando');
    expect(sonar()).toBeNull();
  });

  it('permission_prompt → esperando + sonar aprobacion (sin sondeo UIA); PostToolUse suelta', () => {
    prompt();
    send({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'rm x' } });
    send({ hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' });
    expect(estado()).toBe('esperando');
    expect(sonar()).toBe('aprobacion');
    expect(fs.existsSync(path.join(dir, `aprobacion-said-${sid}.txt`))).toBe(true);
    send({ hook_event_name: 'PostToolUse', tool_name: 'Bash' });
    expect(estado()).toBe('trabajando');
    expect(fs.existsSync(path.join(dir, `aprobacion-${sid}.txt`))).toBe(false);
  });

  it('permiso de Edit rechazado → siguiente tool suelta «esperando»', () => {
    prompt();
    send({ hook_event_name: 'PreToolUse', tool_name: 'Edit' });
    send({ hook_event_name: 'Notification', notification_type: 'permission_prompt' });
    expect(estado()).toBe('esperando');
    send({ hook_event_name: 'PreToolUse', tool_name: 'Read' });
    expect(estado()).toBe('leyendo');
  });

  it('idle_prompt no suena', () => {
    prompt();
    send({ hook_event_name: 'Notification', notification_type: 'idle_prompt' });
    expect(sonar()).toBeNull();
  });

  it('AskUserQuestion → pregunta; su permission_prompt no dobla voz', () => {
    prompt();
    send({ hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion' });
    expect(estado()).toBe('esperando');
    expect(sonar()).toBe('pregunta');
    fs.rmSync(path.join(dir, `sonar-${sid}.txt`));
    send({ hook_event_name: 'Notification', notification_type: 'permission_prompt' });
    expect(sonar()).toBeNull();
    send({ hook_event_name: 'PostToolUse', tool_name: 'AskUserQuestion' });
    expect(estado()).toBe('trabajando');
  });

  it('Task → subagentes y vuelve; tools de subagente no tocan al padre', () => {
    prompt();
    send({ hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_use_id: 't1' });
    send({ hook_event_name: 'PostToolUse', tool_name: 'Read', agent_id: 'a1' });
    expect(fs.existsSync(path.join(dir, `sub-${sid}-t1.txt`))).toBe(true);
    send({ hook_event_name: 'PostToolUse', tool_name: 'Agent', tool_use_id: 't1' });
    expect(estado()).toBe('trabajando');
  });

  it('Stop con cierre → terminado + sonar fin', () => {
    prompt();
    send({ hook_event_name: 'Stop', last_assistant_message: 'Listo, tests en verde.' });
    expect(estado()).toBe('terminado');
    expect(sonar()).toBe('fin');
    expect(fs.existsSync(path.join(dir, `run-${sid}.txt`))).toBe(false);
  });

  it('Stop con pregunta (desde transcript) → esperando + sonar pregunta', () => {
    prompt();
    const tr = path.join(dir, 'transcript.jsonl');
    fs.writeFileSync(
      tr,
      [
        JSON.stringify({ type: 'user', message: { role: 'user', content: 'x' } }),
        JSON.stringify({
          type: 'assistant',
          message: { role: 'assistant', content: [{ type: 'text', text: 'He mirado. ¿Lo implemento?' }] },
        }),
      ].join('\n'),
    );
    send({ hook_event_name: 'Stop', transcript_path: tr });
    expect(estado()).toBe('esperando');
    expect(sonar()).toBe('pregunta');
  });

  it('StopFailure → detenido con error pendiente', () => {
    prompt();
    send({ hook_event_name: 'StopFailure' });
    expect(estado()).toBe('detenido');
    expect(fs.existsSync(path.join(dir, `error-pending-${sid}.txt`))).toBe(true);
  });

  it('SessionEnd limpia también origen', () => {
    prompt();
    send({ hook_event_name: 'SessionEnd' });
    expect(fs.existsSync(path.join(dir, `origen-${sid}.txt`))).toBe(false);
    expect(fs.existsSync(path.join(dir, `estado-${sid}.txt`))).toBe(false);
  });
});
