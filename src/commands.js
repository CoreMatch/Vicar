export const statusCommands = [
  { id: 'mc.status', command: 'mc status', label: 'Minecraft 状态' },
  { id: 'ha.status', command: 'ha status', label: 'HA 状态' },
];

export function commandText(content, mentioned) {
  const text = content.replace(/^[ \t]+|[ \t]+$/gu, '');
  if (text.startsWith('/')) return text.slice(1) || null;
  if (mentioned) return text || '帮助';
  return null;
}
