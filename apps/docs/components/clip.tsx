'use client';

import { Pause, Play } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

const still = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

function Film({ name, look, alt, width, height }: { name: string; look: 'light' | 'dark'; alt: string; width: number; height: number }) {
  const film = useRef<HTMLVideoElement>(null);
  const stopped = useRef(false);
  const [playing, setPlaying] = useState(false);

  useEffect(() => {
    const video = film.current;
    if (!video) return;
    stopped.current = still();
    const watch = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting && !stopped.current) void video.play().catch(() => {});
      else video.pause();
    }, { threshold: 0.35 });
    watch.observe(video);
    return () => watch.disconnect();
  }, []);

  const toggle = () => {
    const video = film.current;
    if (!video) return;
    stopped.current = !video.paused;
    if (video.paused) void video.play();
    else video.pause();
  };

  return (
    <div className={`shot-stage group relative ${look === 'light' ? 'dark:hidden' : 'hidden! dark:flex!'}`}>
      <video
        ref={film}
        className="shot-lift"
        width={width}
        height={height}
        muted
        loop
        playsInline
        preload="none"
        poster={`/screenshots/site/${name}-${look}.webp`}
        src={`/screenshots/site/${name}-${look}.mp4`}
        aria-label={alt}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
      />
      <button
        type="button"
        onClick={toggle}
        aria-label={playing ? 'Pause the recording' : 'Play the recording'}
        className={`absolute end-3 bottom-3 grid size-8 place-items-center rounded-full bg-ink/75 text-page backdrop-blur transition-opacity [&_svg]:size-3.5 ${playing ? 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100' : 'opacity-100'}`}
      >
        {playing ? <Pause fill="currentColor" /> : <Play fill="currentColor" />}
      </button>
    </div>
  );
}

export function Clip(props: { name: string; alt: string; width: number; height: number }) {
  return (
    <>
      <Film {...props} look="light" />
      <Film {...props} look="dark" />
    </>
  );
}
