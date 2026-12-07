import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  hasLiveClaudeSession,
  isClaudeSession,
  markClaude,
  readClaudePid,
} from '../src/index.js';

describe('sesión Claude: vida por proceso (no por tiempo)', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentcrew-claude-life-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('origen claude|pid → sesión Claude con pid', () => {
    markClaude(dir, 's1', 1234);
    expect(isClaudeSession(dir, 's1')).toBe(true);
    expect(readClaudePid(dir, 's1')).toBe(1234);
  });

  it('sin pid no pisa uno ya guardado', () => {
    markClaude(dir, 's1', 1234);
    markClaude(dir, 's1');
    expect(readClaudePid(dir, 's1')).toBe(1234);
  });

  it('vivo solo si el proceso claude existe; sin pid o muerto → cerrado', () => {
    markClaude(dir, 'viejo');
    markClaude(dir, 'muerto', 111);
    expect(hasLiveClaudeSession(dir, () => false)).toBe(false);
    markClaude(dir, 'vivo', 222);
    expect(hasLiveClaudeSession(dir, (pid) => pid === 222)).toBe(true);
  });

  it('pid real del test vivo → true', () => {
    markClaude(dir, 'yo', process.pid);
    expect(hasLiveClaudeSession(dir)).toBe(true);
  });
});
