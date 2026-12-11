import { describe, expect, it } from 'vitest';
import {
  appendTerminalOutputTail,
  detectCodingAgentCommand,
  detectCodingAgentExit,
  hasLikelyReturnedToShellPrompt,
  isCodingAgentCommand,
} from '../codingAgentCommand';

describe('codingAgentCommand', () => {
  it('detects Claude, Codex and Pi commands from direct and runner invocations', () => {
    expect(detectCodingAgentCommand('claude')).toBe('claude-code');
    expect(detectCodingAgentCommand('codex --model gpt-5')).toBe('codex');
    expect(detectCodingAgentCommand('pi')).toBe('pi');
    expect(detectCodingAgentCommand('pi --model sonnet "fix the build"')).toBe('pi');
    expect(detectCodingAgentCommand('agy')).toBe('agy');
    expect(detectCodingAgentCommand('agy --dangerously-skip-permissions "fix bug"')).toBe('agy');
    expect(detectCodingAgentCommand('env FOO=bar npx -y @anthropic-ai/claude-code')).toBe('claude-code');
    expect(detectCodingAgentCommand('pnpm exec -- @openai/codex resume abc')).toBe('codex');
    expect(detectCodingAgentCommand('npx -y @mariozechner/pi-coding-agent')).toBe('pi');
  });

  it('does not mistake other commands that merely start with "pi" for the Pi CLI', () => {
    expect(detectCodingAgentCommand('pip install requests')).toBeUndefined();
    expect(detectCodingAgentCommand('ping example.com')).toBeUndefined();
    expect(detectCodingAgentCommand('agynotacli')).toBeUndefined();
  });

  it('keeps the boolean helper behavior', () => {
    expect(isCodingAgentCommand('npm exec codex')).toBe(true);
    expect(isCodingAgentCommand('echo codex')).toBe(false);
  });

  it('detects common shell prompts after a coding agent exits', () => {
    expect(hasLikelyReturnedToShellPrompt('Done\nroot@devbox:/repo# ')).toBe(true);
    expect(hasLikelyReturnedToShellPrompt('Bye\njasper@macbook:~/pulse-coder$ ')).toBe(true);
    expect(hasLikelyReturnedToShellPrompt('Bye\n(venv) jasper@macbook:~/pulse-coder$ ')).toBe(true);
    expect(hasLikelyReturnedToShellPrompt('Bye\n[alice@workstation pulse-coder]$ ')).toBe(true);
  });

  it('strips terminal control sequences before checking returned prompts', () => {
    const tail = appendTerminalOutputTail('', '\u001b]0;root@devbox:/repo\u0007\r\n\u001b[32mroot@devbox\u001b[0m:/repo# ');
    expect(hasLikelyReturnedToShellPrompt(tail)).toBe(true);
  });

  it('detects Claude exit message from terminal output', () => {
    const tail = appendTerminalOutputTail('', 'Done\n\nResume this session with:\n  claude --resume 3a65e484-6901-4969-b3bb-4a41611157f7\n');
    expect(detectCodingAgentExit(tail)).toBe(true);
  });

  it('detects Codex exit message from terminal output', () => {
    const tail = appendTerminalOutputTail('', 'Done\n\nTo continue this session, run codex resume 019f8525-72cd-7073-8ecc-ad9a53500d3a\n');
    expect(detectCodingAgentExit(tail)).toBe(true);
  });

  it('does not treat normal agent output as exit', () => {
    expect(detectCodingAgentExit('claude is thinking...')).toBe(false);
    expect(detectCodingAgentExit('To continue this session, use the UI')).toBe(false);
  });
});
