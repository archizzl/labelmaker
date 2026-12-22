"use client";

import { useRouter } from "next/navigation";
import { type FormEvent, type ReactNode, useEffect, useRef } from "react";

/** How long to wait after typing before applying it. */
const PAUSE = 400;

/**
 * A page's filters, applied as they're changed: a list straight away, a search or a date once
 * typing pauses. `values` is what the page is showing (from its address), by field name.
 */
export function LiveFilters({
  path,
  hash = "",
  values,
  className,
  children,
}: {
  path: string;
  hash?: string;
  values: Record<string, string | undefined>;
  className?: string;
  children: ReactNode;
}) {
  const router = useRouter();
  const form = useRef<HTMLFormElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const apply = () => {
    clearTimeout(timer.current);
    if (!form.current) return;
    const q = new URLSearchParams();
    for (const [k, v] of new FormData(form.current)) if (typeof v === "string" && v.trim()) q.set(k, v.trim());
    // A year half typed ("0202").
    if ([...form.current.querySelectorAll<HTMLInputElement>('input[type="date"]')].some((d) => d.value && d.value < "1900")) return;
    router.replace(`${path}${q.size ? `?${q}` : ""}${hash}`, { scroll: false });
  };
  // Clear, Back and Forward change the address: the fields follow (not one that's being typed in).
  const shown = JSON.stringify(values);
  const started = useRef(false);
  useEffect(() => {
    const now = JSON.parse(shown) as typeof values;
    const fields = [...(form.current?.querySelectorAll<HTMLInputElement | HTMLSelectElement>('input:not([type="hidden"]), select') ?? [])];
    if (!started.current) {
      started.current = true;
      // Something picked while the page was still loading counts.
      if (fields.some((el) => el.value !== (now[el.name] ?? ""))) apply();
      return;
    }
    for (const el of fields) if (el !== document.activeElement) el.value = now[el.name] ?? "";
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only when the address changes
  }, [shown]);

  const changed = (e: FormEvent<HTMLFormElement>) => {
    clearTimeout(timer.current);
    if (e.target instanceof HTMLSelectElement) apply();
    else timer.current = setTimeout(apply, PAUSE);
  };

  return (
    <form
      ref={form}
      onChange={changed}
      onSubmit={(e) => {
        e.preventDefault();
        apply();
      }}
      // (Else the browser refills it with old choices on Back or reload.)
      autoComplete="off"
      className={className}
    >
      {children}
    </form>
  );
}
