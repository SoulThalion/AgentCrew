import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  composeChats,
  fuzzyTitleMatch,
  writeEstado,
  writeTitulo,
  writePrompt,
  writeFrase,
  markVisto,
  clearRun,
  markClaude,
} from '../src/index.js';

describe('fuzzyTitleMatch issue #9', () => {
  it('match corto / ticket reorder', () => {
    expect(
      fuzzyTitleMatch('Analiza ticket Jira 4224', 'Jira ticket 4224 analysis'),
    ).toBe(true);
    expect(
      fuzzyTitleMatch('Sidebar footer sync layout', 'Sidebar footer sync'),
    ).toBe(true);
  });

  it('issue #10: ticket id en prompt largo matchea sin el resto del título', () => {
    const prompt =
      'Vamos a entrar en el ticket 4220, solo pide migrar la pantalla de Cobros';
    expect(fuzzyTitleMatch(prompt, 'Ticket 4220 migration plan')).toBe(true);
    expect(fuzzyTitleMatch(prompt, 'AgentCrew repository installation')).toBe(false);
  });

  it('prosa larga con mención no matchea', () => {
    expect(
      fuzzyTitleMatch(
        'En el chat Jira ticket 4216 review ya pedí review; ahora mira otra cosa distinta del todo',
        'Jira ticket 4216 review',
      ),
    ).toBe(false);
    expect(
      fuzzyTitleMatch(
        'Vuelve a revisar y no dejes comentarios a no ser que sean necesarios',
        'Codebase Memory MCP usage, anclado',
      ),
    ).toBe(false);
  });
});

describe('composeChats', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentcrew-compose-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('una fila por chat UI; sin estado → detenido', () => {
    writeEstado(dir, 'a1', 'trabajando');
    writePrompt(dir, 'a1', 'Chat activo');
    writeTitulo(dir, 'a1', 'Chat activo');
    const list = composeChats(dir, {
      uiTitles: ['Chat activo', 'Otro idle'],
      focusedTitles: ['Chat activo'],
    });
    expect(list).toHaveLength(2);
    expect(list[0]?.state).toBe('trabajando');
    expect(list[0]?.title).toBe('Chat activo');
    expect(list[1]?.state).toBe('detenido');
    expect(list[1]?.title).toBe('Otro idle');
  });

  it('Claude Code: no ocupa tab Cursor aunque prompt/título coincidan; sale como slot propio', () => {
    // Pin Cursor idle sin estado + sesión Claude activa con el mismo texto.
    writeEstado(dir, 'cl', 'trabajando');
    writePrompt(dir, 'cl', 'Chat activo');
    writeTitulo(dir, 'cl', 'Chat activo');
    markClaude(dir, 'cl');
    writeEstado(dir, 'cu', 'esperando');
    writePrompt(dir, 'cu', 'Otro idle');
    const list = composeChats(dir, {
      uiTitles: ['Chat activo', 'Otro idle'],
      focusedTitles: [],
    });
    expect(list).toHaveLength(3);
    expect(list[0]).toMatchObject({ title: 'Chat activo', state: 'detenido' });
    expect(list[1]).toMatchObject({ id: 'cu', state: 'esperando' });
    expect(list[2]).toMatchObject({ id: 'cl', title: 'Chat activo', state: 'trabajando' });
  });

  it('terminado sin leer → terminado (no detenido)', () => {
    writeEstado(dir, 'fin', 'terminado');
    writeTitulo(dir, 'fin', 'Hecho');
    clearRun(dir, 'fin');
    const list = composeChats(dir, {
      uiTitles: ['Hecho'],
      focusedTitles: [],
    });
    expect(list[0]?.state).toBe('terminado');
  });

  it('terminado leído + no foco → detenido', () => {
    writeEstado(dir, 'fin', 'terminado');
    writeTitulo(dir, 'fin', 'Hecho');
    markVisto(dir, 'fin');
    const list = composeChats(dir, {
      uiTitles: ['Hecho'],
      focusedTitles: [],
    });
    expect(list[0]?.state).toBe('detenido');
  });

  it('título duplicado: solo el activo en franja (sin orphan terminado)', () => {
    writeEstado(dir, 'old', 'terminado');
    writeTitulo(dir, 'old', 'Mismo');
    writeEstado(dir, 'neu', 'trabajando');
    writePrompt(dir, 'neu', 'Mismo');
    writeTitulo(dir, 'neu', 'Mismo');
    const list = composeChats(dir, {
      uiTitles: ['Mismo'],
      focusedTitles: ['Mismo'],
    });
    expect(list).toHaveLength(1);
    expect(list[0]?.id).toBe('neu');
    expect(list[0]?.state).toBe('trabajando');
  });

  it('título duplicado + otro chat enfocado: terminado unread se ve (no detenido)', () => {
    writeEstado(dir, 'old', 'terminado');
    writeTitulo(dir, 'old', 'Mismo');
    writeEstado(dir, 'neu', 'terminado');
    writeTitulo(dir, 'neu', 'Mismo');
    clearRun(dir, 'old');
    clearRun(dir, 'neu');
    const list = composeChats(dir, {
      uiTitles: ['Mismo', 'Otro abierto'],
      focusedTitles: ['Otro abierto'],
    });
    expect(list).toHaveLength(2);
    const row = list.find((a) => a.title === 'Mismo');
    expect(row?.state).toBe('terminado');
    expect(row?.id === 'old' || row?.id === 'neu').toBe(true);
    expect(list.some((a) => a.title === 'Otro abierto' && a.state === 'atento')).toBe(
      true,
    );
    expect(list.filter((a) => a.title === 'Mismo')).toHaveLength(1);
  });

  it('terminado unread sin título UI sigue orphan (sin match 1:1)', () => {
    writeEstado(dir, 'cerrado', 'terminado');
    writeTitulo(dir, 'cerrado', 'Ya no está abierto');
    writeEstado(dir, 'otro', 'terminado');
    writeTitulo(dir, 'otro', 'Tampoco abierto');
    const list = composeChats(dir, {
      uiTitles: ['Chat idle'],
      focusedTitles: [],
    });
    expect(list.some((a) => a.title === 'Chat idle' && a.state === 'detenido')).toBe(
      true,
    );
    expect(list.some((a) => a.id === 'cerrado' && a.state === 'terminado')).toBe(
      true,
    );
    expect(list.some((a) => a.id === 'otro' && a.state === 'terminado')).toBe(true);
  });

  it('idle enfocado sin agente → atento', () => {
    const list = composeChats(dir, {
      uiTitles: ['Solo UI'],
      focusedTitles: ['Solo UI'],
    });
    expect(list[0]?.state).toBe('atento');
  });

  it('activo sin sticky + prompt fuzzy → bind UI libre', () => {
    writeEstado(dir, 'vivo', 'leyendo');
    writePrompt(dir, 'vivo', 'Sidebar footer sync layout');
    writeFrase(dir, 'vivo', 'ultima frase del asistente');
    writeEstado(dir, 'viejo', 'terminado');
    writeTitulo(dir, 'viejo', 'Project technology stack advice');
    writePrompt(dir, 'viejo', 'otra cosa');
    writeEstado(dir, 'otro', 'terminado');
    writeTitulo(dir, 'otro', 'MiraiWay phase 4');
    writePrompt(dir, 'otro', 'MiraiWay phase 4');
    const matched = composeChats(dir, {
      uiTitles: ['Sidebar footer sync', 'MiraiWay phase 4'],
      focusedTitles: ['Sidebar footer sync'],
    });
    expect(matched.find((a) => a.title === 'Sidebar footer sync')?.id).toBe('vivo');
  });

  it('issue #5: chat nuevo sin match no pinta trabajando en pin focused idle', () => {
    writeEstado(dir, 'neu', 'trabajando');
    writePrompt(dir, 'neu', 'Implement currency and date columns in the grid');
    const crossed = composeChats(dir, {
      uiTitles: [
        'Codebase Memory MCP usage, anclado',
        'Jira ticket 4216 review',
        'Feature table formatting',
      ],
      focusedTitles: ['Jira ticket 4216 review'],
    });
    const jira = crossed.find((a) => a.title.includes('Jira'));
    expect(jira?.id?.startsWith('ui:')).toBe(true);
    expect(jira?.state).toBe('atento');
    const orphan = crossed.find((a) => a.id === 'neu');
    expect(orphan?.state).toBe('trabajando');
    expect(orphan?.title).not.toMatch(/Jira/i);
  });

  it('fuzzy prompt↔UI asigna activo; sticky malo no pinta tab idle', () => {
    writeEstado(dir, 'proj', 'trabajando');
    writeTitulo(dir, 'proj', 'Project');
    writePrompt(dir, 'proj', 'Project');
    writeEstado(dir, 'mirai', 'trabajando');
    writeTitulo(dir, 'mirai', 'Project'); // sticky malo
    writePrompt(dir, 'mirai', 'MiraiWay phase 4 implement');
    const list = composeChats(dir, {
      uiTitles: ['MiraiWay phase 4', 'Project'],
      focusedTitles: ['Project'],
    });
    const mirai = list.find((a) => a.title === 'MiraiWay phase 4');
    const proj = list.find((a) => a.title === 'Project');
    expect(mirai?.id).toBe('mirai');
    expect(mirai?.state).toBe('trabajando');
    expect(proj?.id).toBe('proj');
    expect(proj?.state).toBe('trabajando');
  });

  it('issue #3: activo sin sticky no se pinta en tab fijado idle', () => {
    writeEstado(dir, 'jira', 'trabajando');
    writePrompt(dir, 'jira', 'Analiza el ticket de Jira 4224');
    // sin titulo sticky
    writeEstado(dir, 'mem', 'terminado');
    writeTitulo(dir, 'mem', 'Codebase Memory MCP usage');
    clearRun(dir, 'mem');
    const list = composeChats(dir, {
      uiTitles: [
        'Codebase Memory MCP usage, anclado',
        'Jira ticket 4224 analysis',
      ],
      focusedTitles: ['Codebase Memory MCP usage, anclado'],
    });
    const pinned = list.find((a) => a.title.includes('Codebase Memory'));
    const jira = list.find((a) => a.title.includes('Jira'));
    expect(pinned?.state).not.toBe('trabajando');
    expect(jira?.id).toBe('jira');
    expect(jira?.state).toBe('trabajando');
  });

  it('issue #2: 3 sticky iguales + prompts distintos → un slot por tab, sin cruzar', () => {
    writeEstado(dir, 'a3559', 'trabajando');
    writeTitulo(dir, 'a3559', 'AgentCrew repository installation');
    writePrompt(dir, 'a3559', 'AgentCrew repository installation');

    writeEstado(dir, 'fd61', 'terminado');
    writeTitulo(dir, 'fd61', 'AgentCrew repository installation'); // sticky malo
    writePrompt(dir, 'fd61', 'Compliance review for GW3');
    clearRun(dir, 'fd61');

    writeEstado(dir, '70a6', 'terminado');
    writeTitulo(dir, '70a6', 'AgentCrew repository installation');
    writePrompt(dir, '70a6', 'Ticket 4207 analysis');
    clearRun(dir, '70a6');

    const list = composeChats(dir, {
      uiTitles: [
        'AgentCrew repository installation',
        'Compliance review for GW3',
        'Ticket 4207 analysis',
      ],
      focusedTitles: ['AgentCrew repository installation'],
    });
    expect(list).toHaveLength(3);
    const ac = list.find((a) => a.title === 'AgentCrew repository installation');
    const gw = list.find((a) => a.title === 'Compliance review for GW3');
    const tix = list.find((a) => a.title === 'Ticket 4207 analysis');
    expect(ac?.id).toBe('a3559');
    expect(ac?.state).toBe('trabajando');
    expect(gw?.id).toBe('fd61');
    expect(gw?.state).toBe('terminado');
    expect(tix?.id).toBe('70a6');
    expect(tix?.state).toBe('terminado');
    expect(list.filter((a) => a.id.startsWith('ui:'))).toHaveLength(0);
  });

  it('issue #9: sticky Memory + prompt que matchea tab Jira → no pinta en Memory', () => {
    writeEstado(dir, 'jira', 'subagentes');
    writeTitulo(dir, 'jira', 'Codebase Memory MCP usage, anclado');
    writePrompt(dir, 'jira', 'Jira ticket 4216 review follow-up');
    writeEstado(dir, 'mem', 'terminado');
    writeTitulo(dir, 'mem', 'Codebase Memory MCP usage');
    clearRun(dir, 'mem');
    const list = composeChats(dir, {
      uiTitles: [
        'Codebase Memory MCP usage, anclado',
        'Jira ticket 4216 review',
      ],
      focusedTitles: ['Codebase Memory MCP usage, anclado'],
    });
    const mem = list.find((a) => a.title.includes('Codebase Memory'));
    const jira = list.find((a) => a.title.includes('Jira'));
    expect(mem?.id).not.toBe('jira');
    expect(jira?.id).toBe('jira');
  });

  it('issue #11: focused único + activo sin titulo → un solo slot', () => {
    writeEstado(dir, 'here', 'trabajando');
    writePrompt(dir, 'here', 'y además cuando se inicia el trabajo en este chat');
    const list = composeChats(dir, {
      uiTitles: ['AgentCrew repository installation'],
      focusedTitles: ['AgentCrew repository installation'],
    });
    expect(list.filter((a) => a.id === 'here')).toHaveLength(1);
    expect(list.find((a) => a.title.includes('AgentCrew'))?.id).toBe('here');
    expect(list.some((a) => a.id?.startsWith('ui:'))).toBe(false);
  });

  it('issue #11: boilerplate en sticky ajeno vuelve al tab focused', () => {
    writeEstado(dir, 'ticket', 'planificando');
    writeTitulo(dir, 'ticket', 'AgentCrew repository installation');
    writePrompt(
      dir,
      'ticket',
      'Implement the plan as specified, it is attached for your reference',
    );
    const list = composeChats(dir, {
      uiTitles: ['AgentCrew repository installation', 'Ticket 4220 migration plan'],
      focusedTitles: ['Ticket 4220 migration plan'],
    });
    const tab = list.find((a) => a.title.includes('Ticket 4220'));
    expect(tab?.id).toBe('ticket');
    expect(list.filter((a) => a.id === 'ticket')).toHaveLength(1);
  });

  it('issue #11: mención ticket no retiene el tab frente al plan build', () => {
    writeEstado(dir, 'report', 'esperando');
    writeTitulo(dir, 'report', 'Ticket 4220 migration plan');
    writePrompt(
      dir,
      'report',
      'sigue pasando lo mismo con el chat de ticket 4220, el sprite no cambia',
    );
    writeEstado(dir, 'plan', 'trabajando');
    writePrompt(
      dir,
      'plan',
      'Implement the plan as specified, it is attached for your reference',
    );
    const list = composeChats(dir, {
      uiTitles: [
        'Codebase Memory MCP usage, anclado',
        'AgentCrew repository installation',
        'Ticket 4220 migration plan',
      ],
      focusedTitles: ['Ticket 4220 migration plan'],
    });
    expect(list.find((a) => a.title.includes('Ticket 4220'))?.id).toBe('plan');
    expect(list.filter((a) => a.id === 'plan')).toHaveLength(1);
    expect(list.find((a) => a.title.includes('Ticket 4220'))?.id).not.toBe('report');
  });

  it('issue #15: huérfano ajeno no roba el Ticket con sticky', () => {
    writeEstado(dir, 'ticket', 'trabajando');
    writeTitulo(dir, 'ticket', 'Ticket 4220 migration plan');
    writePrompt(dir, 'ticket', 'Build Error Failed to compile the migration screen');
    writeEstado(dir, 'here', 'esperando');
    writePrompt(dir, 'here', 'AgentCrew repository installation sigue con el sprite cruzado');
    const list = composeChats(dir, {
      uiTitles: [
        'Codebase Memory MCP usage, anclado',
        'AgentCrew repository installation',
        'Ticket 4220 migration plan',
      ],
      focusedTitles: ['Ticket 4220 migration plan'],
    });
    expect(list.find((a) => a.title.includes('Ticket 4220'))?.id).toBe('ticket');
    expect(list.filter((a) => a.id === 'ticket')).toHaveLength(1);
    expect(list.find((a) => a.title.includes('AgentCrew'))?.id).toBe('here');
  });

  it('issue #14: plan-build no roba el focused ajeno', () => {
    writeEstado(dir, 'here', 'esperando');
    writePrompt(dir, 'here', 'AgentCrew repository installation sigue con sprites cruzados');
    writeEstado(dir, 'plan', 'subagentes');
    writeTitulo(dir, 'plan', 'AgentCrew repository installation');
    writePrompt(
      dir,
      'plan',
      'Implement the plan as specified, it is attached for your reference',
    );
    const list = composeChats(dir, {
      uiTitles: [
        'Codebase Memory MCP usage, anclado',
        'AgentCrew repository installation',
        'Ticket 4220 migration plan',
      ],
      focusedTitles: ['AgentCrew repository installation'],
    });
    expect(list.find((a) => a.title.includes('AgentCrew'))?.id).toBe('here');
    expect(list.find((a) => a.title.includes('Ticket 4220'))?.id).toBe('plan');
    expect(list.filter((a) => a.id === 'plan')).toHaveLength(1);
    expect(list.filter((a) => a.id === 'here')).toHaveLength(1);
  });

  it('issue #11: boilerplate conserva el sticky del tab focused', () => {
    writeEstado(dir, 'ticket', 'planificando');
    writeTitulo(dir, 'ticket', 'Ticket 4220 migration plan');
    writePrompt(
      dir,
      'ticket',
      'Implement the plan as specified, it is attached for your reference',
    );
    const list = composeChats(dir, {
      uiTitles: ['Ticket 4220 migration plan', 'AgentCrew repository installation'],
      focusedTitles: ['Ticket 4220 migration plan'],
    });
    expect(list.find((a) => a.title.includes('Ticket 4220'))?.id).toBe('ticket');
    expect(list.filter((a) => a.id === 'ticket')).toHaveLength(1);
  });

  it('follow-up prompt distinto al título → mantiene sticky (no huérfano extra)', () => {
    writeEstado(dir, 'side', 'trabajando');
    writeTitulo(dir, 'side', 'Sidebar footer consumption sync');
    writePrompt(
      dir,
      'side',
      'revisa que le pasa a los agentes de la barra, hay agentes por mis comentarios',
    );
    const list = composeChats(dir, {
      uiTitles: [
        'Sidebar footer consumption sync',
        'MiraiWay phase 4',
      ],
      focusedTitles: ['Sidebar footer consumption sync'],
    });
    const side = list.find((a) => a.title.includes('Sidebar'));
    expect(side?.id).toBe('side');
    expect(side?.state).toBe('trabajando');
    expect(list.filter((a) => a.id === 'side')).toHaveLength(1);
  });

  it('issue #9: prosa que cita Jira no bind a tab Jira', () => {
    writeEstado(dir, 'chat', 'trabajando');
    writePrompt(
      dir,
      'chat',
      'En el chat Jira ticket 4216 review ya pedí review; ahora mira Codebase Memory y resume',
    );
    const list = composeChats(dir, {
      uiTitles: [
        'Codebase Memory MCP usage, anclado',
        'Jira ticket 4216 review',
      ],
      focusedTitles: ['Codebase Memory MCP usage, anclado'],
    });
    const jira = list.find((a) => a.title.includes('Jira'));
    expect(jira?.id?.startsWith('ui:') || jira?.id !== 'chat').toBe(true);
    expect(jira?.state).not.toBe('trabajando');
  });
});
