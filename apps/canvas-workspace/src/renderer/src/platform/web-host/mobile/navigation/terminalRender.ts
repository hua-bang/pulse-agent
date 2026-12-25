import type { CanvasNode } from '../../../../../../shared/canvas';
import { AGENT_REGISTRY } from '../../../../config/agentRegistry';
import { h5Copy } from '../h5Copy';

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function stripAnsiForReader(raw: string): string {
  return raw
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[@-Z\\-_]/g, '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => {
      if (!line.includes('\r')) return line;
      const parts = line.split('\r');
      for (let i = parts.length - 1; i >= 0; i -= 1) {
        if (parts[i].trim().length > 0) return parts[i];
      }
      return '';
    })
    .join('\n')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}

function resolveAgentLabel(rawAgentType: unknown): string {
  const id = typeof rawAgentType === 'string' ? rawAgentType.trim() : '';
  if (!id) return '';
  return AGENT_REGISTRY.find((item) => item.id === id)?.label ?? id;
}

export function formatTerminalNodeSummary(node: CanvasNode): string {
  const data = (node.data ?? {}) as Record<string, unknown>;
  const parts: string[] = [];
  if (node.type === 'agent') {
    const label = resolveAgentLabel(data.agentType);
    if (label) parts.push(label);
  }
  const cwd = typeof data.cwd === 'string' ? data.cwd.trim().replace(/[\\/]+$/, '') : '';
  if (cwd) {
    const segs = cwd.split(/[\\/]/).filter(Boolean);
    if (segs.length > 0) parts.push(segs[segs.length - 1]);
  }
  const rawScrollback = typeof data.scrollback === 'string' ? data.scrollback : '';
  const tailLines = rawScrollback
    ? stripAnsiForReader(rawScrollback)
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .slice(-2)
        .join(' · ')
    : '';
  const prompt = typeof data.lastInitPrompt === 'string' ? data.lastInitPrompt.trim() : '';
  const detail = tailLines || prompt;
  if (detail) parts.push(detail);
  return parts.join(' · ').slice(0, 110);
}

export function renderTerminalReaderHtml(
  node: CanvasNode,
  terminalOutput?: string,
  canOpenTerminal = false,
): string {
  const copy = h5Copy();
  const data = (node.data ?? {}) as Record<string, unknown>;
  const savedScrollback = typeof data.scrollback === 'string' ? data.scrollback : '';
  const rawOutput = terminalOutput?.trim() ? terminalOutput : savedScrollback;
  const cleaned = rawOutput.trim() ? stripAnsiForReader(rawOutput).trim() : '';
  const outputText = cleaned ? escapeHtml(cleaned) : copy.noTerminalOutput;
  const agentLabel = node.type === 'agent' ? resolveAgentLabel(data.agentType) : '';
  const cwd = typeof data.cwd === 'string' ? data.cwd.trim() : '';
  const headLabel = [agentLabel || copy.remoteTerminalOutput, cwd].filter(Boolean).join(' · ');
  const openBtn = canOpenTerminal
    ? `<button type="button" class="pulse-h5-ws-action" data-h5-action="open-term">${copy.openTerminal}</button>`
    : '';
  return `
    <div class="pulse-h5-term-head">
      <span>${escapeHtml(headLabel)}</span>
      <span class="pulse-h5-term-actions">${openBtn}<button type="button" class="pulse-h5-ws-action" data-h5-action="refresh-term">${copy.refreshOutput}</button></span>
    </div>
    <pre class="pulse-h5-terminal"><code>${outputText}</code></pre>
  `;
}
