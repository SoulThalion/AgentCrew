/**
 * Aprende títulos UI de Cursor.
 * Cursor actual: TabItem "{título}, Chat Editors: Editor Group N"
 * Legacy también: botón "Open agent {título}"
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isClaudeSession,
  listAgents,
  readTitulo,
  writeTitulo,
  clearTitulo,
  readText,
  filePrompt,
  resolveFocusedIds,
  fuzzyTitleMatch,
  promptNamesOtherTicket,
  isPlanBoilerplate,
  isTicketTab,
  isShortFollowUp,
} from '@agentcrew/core';

let busy = false;
let lastRun = 0;
/** Min entre scrapes UIA (PowerShell caro). */
const MIN_SCRAPE_MS = 5500;
let scrapeChild: ChildProcessWithoutNullStreams | null = null;
let scrapeScriptPath = '';
let scrapeBuf = '';
let scrapePending: {
  resolve: (titles: string[]) => void;
  timer: ReturnType<typeof setTimeout>;
} | null = null;
/** Ids de agente cuyo título UI está seleccionado (foco). */
let cachedFocusedIds: string[] = [];
/** Títulos de chats abiertos en Cursor (sin marca de foco). */
let cachedUiTitles: string[] = [];
/** Títulos con tab seleccionado. */
let cachedFocusedTitles: string[] = [];

export function getFocusedAgentIds(): string[] {
  return cachedFocusedIds.slice();
}

export function getUiChatTitles(): string[] {
  return cachedUiTitles.slice();
}

export function getFocusedChatTitles(): string[] {
  return cachedFocusedTitles.slice();
}

/** Tras click en sprite: tratar como foco hasta próximo scrape UIA. */
export function noteFocusedAgentId(id: string): void {
  if (!id.trim()) return;
  cachedFocusedIds = [id.trim()];
}

function norm(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function readPrompt(stateDir: string, id: string): string {
  const raw = (readText(filePrompt(stateDir, id)) ?? '').trim();
  return raw.replace(/\\[nrt]/gi, ' ').replace(/\s+/g, ' ').trim();
}

function isJunkTitle(t: string): boolean {
  const n = t.trim();
  if (n.length < 2 || n.length > 120) return true;
  if (/^new agent$/i.test(n)) return true;
  if (/^agents? window$/i.test(n)) return true;
  return false;
}

/** Script PS: Add-Type 1 vez; stdin GO → RESULT:… (proceso persistente). */
const SCRAPE_PS1 = `$ErrorActionPreference = 'SilentlyContinue'
Add-Type -ReferencedAssemblies @('UIAutomationClient','UIAutomationTypes','WindowsBase') -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Windows.Automation;
public static class ListAgentTitles {
  static bool Selected(AutomationElement el) {
    AutomationElement cur = el;
    for (int i = 0; i < 3 && cur != null; i++) {
      try {
        object pat;
        if (cur.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pat)) {
          var sel = pat as SelectionItemPattern;
          if (sel != null && sel.Current.IsSelected) return true;
        }
      } catch { }
      try { cur = TreeWalker.ControlViewWalker.GetParent(cur); } catch { break; }
    }
    return false;
  }
  static void AddTitle(HashSet<string> seen, List<string> lines, string t, bool sel) {
    if (string.IsNullOrWhiteSpace(t)) return;
    t = t.Trim();
    if (t.Length < 2 || t.Length > 120) return;
    if (string.Equals(t, "New Agent", StringComparison.OrdinalIgnoreCase)) return;
    if (!seen.Add(t)) {
      if (!sel) return;
      for (int i = 0; i < lines.Count; i++) {
        string bare = lines[i].StartsWith("*") ? lines[i].Substring(1) : lines[i];
        if (string.Equals(bare, t, StringComparison.OrdinalIgnoreCase)) {
          if (!lines[i].StartsWith("*")) lines[i] = "*" + bare;
          break;
        }
      }
      return;
    }
    lines.Add((sel ? "*" : "") + t);
  }
  static void ScrapeRoot(AutomationElement root, HashSet<string> seen, List<string> lines) {
    if (root == null) return;
    try {
      var tabCond = new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.TabItem);
      foreach (AutomationElement el in root.FindAll(TreeScope.Descendants, tabCond)) {
        string nombre = "";
        try { nombre = el.Current.Name ?? ""; } catch { continue; }
        int marca = nombre.IndexOf(", Chat Editors", StringComparison.OrdinalIgnoreCase);
        if (marca > 0) {
          AddTitle(seen, lines, nombre.Substring(0, marca).Trim(), Selected(el));
          continue;
        }
        marca = nombre.IndexOf("Chat Editors", StringComparison.OrdinalIgnoreCase);
        if (marca > 0) {
          string tit = nombre.Substring(0, marca).Trim().TrimEnd(',', ' ', '-', ':');
          AddTitle(seen, lines, tit, Selected(el));
        }
      }
      var btnCond = new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button);
      foreach (AutomationElement el in root.FindAll(TreeScope.Descendants, btnCond)) {
        string nombre = "";
        try { nombre = el.Current.Name ?? ""; } catch { continue; }
        if (nombre.StartsWith("Open agent ", StringComparison.OrdinalIgnoreCase)) {
          AddTitle(seen, lines, nombre.Substring("Open agent ".Length).Trim(), Selected(el));
        }
      }
    } catch { }
  }
  public static string Go() {
    var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
    var lines = new List<string>();
    var pids = new HashSet<int>();
    foreach (var proc in Process.GetProcessesByName("Cursor")) {
      try { pids.Add(proc.Id); } catch { }
    }
    if (pids.Count == 0) return "";
    try {
      var winCond = new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Window);
      foreach (AutomationElement win in AutomationElement.RootElement.FindAll(TreeScope.Children, winCond)) {
        int pid = 0;
        try { pid = win.Current.ProcessId; } catch { continue; }
        if (!pids.Contains(pid)) continue;
        ScrapeRoot(win, seen, lines);
      }
    } catch { }
    foreach (var proc in Process.GetProcessesByName("Cursor")) {
      IntPtr h = IntPtr.Zero;
      try { h = proc.MainWindowHandle; } catch { continue; }
      if (h == IntPtr.Zero) continue;
      AutomationElement root = null;
      try { root = AutomationElement.FromHandle(h); } catch { continue; }
      ScrapeRoot(root, seen, lines);
    }
    return string.Join("|", lines);
  }
}
"@
while ($true) {
  $cmd = [Console]::In.ReadLine()
  if ($null -eq $cmd) { break }
  if ($cmd -eq 'QUIT') { break }
  if ($cmd -eq 'GO') {
    $r = [ListAgentTitles]::Go()
    [Console]::Out.WriteLine('RESULT:' + $r)
    [Console]::Out.Flush()
  }
}
`;

function parseScrapeResult(raw: string): string[] {
  return raw
    .split('|')
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && l.length <= 120 && !l.includes('ListAgentTitles'))
    .filter((l) => !isJunkTitle(l.startsWith('*') ? l.slice(1) : l));
}

function ensureScrapeScript(): string {
  if (scrapeScriptPath && fs.existsSync(scrapeScriptPath)) return scrapeScriptPath;
  scrapeScriptPath = path.join(os.tmpdir(), 'agentcrew-uia-scrape.ps1');
  fs.writeFileSync(scrapeScriptPath, SCRAPE_PS1, 'utf8');
  return scrapeScriptPath;
}

function killScrapeChild(): void {
  if (scrapePending) {
    clearTimeout(scrapePending.timer);
    scrapePending.resolve([]);
    scrapePending = null;
  }
  scrapeBuf = '';
  const c = scrapeChild;
  scrapeChild = null;
  if (!c) return;
  try {
    c.stdin.write('QUIT\n');
  } catch {
    /* ignore */
  }
  try {
    c.kill();
  } catch {
    /* ignore */
  }
}

export function disposeUiaScraper(): void {
  killScrapeChild();
}

function onScrapeData(chunk: string): void {
  scrapeBuf += chunk;
  // Cap: si PS no manda newline, no hinchar main
  if (scrapeBuf.length > 512_000) scrapeBuf = scrapeBuf.slice(-64_000);
  let nl = scrapeBuf.indexOf('\n');
  while (nl >= 0) {
    const line = scrapeBuf.slice(0, nl).replace(/\r$/, '');
    scrapeBuf = scrapeBuf.slice(nl + 1);
    if (line.startsWith('RESULT:')) {
      const raw = line.slice('RESULT:'.length);
      const pending = scrapePending;
      scrapePending = null;
      if (pending) {
        clearTimeout(pending.timer);
        pending.resolve(parseScrapeResult(raw));
      }
    }
    nl = scrapeBuf.indexOf('\n');
  }
}

function ensureScrapeChild(): ChildProcessWithoutNullStreams | null {
  if (scrapeChild && !scrapeChild.killed) return scrapeChild;
  try {
    const script = ensureScrapeScript();
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script],
      {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'ignore'],
      },
    );
    scrapeChild = child;
    scrapeBuf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d: string) => onScrapeData(String(d)));
    child.on('exit', () => {
      if (scrapeChild === child) scrapeChild = null;
      if (scrapePending) {
        clearTimeout(scrapePending.timer);
        scrapePending.resolve([]);
        scrapePending = null;
      }
    });
    return child;
  } catch {
    scrapeChild = null;
    return null;
  }
}

function scrapePs(): Promise<string[]> {
  // Proceso PS persistente: Add-Type 1 vez; cada poll solo Go() UIA.
  return new Promise((resolve) => {
    if (scrapePending) {
      resolve([]);
      return;
    }
    const child = ensureScrapeChild();
    if (!child) {
      resolve([]);
      return;
    }
    const timer = setTimeout(() => {
      if (scrapePending?.resolve === resolve) {
        scrapePending = null;
        killScrapeChild();
        resolve([]);
      }
    }, 12000);
    scrapePending = { resolve, timer };
    try {
      child.stdin.write('GO\n');
    } catch {
      clearTimeout(timer);
      scrapePending = null;
      killScrapeChild();
      resolve([]);
    }
  });
}

type AgentCand = {
  id: string;
  promptN: string;
  tituloN: string;
};

export function matchAndSaveTitles(stateDir: string, uiRaw: string[]): number {
  const focused = uiRaw
    .filter((t) => t.startsWith('*'))
    .map((t) => t.slice(1).trim())
    .filter((t) => t && !isJunkTitle(t));
  const uiTitles = uiRaw
    .map((t) => (t.startsWith('*') ? t.slice(1) : t).trim())
    .filter((t) => t && !isJunkTitle(t));
  if (uiTitles.length === 0) return 0;

  const uiNormSet = new Set(uiTitles.map(norm).filter(Boolean));

  // Claude Code no tiene tab Cursor: su título es el primer prompt, no se aprende.
  const agents = listAgents(stateDir, {
    pruneOlderThan24h: false,
    applyPose: false,
  }).filter((a) => !isClaudeSession(stateDir, a.id));
  const cands: AgentCand[] = agents.map((a) => ({
    id: a.id,
    promptN: norm(readPrompt(stateDir, a.id)),
    tituloN: norm(readTitulo(stateDir, a.id)),
  }));

  const used = new Set<string>();
  let updated = 0;
  const ACTIVE = new Set([
    'trabajando',
    'planificando',
    'leyendo',
    'esperando',
    'subagentes',
  ]);

  // Pre-pass: soltar sticky que el prompt no sostiene.
  // Follow-up corto sin otro ticket no limpia (#9). Prompt de otro ticket sí (#10).
  for (const c of cands) {
    if (!c.tituloN || !uiNormSet.has(c.tituloN) || !c.promptN) continue;
    if (c.promptN === c.tituloN) continue;
    if (uiNormSet.has(c.promptN) && c.promptN !== c.tituloN) {
      clearTitulo(stateDir, c.id);
      c.tituloN = '';
      updated++;
      continue;
    }
    const ag = agents.find((x) => x.id === c.id);
    if (!ag || !ACTIVE.has(String(ag.state))) continue;
    const matchesOwn =
      c.promptN === c.tituloN || fuzzyTitleMatch(c.promptN, c.tituloN);
    const otherHits = uiTitles.filter((t) => {
      const n = norm(t);
      return n !== c.tituloN && fuzzyTitleMatch(c.promptN, t);
    });
    const blocksOwner =
      !matchesOwn &&
      cands.some(
        (o) => o.id !== c.id && !!o.promptN && fuzzyTitleMatch(o.promptN, c.tituloN),
      );
    const otherTicket = !matchesOwn && promptNamesOtherTicket(c.promptN, c.tituloN);
    const focusN = focused.length === 1 ? norm(focused[0]!) : '';
    const boilerplate = isPlanBoilerplate(c.promptN);
    // En un tab Ticket se queda. En un focused ajeno, no (#14): hay tab de plan.
    const keepBoilerplate =
      boilerplate &&
      (isTicketTab(c.tituloN) ||
        c.tituloN === focusN ||
        (!uiTitles.some((t) => isTicketTab(t)) && !focusN));
    const keepFocus =
      !!focusN &&
      c.tituloN === focusN &&
      otherHits.length === 0 &&
      !otherTicket &&
      !blocksOwner;
    const shortFu = isShortFollowUp(c.promptN, c.tituloN);
    if (
      !keepBoilerplate &&
      (otherHits.length === 1 ||
        blocksOwner ||
        otherTicket ||
        (!matchesOwn && !shortFu && !keepFocus))
    ) {
      clearTitulo(stateDir, c.id);
      c.tituloN = '';
      updated++;
    }
  }

  /**
   * Asigna sticky. No duplicar título UI en otro ID salvo force (click+foco)
   * o prompt exacto único de este agente.
   */
  const assign = (
    id: string,
    title: string,
    opts?: { force?: boolean },
  ): boolean => {
    const prev = readTitulo(stateDir, id).trim();
    const prevN = norm(prev);
    const titleN = norm(title);
    if (!opts?.force && prev && prevN !== titleN && uiNormSet.has(prevN)) {
      return false;
    }
    const me = cands.find((c) => c.id === id);
    const other = cands.find((c) => c.id !== id && c.tituloN === titleN);
    if (other && !opts?.force) {
      const myExact = me?.promptN === titleN;
      const otherExact = other.promptN === titleN;
      if (!myExact || otherExact) {
        if (prevN === titleN) {
          used.add(id);
          return true;
        }
        return false;
      }
    }
    if (prev !== title) {
      writeTitulo(stateDir, id, title);
      updated++;
      if (me) me.tituloN = titleN;
    }
    used.add(id);
    return true;
  };

  // Click sprite → id conocido + tab enfocado: único enlace seguro foco↔agente
  const clickIds = cachedFocusedIds.filter((id) => agents.some((a) => a.id === id));
  if (focused.length === 1 && clickIds.length === 1) {
    assign(clickIds[0]!, focused[0]!, { force: true });
  }

  // Prompt exacto antes que sticky (evita reforzar contaminación)
  for (const title of uiTitles) {
    const tn = norm(title);
    if (!tn) continue;
    const byPrompt = cands.filter(
      (c) => !used.has(c.id) && c.promptN && c.promptN === tn,
    );
    if (byPrompt.length === 1) {
      assign(byPrompt[0]!.id, title);
    }
  }

  for (const title of uiTitles) {
    const tn = norm(title);
    if (!tn) continue;

    const byTitulo = cands.filter(
      (c) => !used.has(c.id) && c.tituloN && c.tituloN === tn,
    );
    if (byTitulo.length === 1) {
      assign(byTitulo[0]!.id, title);
      continue;
    }

    // Prefijo solo si título UI ≥ 12 chars; no si otro ya posee ese sticky
    const owned = cands.some((c) => c.tituloN === tn);
    if (owned) continue;
    const byPrefix = cands.filter((c) => {
      if (used.has(c.id) || !c.promptN || tn.length < 12) return false;
      if (c.promptN.startsWith(tn) || tn.startsWith(c.promptN)) return true;
      if (c.promptN.includes(tn)) return true;
      return false;
    });
    if (byPrefix.length === 1) {
      assign(byPrefix[0]!.id, title);
    }
  }

  // #14: el plan-build del único Ticket no se queda en el focused ajeno.
  const ticketTabs = uiTitles.filter((t) => isTicketTab(t));
  let vacatedFocus = false;
  if (ticketTabs.length === 1 && focused.length === 1) {
    const ticketTitle = ticketTabs[0]!;
    const ticketN = norm(ticketTitle);
    const focusN0 = norm(focused[0]!);
    const plans = cands.filter((c) => {
      const ag = agents.find((x) => x.id === c.id);
      return !!ag && ACTIVE.has(String(ag.state)) && isPlanBoilerplate(c.promptN);
    });
    if (plans.length === 1 && plans[0]!.tituloN !== ticketN) {
      const plan = plans[0]!;
      for (const c of cands) {
        if (c.id === plan.id || c.tituloN !== ticketN) continue;
        clearTitulo(stateDir, c.id);
        c.tituloN = '';
        updated++;
      }
      if (plan.tituloN === focusN0 && focusN0 !== ticketN) vacatedFocus = true;
      assign(plan.id, ticketTitle, { force: true });
    }
  }

  // #11: el activo del chat focused reclama ese tab (force).
  if (focused.length === 1) {
    const focusTitle = focused[0]!;
    const focusN = norm(focusTitle);
    const holder = cands.find((c) => c.tituloN === focusN);
    const holderOk =
      !!holder &&
      (holder.promptN === focusN ||
        fuzzyTitleMatch(holder.promptN, focusTitle) ||
        (isPlanBoilerplate(holder.promptN) && holder.tituloN === focusN));
    const needy = cands.filter((c) => {
      const ag = agents.find((x) => x.id === c.id);
      if (!ag || !ACTIVE.has(String(ag.state))) return false;
      if (holderOk && c.id === holder?.id) return false;
      const ownsOther =
        c.tituloN &&
        c.tituloN !== focusN &&
        uiNormSet.has(c.tituloN) &&
        (c.promptN === c.tituloN || fuzzyTitleMatch(c.promptN, c.tituloN));
      if (ownsOther) return false;
      const ownsFocus =
        c.tituloN === focusN &&
        (c.promptN === focusN ||
          fuzzyTitleMatch(c.promptN, focusTitle) ||
          isPlanBoilerplate(c.promptN));
      return !ownsFocus;
    });
    const untitled = needy.filter((c) => c.tituloN !== focusN);
    let pick = untitled.length === 1 ? untitled[0] : needy.length === 1 ? needy[0] : null;
    const pickPrompt = pick?.promptN ?? '';
    const focusIsTicket = isTicketTab(focusTitle);
    const boilerplateClaims =
      isPlanBoilerplate(pickPrompt) &&
      (focusIsTicket || !uiTitles.some((t) => isTicketTab(t)));
    const pickMatches =
      pickPrompt === focusN ||
      (!!pickPrompt && fuzzyTitleMatch(pickPrompt, focusTitle)) ||
      (isPlanBoilerplate(pickPrompt) && focusIsTicket);
    const holderStickyHere = !!holder && holder.tituloN === focusN;
    let allow = false;
    if (pick && !holderOk && pick.id !== holder?.id) {
      if (holderStickyHere) allow = pickMatches;
      else allow = pickMatches || boilerplateClaims || uiTitles.length === 1;
    }
    const planBuilds = cands.filter((c) => {
      const ag = agents.find((x) => x.id === c.id);
      if (!ag || !ACTIVE.has(String(ag.state))) return false;
      if (!isPlanBoilerplate(c.promptN)) return false;
      return c.tituloN !== focusN;
    });
    if (planBuilds.length === 1 && planBuilds[0]!.id !== holder?.id && focusIsTicket) {
      pick = planBuilds[0]!;
      allow = true;
    }
    if (vacatedFocus && !cands.some((c) => c.tituloN === focusN && c.id !== pick?.id)) {
      const rest = cands.filter((c) => {
        const ag = agents.find((x) => x.id === c.id);
        return (
          !!ag &&
          ACTIVE.has(String(ag.state)) &&
          !isPlanBoilerplate(c.promptN) &&
          c.tituloN !== focusN
        );
      });
      if (rest.length === 1) {
        pick = rest[0]!;
        allow = true;
      }
    }
    if (allow && pick) {
      if (holder && holder.id !== pick.id) {
        clearTitulo(stateDir, holder.id);
        holder.tituloN = '';
        updated++;
      }
      assign(pick.id, focusTitle, { force: true });
    }
  }

  const orphans = cands.filter((c) => !used.has(c.id) && !c.tituloN);
  const claimed = new Set(
    cands.filter((c) => used.has(c.id) && c.tituloN).map((c) => c.tituloN),
  );
  let freeUi = uiTitles.filter((t) => !claimed.has(norm(t)));
  const ACTIVE_STATES = new Set([
    'trabajando',
    'planificando',
    'leyendo',
    'esperando',
    'subagentes',
  ]);
  const activeOrphans = orphans.filter((c) => {
    const ag = agents.find((x) => x.id === c.id);
    return ag && ACTIVE_STATES.has(String(ag.state));
  });
  // Issue #5: NUNCA pegar activo huérfano al tab focused/libre sin match
  // prompt↔título (UIA sigue en pin idle mientras el user escribe en chat nuevo).
  if (freeUi.length > 0 && activeOrphans.some((c) => !used.has(c.id))) {
    for (const c of activeOrphans) {
      if (!c.promptN || used.has(c.id)) continue;
      const hits = freeUi.filter((t) => fuzzyTitleMatch(c.promptN, t));
      if (hits.length !== 1) continue;
      if (assign(c.id, hits[0]!)) {
        freeUi = freeUi.filter((t) => norm(t) !== norm(hits[0]!));
      }
    }
  }

  // Sticky duplicado: keeper (prompt exact / used / activo) + surplus → freeUi o clear
  const byTit = new Map<string, typeof cands>();
  for (const c of cands) {
    if (!c.tituloN || !uiNormSet.has(c.tituloN)) continue;
    const arr = byTit.get(c.tituloN) ?? [];
    arr.push(c);
    byTit.set(c.tituloN, arr);
  }
  const pool: typeof cands = [];
  for (const [tn, group] of byTit) {
    if (group.length <= 1) continue;
    const keeper =
      group.find((c) => c.promptN === tn) ??
      group.find((c) => used.has(c.id)) ??
      [...group].sort((a, b) => {
        const aa = agents.find((x) => x.id === a.id);
        const bb = agents.find((x) => x.id === b.id);
        const aAct = aa && ACTIVE.has(String(aa.state)) ? 0 : 1;
        const bAct = bb && ACTIVE.has(String(bb.state)) ? 0 : 1;
        if (aAct !== bAct) return aAct - bAct;
        return (aa?.ageMs ?? 0) - (bb?.ageMs ?? 0);
      })[0];
    for (const c of group) {
      if (c.id === keeper?.id) continue;
      if (c.promptN === tn) continue;
      const ag = agents.find((x) => x.id === c.id);
      if (ag && ACTIVE.has(String(ag.state))) {
        // Soltar sticky contaminado para poder reasignar a freeUi con match (#5)
        clearTitulo(stateDir, c.id);
        c.tituloN = '';
        updated++;
        pool.push(c);
      } else {
        // Inactivo con sticky contaminado → limpiar
        clearTitulo(stateDir, c.id);
        c.tituloN = '';
        updated++;
      }
    }
  }
  pool.sort((a, b) => {
    const aa = agents.find((x) => x.id === a.id);
    const bb = agents.find((x) => x.id === b.id);
    return (aa?.ageMs ?? 0) - (bb?.ageMs ?? 0);
  });
  const ownedTitulos = new Set(
    cands.filter((c) => c.tituloN && uiNormSet.has(c.tituloN)).map((c) => c.tituloN),
  );
  freeUi = uiTitles.filter((t) => !ownedTitulos.has(norm(t)));
  for (const title of freeUi) {
    const titleN = norm(title);
    // Solo surplus con prompt↔título (exacto o fuzzy). Nunca pool[0] a ciegas (#5).
    let nextIdx = pool.findIndex((c) => c.promptN === titleN);
    if (nextIdx < 0) {
      nextIdx = pool.findIndex((c) => c.promptN && fuzzyTitleMatch(c.promptN, title));
    }
    if (nextIdx < 0) continue;
    const next = pool.splice(nextIdx, 1)[0]!;
    if (next.tituloN === titleN) {
      used.add(next.id);
      continue;
    }
    if (assign(next.id, title)) {
      ownedTitulos.add(titleN);
    }
  }

  cachedFocusedTitles = focused;
  cachedUiTitles = uiTitles;
  cachedFocusedIds = resolveFocusedIds(stateDir, agents, focused);

  return updated;
}

export async function learnTitlesOnce(stateDir: string): Promise<number> {
  if (process.platform !== 'win32') return 0;
  if (busy) return 0;
  const now = Date.now();
  if (now - lastRun < MIN_SCRAPE_MS) return 0;
  busy = true;
  lastRun = now;
  try {
    if (!fs.existsSync(stateDir)) return 0;
    const titles = await scrapePs();
    try {
      fs.writeFileSync(path.join(stateDir, 'ui-titles.txt'), titles.join('\n'), 'utf8');
    } catch {
      /* ignore */
    }
    if (titles.length === 0) {
      cachedFocusedIds = [];
      cachedFocusedTitles = [];
      // Conservar últimos títulos conocidos si scrape vacío (UI parpadea)
      return 0;
    }
    return matchAndSaveTitles(stateDir, titles);
  } catch {
    return 0;
  } finally {
    busy = false;
  }
}
