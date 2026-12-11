export const statusCommands = [
  { id: 'mc.status', command: 'mc status', label: 'MC 状态' },
  { id: 'ha.status', command: 'ha status', label: 'HA 状态' },
];

export function commandText(content, mentioned) {
  const text = content.replace(/^[ \t]+|[ \t]+$/gu, '');
  if (text === '/vicar' || (mentioned && text === '')) return '帮助';
  if (text.startsWith('/')) return text.slice(1) || null;
  if (mentioned) return text;
  return null;
}
