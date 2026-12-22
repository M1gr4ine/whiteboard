import { BotAvatar, type BotAvatarType } from 'bot-avatars';

const portraits: readonly BotAvatarType[] = [
  'square', 'flower', 'triangle', 'clover', 'star', 'ghost', 'hexagon',
  'drop', 'cloud', 'cat', 'droid', 'blob', 'circle', 'mech', 'alien',
  'pill', 'pebble', 'puddle',
];

// Members of one client can have different roles. Keep their portrait stable
// across the header, the message stream, the working folder and the roster.
export function portraitFor(name: string): BotAvatarType {
  if (/\bNeon$|^(技术)?负责人/i.test(name)) return 'square';
  if (/\bAstra$|^后端/i.test(name)) return 'flower';
  if (/\bCarbon$|^前端/i.test(name)) return 'triangle';
  if (/\bTerra$|^(信息)?调查师/i.test(name)) return 'clover';
  if (/\bSol$|^审查/i.test(name)) return 'star';
  let hash = 0;
  for (const ch of name) hash = (Math.imul(hash, 31) + ch.charCodeAt(0)) >>> 0;
  return portraits[hash % portraits.length];
}

const colors: Partial<Record<BotAvatarType, string>> = {
  square: '#9483fa', clover: '#3bc699', flower: '#64a9fc', triangle: '#ff8c5a', star: '#ffc356',
};

export default function DialoguePortrait({ name, size, light, animate }: {
  name: string;
  size: number;
  light: boolean;
  animate: boolean;
}) {
  const type = portraitFor(name);
  return (
    <BotAvatar
      aria-label={name}
      type={type}
      color={colors[type]}
      saturation={1}
      size={size}
      theme={light ? 'light' : 'dark'}
      face="mouth"
      shading="smooth"
      state={animate ? 'working' : 'default'}
      interactive={false}
      paused={!animate}
      speed={0.78}
    />
  );
}
