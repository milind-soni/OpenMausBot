import Link from 'next/link';
import { Flock } from '@/components/flock';

export default function NotFound() {
  return (
    <main className="[grid-area:main] mx-auto flex min-h-[80vh] max-w-xl flex-col items-center justify-center px-5 text-center">
      <Flock />
      <h1 className="mt-12 text-3xl font-semibold tracking-tight text-balance">Nobody here has seen that page</h1>
      <p className="mt-3 text-ink-2">It may have moved. Search for it, or start from the overview.</p>
      <Link href="/docs" className="mt-7 inline-flex h-10 items-center rounded-full bg-ink px-5 text-[0.92rem] font-medium text-page transition-opacity hover:opacity-85">
        Go to the overview
      </Link>
    </main>
  );
}
