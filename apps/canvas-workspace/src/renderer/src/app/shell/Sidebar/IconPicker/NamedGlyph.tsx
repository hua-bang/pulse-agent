import {
  BookOpen,
  Brain,
  Briefcase,
  ChatCircle,
  Code,
  Compass,
  Cpu,
  Database,
  Globe,
  Heart,
  Lightning,
  Palette,
  RocketLaunch,
  Sparkle,
  Star,
  Terminal,
} from '@phosphor-icons/react';

const ICON_MAP = {
  'icon:rocket': RocketLaunch,
  'icon:code': Code,
  'icon:terminal': Terminal,
  'icon:brain': Brain,
  'icon:sparkle': Sparkle,
  'icon:book': BookOpen,
  'icon:globe': Globe,
  'icon:briefcase': Briefcase,
  'icon:compass': Compass,
  'icon:lightning': Lightning,
  'icon:star': Star,
  'icon:heart': Heart,
  'icon:database': Database,
  'icon:cpu': Cpu,
  'icon:palette': Palette,
  'icon:chat': ChatCircle,
} as const;

export function NamedGlyph({ id, size = 14 }: { id: string; size?: number }) {
  const Icon = ICON_MAP[id as keyof typeof ICON_MAP];
  if (!Icon) return null;
  return <Icon size={size} weight="regular" />;
}
