import Image from 'next/image';
import { launchpadIconSrc, launchpadName } from '@/api/launchpads';

export { launchpadIconSrc, launchpadName };

export function LaunchpadIcon({ platform, decorative = false }: { platform: string; decorative?: boolean }) {
  const src = launchpadIconSrc(platform);
  if (!src) return null;

  return (
    <Image
      src={src}
      alt={decorative ? '' : `${launchpadName(platform)} logo`}
      width={20}
      height={20}
      unoptimized
      className="h-5 w-5 shrink-0 object-contain"
    />
  );
}
