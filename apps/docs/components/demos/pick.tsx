/** The demos' one-of-several switch. */
export function Pick<T extends string>({ label, options, value, onPick }: { label: string; options: readonly (readonly [T, string])[]; value: T; onPick: (value: T) => void }) {
  return (
    <div role="radiogroup" aria-label={label} className="flex flex-wrap gap-1 rounded-[18px] bg-wash-strong p-1">
      {options.map(([id, name]) => (
        <button
          key={id}
          type="button"
          role="radio"
          aria-checked={value === id}
          onClick={() => onPick(id)}
          className={`h-8.5 flex-auto rounded-full px-3 text-[0.86rem] font-medium whitespace-nowrap transition-colors ${value === id ? 'bg-page text-ink shadow-[0_1px_3px_rgb(0_0_0/0.14)] dark:bg-[#383838]' : 'text-ink-2 hover:text-ink'}`}
        >
          {name}
        </button>
      ))}
    </div>
  );
}
